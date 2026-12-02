import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { hashContent } from "../../src/application/assets/content-hash.js";
import { callbackProofPayload, type CharacterCallbackState } from "../../src/application/chat/character-callbacks.js";
import { GuardedConversationContext, type CitedSource } from "../../src/application/chat/guarded-conversation-context.js";
import type { Memory, RelationCreateInput, RepositoryIngestInput } from "../../src/application/memory/memory.js";
import { memoryAliasPayload } from "../../src/application/memory/memory-alias-provenance.js";
import { memoryClaimPayload, memoryClaimProof } from "../../src/application/memory/memory-claim-provenance.js";
import { memoryRelationPayload } from "../../src/application/memory/memory-relation-provenance.js";
import { ProvenanceAdmissionGate, parseProvenanceReaderModes, type ProvenanceDecision, type ProvenanceReaderMode } from "../../src/application/provenance/provenance-admission.js";
import { ProvenanceBackfill, backfillProvenanceGraph } from "../../src/application/provenance/provenance-backfill.js";
import { legacyMemoryArtifacts, legacyRelationArtifact } from "../../src/application/provenance/legacy-artifacts.js";
import { ProvenanceShadowWriter } from "../../src/application/provenance/provenance-shadow.js";
import { createSqliteDatabaseConnection } from "../../src/infrastructure/database/sqlite-database.js";
import { SqliteMemoryRepository } from "../../src/infrastructure/persistence/sqlite-memory-repository.js";
import { SqliteMessageOriginStore } from "../../src/infrastructure/persistence/sqlite-message-origin-store.js";
import { SqliteMessageRevocationStore } from "../../src/infrastructure/persistence/sqlite-message-revocation-store.js";
import { SqliteProvenanceGraphStore } from "../../src/infrastructure/persistence/sqlite-provenance-graph-store.js";
import { guardedEvent, guardedFixture } from "../helpers/guarded-context-fixture.js";
import { guildId } from "../helpers/settings-fixtures.js";

const close: (() => void)[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const cleanup of close.splice(0)) cleanup(); });

const claimInput = (statement: string, slot = "drink"): RepositoryIngestInput => ({ guildId, kind: "fact", audience: "channel", ownerUserId: null, channelId: "channel",
  isolationChannelId: null, subjectType: "member", subjectId: "alice", topic: "preference", slot, statement, status: "active", source: "live",
  importance: 1, embedding: null, embeddingModel: null, expiresAt: null, now: 1_000, sourceMessageId: "fact-src", sourceChannelId: "channel",
  assertedByUserId: "alice", sourceQuote: "I like tea", sourceTimestampMs: 1_000 });

// Alice said she likes tea and a claim was built from it before the graph existed: the memory row holds a
// complete v1 proof, and the graph has nothing for it.
async function channel(): Promise<{
  graph: SqliteProvenanceGraphStore; repository: SqliteMemoryRepository; origins: SqliteMessageOriginStore; claim: Memory; source: GuardedConversationContext;
  revoke: (messageId: string) => Promise<unknown>; open: () => Promise<GuardedConversationContext>;
}> {
  const connection = createSqliteDatabaseConnection(mkdtempSync(join(tmpdir(), "provenance-artifact-backfill-"))); close.push(() => connection.close());
  const graph = new SqliteProvenanceGraphStore(connection.database);
  const revocations = new SqliteMessageRevocationStore(connection.database);
  const repository = new SqliteMemoryRepository(connection.database);
  const origins = new SqliteMessageOriginStore(connection.database);
  const gate = new ProvenanceAdmissionGate(graph, parseProvenanceReaderModes("claim=v2,alias=v2,relation=v2,character_state=v2"));
  const fixture = guardedFixture(guardedEvent("fact-src", 1_000, "I like tea"), { guildId, channelId: "channel" });
  fixture.port.sourcesAllowed = vi.fn((sources: readonly CitedSource[]) => Promise.resolve(sources.map(() => true)));
  fixture.port.revoked = (ids): Promise<readonly boolean[]> => revocations.revoked(ids.map((messageId) => ({ guildId, channelId: "channel", messageId })));
  fixture.port.graph = { mode: (kind): ProvenanceReaderMode => gate.mode(kind),
    decide: (kind, candidates, audienceUserId): Promise<ProvenanceDecision[]> => gate.decideDetailed(kind, { guildId, channelId: "channel", audienceUserId }, candidates) };
  const source = await GuardedConversationContext.open(fixture.port, { count: 10, budget: 12_000, burstIds: [] });
  const claim = await repository.ingest({ ...claimInput("likes tea"), contextProvenance: source.provenance(memoryClaimPayload(claimInput("likes tea")), "memory_claim") });
  for (let index = 0; index < 5; index++) fixture.add(guardedEvent(`recent-${index}`, 50_000 + index, `later ${index}`, "bob"));
  fixture.add(guardedEvent("current", 100_000, "what should I order?")); fixture.port.sourceMessageId = "current";
  return { graph, repository, origins, claim, source,
    revoke: (messageId) => revocations.revoke({ guildId, channelId: "channel", messageIds: [messageId], revokedAt: 99_000 }),
    open: () => GuardedConversationContext.open(fixture.port, { count: 3, budget: 12_000, burstIds: [] }) };
}

