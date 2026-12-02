import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach } from "vitest";

import type { CitedSource, GuardedContextPort, GuardedContextSource } from "../../src/application/chat/guarded-conversation-context.js";
import type { CharacterRuntime } from "../../src/application/chat/character-runtime.js";
import type { MemoryRepository } from "../../src/application/memory/memory.js";
import type { DefaultMemoryEngine } from "../../src/application/memory/memory-engine.js";
import { ProvenanceAdmissionGate, type ProvenanceDecision } from "../../src/application/provenance/provenance-admission.js";
import { backfillProvenanceGraph } from "../../src/application/provenance/provenance-backfill.js";
import { ProvenanceShadowWriter, type ProvenanceArtifactShadow } from "../../src/application/provenance/provenance-shadow.js";
import { createSqliteDatabaseConnection } from "../../src/infrastructure/database/sqlite-database.js";
import { SqliteMessageRevocationStore } from "../../src/infrastructure/persistence/sqlite-message-revocation-store.js";
import { SqliteProvenanceGraphStore } from "../../src/infrastructure/persistence/sqlite-provenance-graph-store.js";

const close: (() => void)[] = [];
type Fixture = { port: GuardedContextPort; sources: ReadonlyMap<string, GuardedContextSource>; denied?: ReadonlySet<string> };
// The fixtures on one graph: a message any of them still has, and none denies, is still there.
const peers = new WeakMap<SqliteProvenanceGraphStore, Fixture[]>();
afterEach(() => { for (const cleanup of close.splice(0)) cleanup(); });

export interface FixtureGraph {
  graph: SqliteProvenanceGraphStore;
  revocations: SqliteMessageRevocationStore;
  writer: ProvenanceShadowWriter;
  // Records what the fixture holds now: each bot reply with a proof, as delivery records it, and each
  // memory row's claim, aliases, callback and relations, as the startup backfill imports them.
  sync(): Promise<void>;
  // An observed Discord delete of these messages. Whatever the fixture holds is recorded first, as it was
  // delivered or written before the delete.
  revoke(messageIds: readonly string[]): Promise<void>;
  // Production's artifact dual-write, for components bound with bindProvenanceShadow.
  record: ProvenanceArtifactShadow;
}

// Stands in for production's provenance wiring around a guarded-context fixture: a real graph in a
// temporary database, the admission gate on the port, and the citation checks beside it. Every reader
// decision first records what the fixture holds, so a reply or memory seeded directly into the fixture
// is in the graph the way a delivered or backfilled one is in production.
//
// The citation check treats a message the fixture no longer has, or denies, as gone: production sees a
// deleted Discord message as a revocation and a denied one as forgotten or opted out.
//
// `shared` puts a second fixture of the same channel on the first one's graph, as one production database.
// `engine` and `runtime` get production's dual-write: each claim, alias, relation, character claim,
// callback and authored edit they commit is published to the graph as it is written.
export function fixtureGraph(fixture: Fixture,
  options: { memories?: MemoryRepository; shared?: FixtureGraph; engine?: DefaultMemoryEngine; runtime?: CharacterRuntime } = {}): FixtureGraph {
  let store = options.shared;
  if (!store) {
    const connection = createSqliteDatabaseConnection(mkdtempSync(join(tmpdir(), "fixture-graph-"))); close.push(() => connection.close());
    const graph = new SqliteProvenanceGraphStore(connection.database);
    store = { graph, revocations: new SqliteMessageRevocationStore(connection.database), writer: new ProvenanceShadowWriter(graph) } as FixtureGraph;
  }
  const { graph, revocations, writer } = store;
  const members = peers.get(graph) ?? []; members.push(fixture); peers.set(graph, members);
  const gate = new ProvenanceAdmissionGate(graph);
  const { guildId, channelId } = fixture.port;
  const recorded = new Map<string, string>();
  const sync = async (): Promise<void> => {
    const replies = [...fixture.sources].filter(([, source]) => source.origin === "chat" && source.provenance)
      .sort(([, left], [, right]) => left.event.timestampMs - right.event.timestampMs);
    for (const [messageId, source] of replies) {
      const key = JSON.stringify(source.provenance);
      if (recorded.get(messageId) === key) continue;
      recorded.set(messageId, key);
      await writer.recordReplyPart({ guildId, channelId, messageId, origin: "chat", sourceMessageId: source.sourceMessageId ?? null, createdAt: source.event.timestampMs,
        contextProvenance: source.provenance }, source.provenance!.dependencies.map((dependency) => ({ messageId: dependency.messageId,
        origin: fixture.sources.get(dependency.messageId)?.origin === "chat" ? "chat" as const : "human" as const, direct: true, carriers: [] })));
    }
    if (options.memories) await backfillProvenanceGraph({ graph, origins: null, memories: options.memories });
  };
  const gone = (source: CitedSource): boolean => members.some((member) => member.denied?.has(source.messageId) === true) ||
    !members.some((member) => member.sources.has(source.messageId));
  fixture.port.sourcesAllowed ??= (cited): Promise<readonly boolean[]> => Promise.resolve(cited.map((source) => !gone(source)));
  fixture.port.revoked ??= (ids): Promise<readonly boolean[]> => revocations.revoked(ids.map((messageId) => ({ guildId, channelId, messageId })));
  fixture.port.graph = { decide: async (kind, candidates, audienceUserId): Promise<readonly ProvenanceDecision[]> => {
    await sync();
    return gate.decideDetailed(kind, { guildId, channelId, audienceUserId }, candidates);
  } };
  const record: ProvenanceArtifactShadow = (artifact) => writer.recordArtifact(artifact);
  options.engine?.observeArtifacts(async (artifact) => { await record({ ...artifact, at: Date.now() }); });
  options.runtime?.bindProvenanceShadow(record);
  return { graph, revocations, writer, sync, record,
    revoke: async (messageIds): Promise<void> => { await sync(); await revocations.revoke({ guildId, channelId, messageIds, revokedAt: Date.now() }); } };
}
