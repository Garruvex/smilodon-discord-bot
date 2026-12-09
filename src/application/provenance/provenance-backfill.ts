import { parseScopedContextProvenance, type ContextProvenance } from "../chat/context-provenance.js";
import type { MessageOriginRecord } from "../chat/message-origin-store.js";
import type { MemoryRepository } from "../memory/memory.js";
import { legacyMemoryArtifacts, legacyRelationArtifact, type LegacyArtifact } from "./legacy-artifacts.js";
import { projectionKey, type ProvenanceGraphStore } from "./provenance-graph.js";

export interface BackfillCursor { createdAt: number; messageId: string }

// Durable reply origins written before the graph existed.
export interface LegacyReplyProofSource {
  pageReplyProofs(after: BackfillCursor | null, limit: number): Promise<MessageOriginRecord[]>;
  find(guildId: string, channelId: string, messageId: string): Promise<MessageOriginRecord | null>;
}

export interface BackfillBatch { imported: number; skipped: number; next: BackfillCursor | null }

const sameProof = (a: MessageOriginRecord | null, b: MessageOriginRecord): boolean =>
  JSON.stringify(a?.contextProvenance ?? null) === JSON.stringify(b.contextProvenance ?? null);

// Imports complete, valid legacy reply proofs into the graph. Each import is conservative: the v1 list
// cannot say which parent was immediate, so every dependency becomes a direct edge to its message and
// the revision is marked flattened. No chain is inferred, not even from an earlier reply that is in
// the graph now, and never from timestamps. An item that is not imported is not admitted by any reader.
//
// Batches are restartable: every item is idempotent, so a rerun skips what is already imported. Each
// item is checked against its current v1 state, and a concurrent forget or newer revision wins:
// - an artifact the graph already has (from a dual-write or an earlier run) is left alone;
// - a dependency revoked before publication refuses it, under the scope lock;
// - a v1 proof that changed or was cleared before publication is skipped, and one that changed
//   right after publication has the new pointer retracted, so a forgotten artifact never reappears.
export class ProvenanceBackfill {
  public constructor(private readonly graph: ProvenanceGraphStore, private readonly source: LegacyReplyProofSource | null) {}

  public async runBatch(after: BackfillCursor | null, limit = 200): Promise<BackfillBatch> {
    const records = this.source ? await this.source.pageReplyProofs(after, limit) : [];
    let imported = 0; let skipped = 0;
    for (const record of records) if (await this.importOne(record)) imported++; else skipped++;
    const last = records.at(-1);
    return { imported, skipped, next: records.length === limit && last ? { createdAt: last.createdAt, messageId: last.messageId } : null };
  }

  private async importOne(record: MessageOriginRecord): Promise<boolean> {
    const proof = parseScopedContextProvenance(record.contextProvenance, record);
    if (record.origin !== "chat" || !proof || proof.coverage !== "complete" || proof.purpose && proof.purpose !== "reply" ||
        proof.dependencies.some((dependency) => dependency.guildId !== record.guildId || dependency.channelId !== record.channelId)) return false;
    if (await this.graph.current(record.guildId, record.channelId, "reply_part", record.messageId)) return false;
    const messages = await this.graph.ensureMessages(record.guildId, record.channelId,
      proof.dependencies.map(({ messageId, authorId, timestampMs }) => ({ messageId, authorId, timestampMs })), record.createdAt);
    if (proof.dependencies.some((dependency) => !messages.has(dependency.messageId))) return false;
    if (!sameProof(await this.source!.find(record.guildId, record.channelId, record.messageId), record)) return false;
    const result = await this.graph.publish({
      guildId: record.guildId, channelId: record.channelId, kind: "reply_part", artifactId: record.messageId, version: 1, completeness: "flattened",
      purpose: "reply", audienceUserId: proof.audience.userId, outputHash: proof.outputHash, attachmentHash: proof.outputAssetsHash ?? null,
      lineage: { ...(proof.actors ? { actors: proof.actors } : {}), ...(proof.resources ? { resources: proof.resources } : {}),
        ...(proof.publicWeb ? { publicWeb: proof.publicWeb } : {}), ...(proof.publicTools ? { publicTools: proof.publicTools } : {}) },
      parents: proof.dependencies.map((dependency) => ({ revisionId: messages.get(dependency.messageId)!, projection: projectionKey(dependency.projection),
        representationHash: dependency.representationHash, assetsHash: dependency.assetsHash ?? null })),
      publishedAt: record.createdAt,
    });
    if (result.status !== "published") return false;
    if (!sameProof(await this.source!.find(record.guildId, record.channelId, record.messageId), record)) {
      await this.graph.retract(record.guildId, record.channelId, "reply_part", record.messageId, result.revisionId);
      return false;
    }
    return true;
  }

