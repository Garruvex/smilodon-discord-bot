import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { hashContent } from "../../src/application/assets/content-hash.js";
import type { ChatSessionExchange } from "../../src/application/chat/chat-state-store.js";
import type { ContextProvenance } from "../../src/application/chat/context-provenance.js";
import { GuardedConversationContext, type CitedSource } from "../../src/application/chat/guarded-conversation-context.js";
import type { RepositoryIngestInput } from "../../src/application/memory/memory.js";
import { memoryClaimPayload, memoryClaimProof } from "../../src/application/memory/memory-claim-provenance.js";
import { ProvenanceAdmissionGate, type ProvenanceDecision, type ProvenanceReport } from "../../src/application/provenance/provenance-admission.js";
import { ProvenanceShadowWriter } from "../../src/application/provenance/provenance-shadow.js";
import { createSqliteDatabaseConnection } from "../../src/infrastructure/database/sqlite-database.js";
import { SqliteMemoryRepository } from "../../src/infrastructure/persistence/sqlite-memory-repository.js";
import { SqliteMessageRevocationStore } from "../../src/infrastructure/persistence/sqlite-message-revocation-store.js";
import { SqliteProvenanceGraphStore } from "../../src/infrastructure/persistence/sqlite-provenance-graph-store.js";
import { guardedEvent, guardedFixture } from "../helpers/guarded-context-fixture.js";

const close: (() => void)[] = [];
afterEach(() => { for (const cleanup of close.splice(0)) cleanup(); });

// Every stored artifact is admitted through the provenance graph alone. A complete flattened proof no
// longer admits anything by itself, and no cited message is ever fetched again to check one.
async function channel(): Promise<{
  fixture: ReturnType<typeof guardedFixture>; graph: SqliteProvenanceGraphStore; writer: ProvenanceShadowWriter; repository: SqliteMemoryRepository;
  reports: ProvenanceReport[]; template: ContextProvenance; reply: (id: string, at: number, content: string, expiresAt?: number | null, graph?: boolean) => Promise<ContextProvenance>;
  reads: () => string[];
}> {
  const connection = createSqliteDatabaseConnection(mkdtempSync(join(tmpdir(), "provenance-v2-only-"))); close.push(() => connection.close());
  const graph = new SqliteProvenanceGraphStore(connection.database);
  const revocations = new SqliteMessageRevocationStore(connection.database);
  const repository = new SqliteMemoryRepository(connection.database);
  const reports: ProvenanceReport[] = [];
  const gate = new ProvenanceAdmissionGate(graph, (report) => reports.push(report));
  const writer = new ProvenanceShadowWriter(graph);
  const fixture = guardedFixture(guardedEvent("question", 1_000, "I like tea"));
  for (let index = 0; index < 30; index++) fixture.add(guardedEvent(`cited-${index}`, 100 + index, `earlier ${index}`));
  fixture.port.sourcesAllowed = vi.fn((sources: readonly CitedSource[]) => Promise.resolve(sources.map(() => true)));
  fixture.port.revoked = (ids): Promise<readonly boolean[]> => revocations.revoked(ids.map((messageId) => ({ guildId: "guild", channelId: "channel", messageId })));
  fixture.port.graph = { decide: (kind, candidates, audienceUserId): Promise<ProvenanceDecision[]> =>
    gate.decideDetailed(kind, { guildId: "guild", channelId: "channel", audienceUserId }, candidates) };
  const prior = await GuardedConversationContext.open(fixture.port, { count: 40, budget: 12_000, burstIds: [] });
  const template = prior.provenance("template")!;
  expect(template.coverage).toBe("complete");
  // A reply part whose complete proof cites all 31 earlier messages; in the graph unless graph is false.
  const reply = async (id: string, at: number, content: string, expiresAt: number | null = null, inGraph = true): Promise<ContextProvenance> => {
    const proof = prior.provenance(content)!;
    fixture.sources.set(id, { event: guardedEvent(id, at, content, "bot"), origin: "chat", provenance: proof });
    if (inGraph) {
      expect(await writer.recordReplyPart({ guildId: "guild", channelId: "channel", messageId: id, origin: "chat", sourceMessageId: "question", contextProvenance: proof, createdAt: at },
        prior.graphInputs(), expiresAt)).toBe("published");
    }
    return proof;
  };
  const read = vi.mocked(fixture.port.read);
  return { fixture, graph, writer, repository, reports, template, reply, reads: () => read.mock.calls.map(([id]) => id) };
}

const moveOn = (fixture: ReturnType<typeof guardedFixture>): void => {
  for (let index = 0; index < 5; index++) fixture.add(guardedEvent(`recent-${index}`, 50_000 + index, `later ${index}`, "bob"));
  fixture.add(guardedEvent("current", 100_000, "and who's bringing food?")); fixture.port.sourceMessageId = "current";
};

