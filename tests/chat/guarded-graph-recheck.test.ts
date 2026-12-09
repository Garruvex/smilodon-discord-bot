import { describe, expect, it, vi } from "vitest";

import { hashContent } from "../../src/application/assets/content-hash.js";
import { GuardedConversationContext } from "../../src/application/chat/guarded-conversation-context.js";
import { fixtureGraph, type FixtureGraph } from "../helpers/fixture-graph.js";
import { guardedEvent, guardedFixture } from "../helpers/guarded-context-fixture.js";

const policy = { count: 40, budget: 12000, burstIds: [] };

// Production 2026-12-02: memory recall validated the lease once per candidate, and each pass rechecked
// every graph-admitted artifact. Hundreds of passes took 18 of the turn's 30 seconds. Between effects a
// snapshot adapter now rechecks the graph only when the channel's revocation revision has moved.
async function setup(withRevision: boolean): Promise<{ lease: GuardedConversationContext; decide: ReturnType<typeof vi.fn>; graph: FixtureGraph }> {
  const fixture = guardedFixture(guardedEvent("current", 100_000, "<@bot> what did you say?"));
  // The reply's source is older than the window; nobody has forgotten it.
  fixture.port.sourcesAllowed = (cited): Promise<readonly boolean[]> => Promise.resolve(cited.map(() => true));
  const graph = fixtureGraph(fixture);
  const template = (await GuardedConversationContext.open(fixture.port, policy)).provenance("template")!;
  const content = "bot answer";
  fixture.sources.set("reply", { event: guardedEvent("reply", 50_000, content, "bot"), origin: "chat", provenance: { ...template, outputHash: hashContent(content),
    dependencies: [{ guildId: "guild", channelId: "channel", messageId: "old", authorId: "alice", timestampMs: 1_000, representationHash: hashContent("old") }] } });
  fixture.port.snapshotCurrent = (): Promise<boolean> => Promise.resolve(true);
  if (withRevision) fixture.port.revocationRevision = (): Promise<number> => graph.revocations.revision("guild", "channel");
  const gate = fixture.port.graph!;
  const decide = vi.fn((...args: Parameters<typeof gate.decide>) => gate.decide(...args));
  fixture.port.graph = { decide };
  const lease = await GuardedConversationContext.open(fixture.port, policy);
  expect(lease.history.map((event) => event.messageId)).toContain("reply");
  decide.mockClear();
  return { lease, decide, graph };
}

describe("graph rechecks between effects", () => {
  it("skips the graph recheck while the revocation revision is unchanged, and always rechecks at effects", async () => {
    const { lease, decide } = await setup(true);
    for (let pass = 0; pass < 5; pass++) expect(await lease.validate()).toBe(true);
    const afterUses = decide.mock.calls.length;
    expect(afterUses).toBeGreaterThan(0);
    // Only the first pass rechecked; the other four found the revision unchanged.
    for (let pass = 0; pass < 5; pass++) expect(await lease.validate()).toBe(true);
    expect(decide.mock.calls.length).toBe(afterUses);
    expect(await lease.validate("effect")).toBe(true);
    expect(decide.mock.calls.length).toBeGreaterThan(afterUses);
  });

  it("rechecks on the next pass once a revocation commits, and drops a reply whose ancestor it revoked", async () => {
    const { lease, graph } = await setup(true);
    expect(await lease.validate()).toBe(true);
    // The revoked message is outside the window: only the graph reaches it.
    await graph.revocations.revoke({ guildId: "guild", channelId: "channel", messageIds: ["old"], revokedAt: 60_000 });
    expect(await lease.validate()).toBe(false);
  });

  it("rechecks on every pass when the port has no revocation revision", async () => {
    const { lease, decide } = await setup(false);
    expect(await lease.validate()).toBe(true);
    const once = decide.mock.calls.length;
    expect(await lease.validate()).toBe(true);
    expect(decide.mock.calls.length).toBe(once * 2);
  });
});