  // A claim, alias, relation or callback with a complete v1 proof, imported under the same conservative
  // rules: every dependency a direct, flattened edge to its message. The graph's current version wins when
  // it is bound to the same output; one bound to an older output gets this proof as its next version.
  public async importArtifact(item: LegacyArtifact): Promise<boolean> {
    const { proof } = item; const { guildId, channelId } = proof.audience;
    if (proof.coverage !== "complete" || proof.dependencies.some((dependency) => dependency.guildId !== guildId || dependency.channelId !== channelId)) return false;
    const held = (await this.graph.currentOutputs(guildId, channelId, item.kind, [item.artifactId])).get(item.artifactId);
    if (held?.outputHash === proof.outputHash) return false;
    // The version is fixed before the row is checked again: a live write in between takes it first, and
    // this publication is then refused as stale instead of replacing the newer output.
    const version = ((await this.graph.current(guildId, channelId, item.kind, item.artifactId))?.version ?? 0) + 1;
    const messages = await this.graph.ensureMessages(guildId, channelId,
      proof.dependencies.map(({ messageId, authorId, timestampMs }) => ({ messageId, authorId, timestampMs })), item.at);
    if (proof.dependencies.some((dependency) => !messages.has(dependency.messageId))) return false;
    if (!sameArtifactProof(await item.current(), proof)) return false;
    const result = await this.graph.publish({
      guildId, channelId, kind: item.kind, artifactId: item.artifactId, version, completeness: "flattened",
      purpose: proof.purpose ?? "reply", audienceUserId: proof.audience.userId, outputHash: proof.outputHash, attachmentHash: proof.outputAssetsHash ?? null,
      lineage: { ...(proof.actors ? { actors: proof.actors } : {}), ...(proof.resources ? { resources: proof.resources } : {}),
        ...(proof.publicWeb ? { publicWeb: proof.publicWeb } : {}), ...(proof.publicTools ? { publicTools: proof.publicTools } : {}) },
      parents: proof.dependencies.map((dependency) => ({ revisionId: messages.get(dependency.messageId)!, projection: projectionKey(dependency.projection),
        representationHash: dependency.representationHash, assetsHash: dependency.assetsHash ?? null })),
      publishedAt: item.at,
    });
    if (result.status !== "published") return false;
    if (!sameArtifactProof(await item.current(), proof)) {
      await this.graph.retract(guildId, channelId, item.kind, item.artifactId, result.revisionId);
      return false;
    }
    return true;
  }
}

const sameArtifactProof = (current: ContextProvenance | null, proof: ContextProvenance): boolean => JSON.stringify(current) === JSON.stringify(proof);

export interface ProvenanceBackfillTotals { replies: { imported: number; skipped: number }; artifacts: { imported: number; skipped: number } }

// Imports everything written before the graph: reply proofs from the origin store, then every memory row's
// claim, aliases and callback, then relations. Restartable and idempotent, so it runs on every start.
export async function backfillProvenanceGraph(input: { graph: ProvenanceGraphStore; origins: LegacyReplyProofSource | null;
  memories: Pick<MemoryRepository, "findById" | "pageProofMemories" | "pageProofRelations" | "findProofRelation"> | null; pageSize?: number }): Promise<ProvenanceBackfillTotals> {
  const limit = input.pageSize ?? 200;
  const backfill = new ProvenanceBackfill(input.graph, input.origins);
  const totals: ProvenanceBackfillTotals = { replies: { imported: 0, skipped: 0 }, artifacts: { imported: 0, skipped: 0 } };
  for (let cursor: BackfillCursor | null = null, first = true; input.origins && (first || cursor); first = false) {
    const batch = await backfill.runBatch(cursor, limit);
    totals.replies.imported += batch.imported; totals.replies.skipped += batch.skipped; cursor = batch.next;
  }
  const count = async (items: readonly LegacyArtifact[]): Promise<void> => {
    for (const item of items) if (await backfill.importArtifact(item)) totals.artifacts.imported++; else totals.artifacts.skipped++;
  };
  const memories = input.memories;
  if (memories?.pageProofMemories) for (let after: string | null = null; ;) {
    const page = await memories.pageProofMemories(after, limit);
    for (const memory of page) await count(legacyMemoryArtifacts(memory, () => memories.findById(memory.guildId, memory.id)));
    if (page.length < limit) break; after = page.at(-1)!.id;
  }
  if (memories?.pageProofRelations && memories.findProofRelation) for (let after: string | null = null; ;) {
    const page = await memories.pageProofRelations(after, limit);
    for (const row of page) {
      const item = legacyRelationArtifact(row, () => memories.findProofRelation!(row.guildId, row.id));
      await count(item ? [item] : []);
    }
    if (page.length < limit) break; after = page.at(-1)!.id;
  }
  return totals;
}