describe("stored artifacts are admitted through the provenance graph alone", () => {
  it("admits an earlier reply only when the graph has it, without reading what its proof cites", async () => {
    const { fixture, reply, reads, reports } = await channel();
    await reply("in-graph", 2_000, "We decided on Friday.");
    const missing = await reply("not-in-graph", 2_001, "We decided on Saturday.", null, false);
    expect(missing.coverage).toBe("complete");
    moveOn(fixture);
    vi.mocked(fixture.port.read).mockClear();
    const lease = await GuardedConversationContext.open(fixture.port, { count: 40, budget: 12_000, burstIds: [] });
    const history = lease.history.map((event) => event.messageId);
    expect(history).toContain("in-graph");
    expect(history).not.toContain("not-in-graph");
    // The 30 cited messages are in the window as history, never as a proof check of either reply.
    expect(lease.provenance("answer")!.unresolved).toEqual(["graph_ancestry"]);
    expect(reports).toContainEqual(expect.objectContaining({ kind: "reply_part", missing: 1 }));
    expect(reads().filter((id) => id === "not-in-graph")).toHaveLength(1);
  });

  it("reuses a session exchange through its parts' graph revisions and never fetches the messages its proof cites", async () => {
    const { fixture, reply, reads } = await channel();
    await reply("part-a", 2_000, "We decided ");
    await reply("part-b", 2_001, "on Friday.");
    const prior = await GuardedConversationContext.open(fixture.port, { count: 40, budget: 12_000, burstIds: [] });
    const exchange: ChatSessionExchange = { user: { content: "I like tea", createdAt: 1_000, sourceMessageId: "question" },
      assistant: { content: "We decided on Friday.", createdAt: 2_001, messageIds: ["part-a", "part-b"] }, contextProvenance: prior.provenance("We decided on Friday.") };
    moveOn(fixture);
    const lease = await GuardedConversationContext.open(fixture.port, { count: 3, budget: 12_000, burstIds: [] });
    vi.mocked(fixture.port.read).mockClear();
    const prepare = vi.fn(() => Promise.resolve()); fixture.port.prepareValidation = prepare;
    expect(await lease.sessions([exchange])).toEqual([exchange]);
    expect(reads().filter((id) => id.startsWith("cited-"))).toEqual([]);
    for (const [ids] of prepare.mock.calls as unknown as [readonly string[]][]) expect(ids.filter((id) => id.startsWith("cited-"))).toEqual([]);
  });

  it("drops a session exchange whose delivered parts the graph does not have, even with a complete proof", async () => {
    const { fixture, reply } = await channel();
    await reply("part-a", 2_000, "We decided ", null, false);
    const prior = await GuardedConversationContext.open(fixture.port, { count: 40, budget: 12_000, burstIds: [] });
    const exchange: ChatSessionExchange = { user: { content: "I like tea", createdAt: 1_000, sourceMessageId: "question" },
      assistant: { content: "We decided ", createdAt: 2_000, messageIds: ["part-a"] }, contextProvenance: prior.provenance("We decided ") };
    expect(exchange.contextProvenance!.coverage).toBe("complete");
    moveOn(fixture);
    expect(await (await GuardedConversationContext.open(fixture.port, { count: 3, budget: 12_000, burstIds: [] })).sessions([exchange])).toEqual([]);
  });

  it("admits a session-only reply until its session expires, then never again", async () => {
    const { fixture, reply } = await channel();
    await reply("session-live", 2_000, "Just between us.", Date.now() + 60_000);
    await reply("session-over", 2_001, "Also between us.", Date.now() - 1);
    moveOn(fixture);
    const history = (await GuardedConversationContext.open(fixture.port, { count: 40, budget: 12_000, burstIds: [] })).history.map((event) => event.messageId);
    expect(history).toContain("session-live");
    expect(history).not.toContain("session-over");
  });

  it("does not recall a claim the graph does not have, however complete its proof", async () => {
    const { fixture, repository } = await channel();
    const input: RepositoryIngestInput = { guildId: "guild", kind: "fact", audience: "channel", ownerUserId: null, channelId: "channel", isolationChannelId: null,
      subjectType: "member", subjectId: "alice", topic: "preference", slot: "drink", statement: "likes tea", status: "active", source: "live", importance: 1,
      embedding: null, embeddingModel: null, expiresAt: null, now: 1_000, sourceMessageId: "question", sourceChannelId: "channel", assertedByUserId: "alice",
      sourceQuote: "I like tea", sourceTimestampMs: 1_000 };
    const source = await GuardedConversationContext.open(fixture.port, { count: 10, budget: 12_000, burstIds: [] });
    const claim = await repository.ingest({ ...input, contextProvenance: source.provenance(memoryClaimPayload(input), "memory_claim") });
    expect(claim.contextProvenance?.coverage).toBe("complete");
    moveOn(fixture);
    expect(await (await GuardedConversationContext.open(fixture.port, { count: 3, budget: 12_000, burstIds: [] })).memories([claim], true)).toEqual([]);
  });

  it("drops a stored reply or claim built on a configuration that has since changed, and the turn stays valid", async () => {
    const { fixture, writer, repository } = await channel();
    let persona = "persona v1";
    fixture.port.resource = (key): Promise<string | null> => Promise.resolve(key.kind === "persona_configuration" ? persona : null);
    const built = await GuardedConversationContext.open(fixture.port, { count: 40, budget: 12_000, burstIds: [] });
    expect(await built.resource({ kind: "persona_configuration", id: "current" })).toBe("persona v1");
    const proof = built.provenance("In character: Friday.")!;
    expect(proof.resources).toEqual([expect.objectContaining({ kind: "persona_configuration" })]);
    fixture.sources.set("styled", { event: guardedEvent("styled", 2_000, "In character: Friday.", "bot"), origin: "chat", provenance: proof });
    expect(await writer.recordReplyPart({ guildId: "guild", channelId: "channel", messageId: "styled", origin: "chat", sourceMessageId: "question", contextProvenance: proof, createdAt: 2_000 },
      built.graphInputs())).toBe("published");
    const input: RepositoryIngestInput = { guildId: "guild", kind: "fact", audience: "channel", ownerUserId: null, channelId: "channel", isolationChannelId: null,
      subjectType: "member", subjectId: "alice", topic: "preference", slot: "drink", statement: "likes tea", status: "active", source: "live", importance: 1,
      embedding: null, embeddingModel: null, expiresAt: null, now: 1_000, sourceMessageId: "question", sourceChannelId: "channel", assertedByUserId: "alice",
      sourceQuote: "I like tea", sourceTimestampMs: 1_000 };
    const claim = await repository.ingest({ ...input, contextProvenance: built.provenance(memoryClaimPayload(input), "memory_claim") });
    expect(await writer.recordArtifact({ kind: "claim", artifactId: claim.id, proof: memoryClaimProof(claim.contextProvenance, claim, "graph")!, inputs: built.graphInputs(), at: 2_000 }))
      .toBe("published");
    fixture.add(guardedEvent("current", 100_000, "what did we decide?")); fixture.port.sourceMessageId = "current";
    const before = await GuardedConversationContext.open(fixture.port, { count: 40, budget: 12_000, burstIds: [] });
    expect(before.history.map((event) => event.messageId)).toContain("styled");
    expect(await before.memories([claim], true)).toHaveLength(1);
    // The persona is edited: what was built on the old one is left out, rather than failing the turn.
    persona = "persona v2";
    const after = await GuardedConversationContext.open(fixture.port, { count: 40, budget: 12_000, burstIds: [] });
    expect(after.history.map((event) => event.messageId)).not.toContain("styled");
    expect(await after.memories([claim], true)).toEqual([]);
    expect(await after.validate("effect")).toBe(true);
  });

  it("admits nothing stored when the port has no graph", async () => {
    const { fixture, reply } = await channel();
    await reply("in-graph", 2_000, "We decided on Friday.");
    moveOn(fixture);
    delete fixture.port.graph;
    expect((await GuardedConversationContext.open(fixture.port, { count: 40, budget: 12_000, burstIds: [] })).history.map((event) => event.messageId)).not.toContain("in-graph");
  });
});

