import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DefaultMemoryEngine } from "../../src/application/memory/memory-engine.js";
import { createSqliteDatabaseConnection } from "../../src/infrastructure/database/sqlite-database.js";
import { SqliteMemoryRepository } from "../../src/infrastructure/persistence/sqlite-memory-repository.js";
import { unguardedMemoryEngine } from "../helpers/unguarded-memory-engine.js";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

function repository(): SqliteMemoryRepository {
  const connection = createSqliteDatabaseConnection(mkdtempSync(join(tmpdir(), "fail-closed-")));
  cleanup.push(() => connection.close());
  return new SqliteMemoryRepository(connection.database);
}

async function seed(repo: SqliteMemoryRepository): Promise<void> {
  await repo.createRelations([{ fromSubjectType: "member", fromSubjectId: "alice", predicate: "owes", kind: "consequence", toSubjectType: "member",
    toSubjectId: "bob", guildId: "guild", channelId: "channel", isolationChannelId: null, supportingMemoryId: null, now: 1000 }]);
}

const recallInput = { guildId: "guild", channelId: "channel", userId: "alice", channelMode: "shared" as const, message: "dog Rex owes",
  recentHistory: [], subjectIds: ["alice"], now: 2000 };

describe("memory reads without a guarded context", () => {
  it("returns no relations unless the query is explicitly unguarded", async () => {
    const repo = repository(); await seed(repo);
    expect(await repo.findRelatedSubjects({ guildId: "guild", channelId: "channel", subjectIds: ["alice"], maxHops: 2 })).toEqual([]);
    expect((await repo.findRelatedSubjects({ unguarded: true, guildId: "guild", channelId: "channel", subjectIds: ["alice"], maxHops: 2 }))
      .map((subject) => subject.subjectId)).toEqual(["bob"]);
  });

  it("recalls nothing from a default engine, and only an explicitly unguarded engine reads the repository", async () => {
    const repo = repository(); await seed(repo);
    const reads: string[] = [];
    const watched = new Proxy(repo, { get: (target, key, receiver): unknown => {
      const value: unknown = Reflect.get(target, key, receiver);
      return typeof value === "function" ? (...args: unknown[]): unknown => { reads.push(String(key)); return (value as (...a: unknown[]) => unknown).apply(target, args); } : value;
    } });
    const guarded = new DefaultMemoryEngine(watched);
    expect(await guarded.recall(recallInput)).toEqual({ memories: [], causalChains: [] });
    expect(await guarded.recallAliases(recallInput)).toEqual({});
    expect(reads).toEqual([]);
    await unguardedMemoryEngine(watched).recall(recallInput);
    expect(reads).toContain("findRecallCandidates");
  });
});
