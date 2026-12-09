import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { hashContent } from "../../src/application/assets/content-hash.js";
import type { ContextProvenance } from "../../src/application/chat/context-provenance.js";
import { ProvenanceAdmissionGate } from "../../src/application/provenance/provenance-admission.js";
import { ProvenanceShadowWriter } from "../../src/application/provenance/provenance-shadow.js";
import { createSqliteDatabaseConnection } from "../../src/infrastructure/database/sqlite-database.js";
import { SqliteProvenanceGraphStore } from "../../src/infrastructure/persistence/sqlite-provenance-graph-store.js";

const close: (() => void)[] = [];
afterEach(() => { vi.useRealTimers(); for (const cleanup of close.splice(0)) cleanup(); });

const scope = { guildId: "guild", channelId: "channel", audienceUserId: null };
const proof = (output: string): ContextProvenance => ({ version: 1, purpose: "reply", coverage: "complete", audience: { guildId: "guild", channelId: "channel", userId: null },
  outputHash: hashContent(output), dependencies: [{ guildId: "guild", channelId: "channel", messageId: "question", authorId: "alice", timestampMs: 1_000,
    representationHash: hashContent("question") }], unresolved: [] });
const inputs = [{ messageId: "question", origin: "human" as const, direct: true, carriers: [] }];

function setup(): { gate: ProvenanceAdmissionGate; writer: ProvenanceShadowWriter } {
  const connection = createSqliteDatabaseConnection(mkdtempSync(join(tmpdir(), "pinned-expiry-"))); close.push(() => connection.close());
  const graph = new SqliteProvenanceGraphStore(connection.database);
  return { gate: new ProvenanceAdmissionGate(graph), writer: new ProvenanceShadowWriter(graph) };
}
const part = (createdAt: number): Parameters<ProvenanceShadowWriter["recordReplyPart"]>[0] => ({ guildId: "guild", channelId: "channel", messageId: "reply",
  origin: "chat", sourceMessageId: "question", createdAt, contextProvenance: proof("reply") });

// A turn pins the revision it admitted, so a correction written meanwhile does not undo a use already
// made. Expiry is not a correction: a session revision that has expired is refused even when pinned.
describe("pinned graph admissions", () => {
  it("refuses a pinned session revision once it has expired", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 10_000 });
    const { gate, writer } = setup();
    await writer.recordReplyPart(part(10_000), inputs, 20_000);
    const [admitted] = await gate.decideDetailed("session", scope, [{ graphKind: "reply_part", artifactId: "reply" }]);
    expect(admitted).toMatchObject({ admitted: true });
    const pinned = { graphKind: "reply_part" as const, artifactId: "reply", revisionId: admitted!.revisionId! };
    expect((await gate.decideDetailed("session", scope, [pinned]))[0]!.admitted).toBe(true);
    vi.setSystemTime(20_000);
    expect((await gate.decideDetailed("session", scope, [pinned]))[0]!.admitted).toBe(false);
  });

  it("keeps a pinned claim revision once a corrected version is written", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 10_000 });
    const { gate, writer } = setup();
    expect(await writer.recordArtifact({ kind: "claim", artifactId: "claim", proof: proof("likes tea"), inputs, at: 10_000 })).toBe("published");
    const [admitted] = await gate.decideDetailed("claim", scope, [{ graphKind: "claim", artifactId: "claim", outputHash: hashContent("likes tea") }]);
    expect(admitted).toMatchObject({ admitted: true });
    const pinned = { graphKind: "claim" as const, artifactId: "claim", outputHash: hashContent("likes tea"), revisionId: admitted!.revisionId! };
    expect(await writer.recordArtifact({ kind: "claim", artifactId: "claim", proof: proof("likes coffee"), inputs, at: 11_000 })).toBe("published");
    // A fresh read of the old output is stale; the turn that pinned it keeps it.
    expect((await gate.decideDetailed("claim", scope, [{ graphKind: "claim", artifactId: "claim", outputHash: hashContent("likes tea") }]))[0]!.admitted).toBe(false);
    expect((await gate.decideDetailed("claim", scope, [pinned]))[0]).toMatchObject({ admitted: true, revisionId: pinned.revisionId });
  });
});