const reread = (repository: SqliteMemoryRepository, memory: Memory) => (): Promise<Memory | null> => repository.findById(memory.guildId, memory.id);

describe("legacy artifact backfill", () => {
  it("imports a pre-graph claim so the graph admits it, and a rerun imports nothing", async () => {
    const { graph, repository, origins, claim, open } = await channel();
    expect(await graph.current(guildId, "channel", "claim", claim.id)).toBeNull();
    expect(await backfillProvenanceGraph({ graph, origins, memories: repository })).toEqual({ replies: { imported: 0, skipped: 0 }, artifacts: { imported: 1, skipped: 0 } });
    const lease = await open();
    expect(await lease.memories([claim], true)).toHaveLength(1);
    // Admitted through the graph: the reply's proof leaves the claim's ancestry to the graph.
    expect(lease.provenance("answer")!.unresolved).toEqual(["graph_ancestry"]);
    expect(lease.graphInputs()).toContainEqual(expect.objectContaining({ artifact: { kind: "claim", artifactId: claim.id, outputHash: claim.contextProvenance!.outputHash } }));
    expect(await backfillProvenanceGraph({ graph, origins, memories: repository })).toEqual({ replies: { imported: 0, skipped: 0 }, artifacts: { imported: 0, skipped: 1 } });
  });

  it("leaves a dual-written claim alone and publishes the next version when the graph holds an older output", async () => {
    const { graph, repository, claim, source } = await channel();
    const writer = new ProvenanceShadowWriter(graph);
    const record = (memory: Memory): Promise<string> =>
      writer.recordArtifact({ kind: "claim", artifactId: memory.id, proof: memoryClaimProof(memory.contextProvenance, memory, "graph")!, inputs: source.graphInputs(), at: 2_000 });
    expect(await record(claim)).toBe("published");
    const backfill = new ProvenanceBackfill(graph, null);
    const [item] = legacyMemoryArtifacts(claim, reread(repository, claim));
    expect(await backfill.importArtifact(item!)).toBe(false);
    // The row was corrected later, but that write's graph shadow failed: the graph still holds "likes tea".
    const corrected: Memory = { ...claim, statement: "likes coffee", contextProvenance: source.provenance(memoryClaimPayload(claimInput("likes coffee")), "memory_claim") };
    const [next] = legacyMemoryArtifacts(corrected, () => Promise.resolve(corrected));
    expect(await backfill.importArtifact(next!)).toBe(true);
    expect((await graph.currentOutputs(guildId, "channel", "claim", [claim.id])).get(claim.id)?.outputHash).toBe(corrected.contextProvenance!.outputHash);
    expect((await graph.current(guildId, "channel", "claim", claim.id))!.version).toBe(2);
  });

  it("skips a claim whose source was revoked, and one forgotten while it was being imported", async () => {
    const { graph, repository, claim, revoke } = await channel();
    const backfill = new ProvenanceBackfill(graph, null);
    const changing = legacyMemoryArtifacts(claim, () => Promise.resolve({ ...claim, contextProvenance: null }))[0]!;
    expect(await backfill.importArtifact(changing)).toBe(false);
    expect(await graph.current(guildId, "channel", "claim", claim.id)).toBeNull();
    await revoke("fact-src");
    expect(await backfill.importArtifact(legacyMemoryArtifacts(claim, reread(repository, claim))[0]!)).toBe(false);
    expect(await graph.current(guildId, "channel", "claim", claim.id)).toBeNull();
  });

  it("lets a live correction written during the import win", async () => {
    const { graph, claim, source } = await channel();
    const writer = new ProvenanceShadowWriter(graph);
    const corrected: Memory = { ...claim, statement: "likes coffee", contextProvenance: source.provenance(memoryClaimPayload(claimInput("likes coffee")), "memory_claim") };
    let row: Memory = claim;
    // The row is corrected, and the correction shadowed, between the backfill's checks and its publication.
    const item = legacyMemoryArtifacts(claim, async () => {
      const seen = row;
      if (row === claim) {
        row = corrected;
        expect(await writer.recordArtifact({ kind: "claim", artifactId: claim.id, proof: corrected.contextProvenance!, inputs: source.graphInputs(), at: 3_000 })).toBe("published");
      }
      return seen;
    })[0]!;
    expect(await new ProvenanceBackfill(graph, null).importArtifact(item)).toBe(false);
    expect((await graph.currentOutputs(guildId, "channel", "claim", [claim.id])).get(claim.id)?.outputHash).toBe(corrected.contextProvenance!.outputHash);
  });

  it("retracts a claim whose proof changed right after publication", async () => {
    const { graph, repository, claim } = await channel();
    let reads = 0;
    const item = legacyMemoryArtifacts(claim, async () => (++reads >= 2 ? { ...claim, contextProvenance: null } : repository.findById(guildId, claim.id)))[0]!;
    expect(await new ProvenanceBackfill(graph, null).importArtifact(item)).toBe(false);
    expect(await graph.current(guildId, "channel", "claim", claim.id)).toBeNull();
  });

  it("imports aliases and a planned callback from the same memory row", async () => {
    const { graph, repository, source } = await channel();
    const input = claimInput("is called Ali", "alias");
    const memory = await repository.ingest({ ...input, contextProvenance: source.provenance(memoryClaimPayload(input), "memory_claim") });
    const alias = { value: "Ali", observedAt: 1_000, contextProvenance: source.provenance(memoryAliasPayload(memory, "Ali"), "identity_alias") };
    const state: CharacterCallbackState = { dueAt: 5_000, expiresAt: 9_000, status: "pending", revision: memory.updatedAt, attempts: 0, attemptId: null, leaseUntil: null,
      messageId: null, nextAttemptAt: 5_000, deliveryChannelId: "channel", sourceIds: [], eventMessageId: null };
    const callback = { ...state, contextProvenance: source.provenance(callbackProofPayload(memory, state), "character_state") };
    expect(await repository.compareAndSetStructuredValue({ guildId, memoryId: memory.id, updatedAt: memory.updatedAt, expected: memory.structuredValue ?? null,
      value: { observedSubjectNames: [alias], callback } })).toBe(true);
    const stored = (await repository.findById(guildId, memory.id))!;
    expect(legacyMemoryArtifacts(stored, reread(repository, stored)).map((item) => `${item.kind}:${item.artifactId}`).sort())
      .toEqual([`alias:${memory.id}/Ali`, `callback:${memory.id}`, `claim:${memory.id}`]);
    expect((await backfillProvenanceGraph({ graph, origins: null, memories: repository })).artifacts.imported).toBe(4);
    expect((await graph.currentOutputs(guildId, "channel", "alias", [`${memory.id}/Ali`])).get(`${memory.id}/Ali`)?.outputHash).toBe(alias.contextProvenance!.outputHash);
    expect((await graph.currentOutputs(guildId, "channel", "callback", [memory.id])).get(memory.id)?.outputHash).toBe(callback.contextProvenance!.outputHash);
  });

  it("imports a pre-graph relation under its payload hash and pages through many rows", async () => {
    const { graph, repository, origins, source } = await channel();
    const relations: RelationCreateInput[] = ["bob", "carol", "dave"].map((to) => ({ guildId, channelId: "channel", fromSubjectType: "member", fromSubjectId: "alice",
      predicate: "allied_with", kind: "association", toSubjectType: "member", toSubjectId: to, isolationChannelId: null, supportingMemoryId: null, now: 1_000 }) satisfies RelationCreateInput);
    for (const relation of relations) {
      const payload = memoryRelationPayload(relation)!;
      expect(await repository.createRelations([{ ...relation, contextProvenance: source.provenance(payload, "relation") }])).toBe(1);
    }
    const [row] = await repository.pageProofRelations(null, 1);
    const item = legacyRelationArtifact(row!, () => repository.findProofRelation(guildId, row!.id));
    expect(item).toMatchObject({ kind: "relation", artifactId: hashContent(row!.payload!) });
    // One claim plus three relations, two rows a page.
    expect(await backfillProvenanceGraph({ graph, origins, memories: repository, pageSize: 2 })).toEqual({ replies: { imported: 0, skipped: 0 }, artifacts: { imported: 4, skipped: 0 } });
    const hashes = relations.map((relation) => hashContent(memoryRelationPayload(relation)!));
    expect((await graph.currentOutputs(guildId, "channel", "relation", hashes)).size).toBe(3);
  });
});