describe("the admission gate", () => {
  it("decides from the graph alone and reports counts, not IDs", async () => {
    const { graph, reply, reports } = await channel();
    await reply("in-graph", 2_000, "We decided on Friday.");
    const gate = new ProvenanceAdmissionGate(graph, (report) => reports.push(report));
    reports.length = 0;
    const decisions = await gate.decideDetailed("reply_part", { guildId: "guild", channelId: "channel", audienceUserId: null }, [
      { graphKind: "reply_part", artifactId: "in-graph" }, { graphKind: "reply_part", artifactId: "absent" },
      { graphKind: "reply_part", artifactId: "in-graph", outputHash: hashContent("something else") }]);
    expect(decisions.map((decision) => decision.admitted)).toEqual([true, false, false]);
    expect(decisions[0]!.messages.map((message) => message.messageId)).toEqual(expect.arrayContaining(["question", "cited-0", "cited-29"]));
    expect(reports).toEqual([{ kind: "reply_part", candidates: 3, admitted: 1, missing: 1, rejected: 1, reasons: ["stale"] }]);
    expect(JSON.stringify(reports)).not.toContain("in-graph");
  });

  it("fails closed when the graph cannot be read", async () => {
    const { graph } = await channel();
    vi.spyOn(graph, "currentOutputs").mockRejectedValueOnce(new Error("down"));
    const gate = new ProvenanceAdmissionGate(graph);
    expect(await gate.decideDetailed("claim", { guildId: "guild", channelId: "channel", audienceUserId: null }, [{ graphKind: "claim", artifactId: "x" }]))
      .toEqual([{ admitted: false, messages: [] }]);
  });
});
