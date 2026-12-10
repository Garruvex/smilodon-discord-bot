import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { MemoryRelevanceTraceInput } from "../../src/application/memory/memory-relevance-trace.js";
import { FileMemoryRelevanceTraceCollector } from "../../src/infrastructure/persistence/file-memory-relevance-trace-collector.js";

const day = 24 * 60 * 60 * 1000;

function input(message: string): MemoryRelevanceTraceInput {
  return {
    guildId: "guild", channelId: "general", message, recentHistory: [], subjectIds: ["alice"], now: 1,
    candidates: [
      { id: "a", subjectId: "alice", topic: "t", slot: "s1", statement: "likes apples", updatedAt: 1 },
      { id: "b", subjectId: "alice", topic: "t", slot: "s2", statement: "works as an engineer", updatedAt: 1 },
    ],
    selectedIds: ["a"], maxSerializedChars: 8000, requireTopicalMatch: false,
    sources: [{ channelId: "general", messageId: message }],
  };
}

const lines = (directory: string): string[] =>
  readFileSync(join(directory, "memory-relevance", "traces.jsonl"), "utf8").split("\n").filter(Boolean);

describe("relevance trace retention", () => {
  it("drops samples past the age limit, with their decisions", async () => {
    const directory = mkdtempSync(join(tmpdir(), "trace-retention-"));
    let now = 0;
    const collector = new FileMemoryRelevanceTraceCollector(directory, 1, false, { maxAgeDays: 30, maxBytes: 10_000_000 }, () => now);
    await collector.record(input("old"));
    const old = await collector.latestPending("guild");
    await collector.skip("guild", old!.id);
    now = 31 * day;
    await collector.record(input("new"));
    expect(lines(directory).map((line) => (JSON.parse(line) as { message?: string }).message).filter(Boolean)).toEqual(["new"]);
    expect(lines(directory).some((line) => line.includes(old!.id))).toBe(false);
  });

  it("keeps the file under its size limit by dropping the oldest samples", async () => {
    const directory = mkdtempSync(join(tmpdir(), "trace-retention-"));
    const collector = new FileMemoryRelevanceTraceCollector(directory, 1, false, { maxAgeDays: 30, maxBytes: 4_000 }, () => 0);
    for (let index = 0; index < 20; index += 1) await collector.record(input(`message ${index}`));
    expect(statSync(join(directory, "memory-relevance", "traces.jsonl")).size).toBeLessThanOrEqual(4_000);
    const messages = lines(directory).map((line) => (JSON.parse(line) as { message: string }).message);
    expect(messages.at(-1)).toBe("message 19");
    expect(messages).not.toContain("message 0");
  });

  it("prunes a file left from an earlier run on demand", async () => {
    const directory = mkdtempSync(join(tmpdir(), "trace-retention-"));
    let now = 0;
    const writer = new FileMemoryRelevanceTraceCollector(directory, 1, false, undefined, () => now);
    await writer.record(input("left behind"));
    now = 40 * day;
    const disabled = new FileMemoryRelevanceTraceCollector(directory, 0, false, { maxAgeDays: 30, maxBytes: 10_000_000 }, () => now);
    expect(await disabled.prune()).toBe(1);
    expect(lines(directory)).toEqual([]);
  });
});
