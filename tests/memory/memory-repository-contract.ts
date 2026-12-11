// Shared behavioral contract for MemoryRepository — run against both
// backends (see sqlite-memory-repository.contract.test.ts, always; and
// postgres-memory-repository.contract.test.ts, only when a live database is
// configured). Performance parity is explicitly not asserted here (see the
// Plan 1 backend policy) — only that both backends enforce the same
// authorization, isolation, and lifecycle semantics.
import { hashContent } from "../../src/application/assets/content-hash.js";
import { memoryRelationPayload } from "../../src/application/memory/memory-relation-provenance.js";
import { memoryClaimPayload } from "../../src/application/memory/memory-claim-provenance.js";
import { describe, expect, it } from "vitest";

import type { ContextProvenance } from "../../src/application/chat/context-provenance.js";
import type { MemoryRepository, RelationCreateInput, RepositoryIngestInput } from "../../src/application/memory/memory.js";
import { canRecall } from "../../src/application/memory/memory.js";
import { CharacterCallbacks } from "../../src/application/chat/character-callbacks.js";

function ingestInput(overrides: Partial<RepositoryIngestInput> = {}): RepositoryIngestInput {
  return {
    guildId: "guild", kind: "preference", audience: "private", ownerUserId: "alice", channelId: null,
    isolationChannelId: null, subjectType: "member", subjectId: "alice", topic: "preference", slot: "food.fruit",
    statement: "likes apples", status: "active", source: "live", importance: 1,
    embedding: null, embeddingModel: null, expiresAt: null, now: 1_000,
    sourceMessageId: null, sourceChannelId: null, assertedByUserId: "alice",
    ...overrides,
  };
}

function relationInput(overrides: Partial<RelationCreateInput> = {}): RelationCreateInput {
  return {
    guildId: "guild", fromSubjectType: "member", fromSubjectId: "alice",
    predicate: "allied_with", kind: "association",
    toSubjectType: "member", toSubjectId: "bob",
    isolationChannelId: null, supportingMemoryId: null, now: 1_000,
    ...overrides,
  };
}

export function memoryRepositoryContract(
  label: string,
  createRepository: () => Promise<MemoryRepository>,
): void {
  describe(`MemoryRepository contract (${label})`, () => {
    it("batches source forget cutoffs with the same subject, slot, scope and timestamp semantics as individual checks", async () => {
      const repository = await createRepository();
      const base = { guildId: "batch-forget", subjectId: "alice", topic: "*", slot: "source:a", channelId: "channel", sourceTimestampMs: 1000 };
      await repository.recordForgetCutoff({ guildId: base.guildId, subjectId: "alice", topic: "*", slot: "source:a", scopeKey: "channel", cutoff: 1000 });
      await repository.recordForgetCutoff({ guildId: base.guildId, subjectId: "bob", topic: "*", slot: "*", scopeKey: "private-channel", cutoff: 9000 });
      await repository.recordForgetCutoff({ guildId: base.guildId, subjectId: "carol", topic: "*", slot: "*", scopeKey: "*", cutoff: 2000 });
      const inputs = [base, { ...base, sourceTimestampMs: 1001 }, { ...base, slot: "source:b" },
        { ...base, subjectId: "bob" }, { ...base, subjectId: "carol" }, { ...base, subjectId: "unknown" }];
      expect(await repository.sourcesForgotten!(inputs)).toEqual([true, false, false, false, true, false]);
      expect(await repository.sourcesForgotten!(inputs)).toEqual(await Promise.all(inputs.map((input) => repository.isSourceForgotten(input))));
      expect(await repository.sourcesForgotten!([])).toEqual([]);
      await expect(Promise.resolve().then(() => repository.sourcesForgotten!([base, { ...base, channelId: "private" }]))).rejects.toThrow("one channel");
    });
    // A forget cutoff only moves forward: a write that arrives late with an older cutoff must not
    // make already-forgotten sources eligible again.
    it("keeps the later forget cutoff when writes for the same key arrive out of order", async () => {
      const repository = await createRepository();
      const key = { guildId: "monotonic-forget", subjectId: "alice", topic: "*", slot: "*", scopeKey: "*" };
      const source = { guildId: key.guildId, subjectId: "alice", topic: "food", slot: "source:a", channelId: "channel", sourceTimestampMs: 1000 };
      await repository.recordForgetCutoff({ ...key, cutoff: 5000 });
      await repository.recordForgetCutoff({ ...key, cutoff: 500 });
      expect(await repository.isSourceForgotten(source)).toBe(true);
      expect(await repository.isSourceForgotten({ ...source, sourceTimestampMs: 5000 })).toBe(true);
      expect(await repository.isSourceForgotten({ ...source, sourceTimestampMs: 5001 })).toBe(false);
      // A duplicate timestamp is a no-op and a later one still advances the cutoff.
      await repository.recordForgetCutoff({ ...key, cutoff: 5000 });
      await repository.recordForgetCutoff({ ...key, cutoff: 7000 });
      expect(await repository.isSourceForgotten({ ...source, sourceTimestampMs: 7000 })).toBe(true);
      // Concurrent writers converge on the greatest cutoff.
      const racing = { ...key, subjectId: "bob" };
      await Promise.all([9000, 300, 8000, 100].map((cutoff) => repository.recordForgetCutoff({ ...racing, cutoff })));
      expect(await repository.isSourceForgotten({ ...source, subjectId: "bob", sourceTimestampMs: 9000 })).toBe(true);
      expect(await repository.isSourceForgotten({ ...source, subjectId: "bob", sourceTimestampMs: 9001 })).toBe(false);
      // Wildcard and narrower rows are independent keys: a low channel-scoped cutoff leaves the wildcard row alone.
      const scoped = { ...key, subjectId: "carol", slot: "source:a", scopeKey: "channel" };
      await repository.recordForgetCutoff({ ...key, subjectId: "carol", cutoff: 4000 });
      await repository.recordForgetCutoff({ ...scoped, cutoff: 6000 });
      await repository.recordForgetCutoff({ ...scoped, cutoff: 200 });
      expect(await repository.sourcesForgotten!([
        { ...source, subjectId: "carol", sourceTimestampMs: 4000 },
        { ...source, subjectId: "carol", sourceTimestampMs: 6000 },
        { ...source, subjectId: "carol", slot: "source:b", sourceTimestampMs: 4001 },
      ])).toEqual([true, true, false]);
    });
    it("conditionally updates metadata and preserves persistent callback quotas across instances", async () => {
      const repository = await createRepository();
      const fact = await repository.ingest(ingestInput());
      const operation = { guildId: "guild", memoryId: fact.id, updatedAt: fact.updatedAt, expected: fact.structuredValue, value: { check: true } };
      expect(await repository.compareAndSetStructuredValue!(operation)).toBe(true);
      expect(await repository.compareAndSetStructuredValue!(operation)).toBe(false);
      const callbacks = new CharacterCallbacks(repository);
      const fresh = (await repository.findById("guild", fact.id))!;
      const pending = (await callbacks.plan(fresh, 1500, "general"))!;
      const second = (await callbacks.plan(await repository.ingest(ingestInput({ slot: "second" })), 1500, "general"))!;
      const claims = await Promise.all([callbacks.claim(pending, 2000), new CharacterCallbacks(repository).claim(second, 2000)]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      const claimed = claims.find((claim) => claim !== null)!;
      expect(await callbacks.send(claimed, 2000, () => Promise.resolve(true), () => Promise.resolve("sent-message"))).toBe(true);
      expect(await new CharacterCallbacks(repository).claim(claimed.id === pending.id ? second : pending, 3000)).toBeNull();
    });
    it("migrates only bounded legacy relationship expiries before cleanup and preserves inactive cleanup", async () => {
      const repository = await createRepository(); const day = 86_400_000;
      const source = await repository.ingest(ingestInput({ sourceMessageId: "human", expiresAt: 1000 + 91 * day }));
      const evidence = await repository.findSources(source.id);
      const legacy = ingestInput({ moduleId: "relationships", kind: "impression", source: "consolidation", topic: "character.relationships", slot: "relationship.abcdef123456",
        assertedByUserId: null, expiresAt: 1000 + 90 * day, structuredValue: { dependencies: [{ id: source.id, subjectId: source.subjectId, updatedAt: source.updatedAt, sourceIds: evidence.map((item) => item.id) }] } });
      const retained = await repository.ingest(legacy);
      const independent = await repository.ingest({ ...legacy, slot: "relationship.abcdef123457", expiresAt: 1234 });
      const modern = await repository.ingest({ ...legacy, slot: "relationship.abcdef123458", structuredValue: { ...legacy.structuredValue as object, relationshipVersion: 2 } });
      const inactive = await repository.ingest({ ...legacy, slot: "relationship.abcdef123459" });
      await repository.ingest({ ...legacy, slot: "relationship.abcdef123459", statement: "replacement", expiresAt: null, now: 2000 });
      expect(await repository.migrateRelationshipExpiries!("guild")).toBe(1);
      expect(await repository.migrateRelationshipExpiries!("guild")).toBe(0);
      expect((await repository.findById("guild", retained.id))!.expiresAt).toBeNull();
      expect((await repository.findById("guild", source.id))!.expiresAt).toBe(source.expiresAt);
      expect((await repository.findById("guild", independent.id))!.expiresAt).toBe(1234);
      expect((await repository.findById("guild", modern.id))!.expiresAt).toBe(legacy.expiresAt);
      await repository.deleteExpiredModuleData!("guild", 1000 + 92 * day, 90);
      expect(await repository.findById("guild", retained.id)).not.toBeNull();
      expect(await repository.findById("guild", inactive.id)).toBeNull();
      expect(await repository.findById("guild", independent.id)).toBeNull();
      expect(await repository.findById("guild", modern.id)).toBeNull();
    });
    it("expires or clears module data without deleting ordinary facts", async () => {
      const repository = await createRepository();
      const ordinary = await repository.ingest(ingestInput());
      const expired = await repository.ingest(ingestInput({ moduleId: "mood", expiresAt: 1500 }));
      const retained = await repository.ingest(ingestInput({ moduleId: "canon" }));
      await repository.deleteExpiredModuleData!("guild", 2000, 90);
      expect(await repository.findById("guild", expired.id)).toBeNull();
      expect(await repository.findById("guild", ordinary.id)).not.toBeNull();
      expect(await repository.findById("guild", retained.id)).not.toBeNull();
      expect(await repository.clearModuleData!("guild", "canon")).toBe(1);
      expect(await repository.findById("guild", retained.id)).toBeNull();
      expect(await repository.findById("guild", ordinary.id)).not.toBeNull();
    });
    it("keeps module ownership separate from ordinary and other module identities", async () => {
      const repository = await createRepository();
      const ordinary = await repository.ingest(ingestInput());
      const relationship = await repository.ingest(ingestInput({ moduleId: "relationships", statement: "enjoys fruit jokes" }));
      const canon = await repository.ingest(ingestInput({ moduleId: "canon", statement: "likes pears" }));
      expect(new Set([ordinary.id, relationship.id, canon.id]).size).toBe(3);
      expect(await repository.findById("guild", relationship.id)).toMatchObject({ moduleId: "relationships", status: "active" });
      const revised = await repository.ingest(ingestInput({ moduleId: "relationships", statement: "enjoys apple jokes", now: 2_000 }));
      expect(await repository.findById("guild", relationship.id)).toMatchObject({ status: "superseded", supersededById: revised.id });
      expect(await repository.findById("guild", ordinary.id)).toMatchObject({ status: "active", moduleId: null });
      expect(await repository.findById("guild", canon.id)).toMatchObject({ status: "active" });
    });

    it("excludes module records, aliases, and source quotes from generic recall", async () => {
      const repository = await createRepository();
      const ordinary = await repository.ingest(ingestInput({ sourceMessageId: "human-message" }));
      const module = await repository.ingest(ingestInput({
        moduleId: "relationships", slot: "relationship.tone", sourceMessageId: "reflection",
        structuredValue: { observedSubjectNames: [{ value: "SecretAlias", observedAt: 1_000 }] },
      }));
      const query = { guildId: "guild", channelId: "general", userId: "alice", now: 2_000 };
      expect((await repository.findRecallCandidates(query)).memories.map((memory) => memory.id)).toEqual([ordinary.id]);
      expect(await repository.findObservedAliases({ ...query, message: "SecretAlias" })).toEqual([]);
      expect((await repository.findPromptSources!([ordinary.id, module.id])).map((source) => source.memoryId)).toEqual([ordinary.id]);
      // Management still includes module records and their provenance.
      expect((await repository.listBySubject("guild", "alice")).map((memory) => memory.id)).toContain(module.id);
      expect((await repository.findSources(module.id))[0]).toMatchObject({ sourceMessageId: "reflection" });
      expect(await repository.forget({ guildId: "guild", memoryId: module.id })).toBe(1);
      expect(await repository.findById("guild", module.id)).toBeNull();
    });

    it("does not use module records for ordinary conflict or candidate corroboration", async () => {
      const repository = await createRepository();
      await repository.ingest(ingestInput({ moduleId: "relationships" }));
      const ordinary = await repository.ingest(ingestInput());
      const query = {
        guildId: "guild", subjectType: "member" as const, subjectId: "alice",
        audience: "private" as const, ownerUserId: "alice", channelId: null, isolationChannelId: null,
      };
      expect((await repository.findActiveBySubject(query)).map((memory) => memory.id)).toEqual([ordinary.id]);
      const moduleCandidate = await repository.ingest(ingestInput({ moduleId: "canon", status: "candidate", slot: "food.pear" }));
      const identity = { ...query, topic: "preference", slot: "food.pear", excludeMemoryId: ordinary.id, now: 2_000 };
      expect(await repository.findCandidatesByIdentity(identity)).toEqual([]);
      expect((await repository.findCandidatesByIdentity({ ...identity, moduleId: "canon" }))
        .map((candidate) => candidate.memory.id)).toEqual([moduleCandidate.id]);
    });

    it("does not traverse or emit relations supported by module-owned memory", async () => {
      const repository = await createRepository();
      const module = await repository.ingest(ingestInput({ moduleId: "relationships" }));
      expect(await repository.createRelations([
        relationInput({ supportingMemoryId: module.id, kind: "consequence" }),
        relationInput({ fromSubjectId: "bob", toSubjectId: "carol" }),
        relationInput({ toSubjectId: "dave" }),
      ])).toBe(2);
      const related = await repository.findRelatedSubjects({ unguarded: true, guildId: "guild", channelId: "general", subjectIds: ["alice"], maxHops: 2 });
      expect(related.map((subject) => subject.subjectId)).toEqual(["dave"]);
      await repository.forget({ guildId: "guild", memoryId: module.id });
      expect((await repository.findRelatedSubjects({ unguarded: true, guildId: "guild", channelId: "general", subjectIds: ["alice"], maxHops: 2 }))
        .map((subject) => subject.subjectId)).toEqual(["dave"]);
    });

    it("rejects empty or malformed module ownership rather than sharing the ordinary identity", async () => {
      const repository = await createRepository();
      for (const moduleId of ["", " canon", "CANON", "canon/other"]) {
        await expect(async () => repository.ingest(ingestInput({ moduleId }))).rejects.toThrow("Invalid memory module ID");
      }
    });

    it("ingest + findById round-trips a memory", async () => {
      const repository = await createRepository();
      const memory = await repository.ingest(ingestInput());
      const found = await repository.findById("guild", memory.id);
      expect(found).toMatchObject({ statement: "likes apples", audience: "private", ownerUserId: "alice" });
    });

    it("findById returns null for a different guild (guild separation)", async () => {
      const repository = await createRepository();
      const memory = await repository.ingest(ingestInput());
      expect(await repository.findById("other-guild", memory.id)).toBeNull();
    });

    it("findActiveBySubject accepts a lookup without an existing memory id to exclude", async () => {
      const repository = await createRepository();
      const memory = await repository.ingest(ingestInput());
      const query = {
        guildId: "guild", subjectType: "member" as const, subjectId: "alice",
        audience: "private" as const, ownerUserId: "alice", channelId: null, isolationChannelId: null,
      };
      expect(await repository.findActiveBySubject(query)).toEqual([expect.objectContaining({ id: memory.id })]);
      expect(await repository.findActiveBySubject({ ...query, excludeMemoryId: memory.id })).toEqual([]);
    });

    it("re-ingesting the same active identity with an unchanged statement reinforces in place", async () => {
      const repository = await createRepository();
      const first = await repository.ingest(ingestInput({ statement: "likes apples", now: 1_000 }));
      const second = await repository.ingest(ingestInput({ statement: "likes apples", now: 2_000, importance: 3 }));
      expect(second.id).toBe(first.id);
      expect(second.importance).toBe(3);
      const candidates = await repository.findRecallCandidates({
        guildId: "guild", channelId: "general", userId: "alice", now: 3_000,
      });
      expect(candidates.memories).toHaveLength(1);
    });

    it("re-ingesting the same active identity with a changed statement supersedes rather than mutates the old row", async () => {
      const repository = await createRepository();
      const first = await repository.ingest(ingestInput({ statement: "likes apples", now: 1_000 }));
      const second = await repository.ingest(ingestInput({ statement: "likes green apples", now: 2_000 }));
      // A new row, not the same one mutated — the old value stays intact
      // under its own id with its own history, per the bi-temporal model
      // (see memory.ts's Memory.validFrom/validUntil).
      expect(second.id).not.toBe(first.id);
      expect(second.statement).toBe("likes green apples");
      expect(second.status).toBe("active");
      expect(second.validFrom).toBe(2_000);
      expect(second.validUntil).toBeNull();

      const oldRow = await repository.findById("guild", first.id);
      expect(oldRow).not.toBeNull();
      expect(oldRow!.statement).toBe("likes apples");
      expect(oldRow!.status).toBe("superseded");
      expect(oldRow!.supersededById).toBe(second.id);
      expect(oldRow!.validUntil).toBe(2_000);

      // Only the current row is recall-eligible.
      const candidates = await repository.findRecallCandidates({
        guildId: "guild", channelId: "general", userId: "alice", now: 3_000,
      });
      expect(candidates.memories).toHaveLength(1);
      expect(candidates.memories[0]!.id).toBe(second.id);
    });

    it("candidate status: different asserters produce separate rows under the same identity (no lost contradiction)", async () => {
      const repository = await createRepository();
      await repository.ingest(ingestInput({
        audience: "guild", ownerUserId: null, subjectType: "member", subjectId: "carol",
        status: "candidate", assertedByUserId: "alice", statement: "carol likes tea",
      }));
      await repository.ingest(ingestInput({
        audience: "guild", ownerUserId: null, subjectType: "member", subjectId: "carol",
        status: "candidate", assertedByUserId: "bob", statement: "carol likes coffee",
      }));
      const carolMemories = (await repository.listByUser("guild", "alice")); // not owner-based for guild audience
      // Guild-audience candidates aren't owned by anyone, so verify via a
      // direct recall-eligible check instead — they're "candidate", not
      // "active", so recall won't surface them; assert via listByUser being
      // empty (guild-audience never appears there) and instead check no
      // exception/merge happened by re-querying identity through ingest's
      // own dedup path: asserting alice again should hit her existing row.
      expect(carolMemories).toHaveLength(0);
      const aliceAgain = await repository.ingest(ingestInput({
        audience: "guild", ownerUserId: null, subjectType: "member", subjectId: "carol",
        status: "candidate", assertedByUserId: "alice", statement: "carol definitely likes tea",
      }));
      expect(aliceAgain.statement).toBe("carol definitely likes tea");
    });

    it("findRecallCandidates enforces guild separation", async () => {
      const repository = await createRepository();
      await repository.ingest(ingestInput({ audience: "guild", ownerUserId: null, guildId: "guild-a" }));
      const candidates = await repository.findRecallCandidates({
        guildId: "guild-b", channelId: "general", userId: "alice", now: 2_000,
      });
      expect(candidates.memories).toHaveLength(0);
    });

    it("findRecallCandidates enforces private ownership", async () => {
      const repository = await createRepository();
      await repository.ingest(ingestInput({ audience: "private", ownerUserId: "alice" }));
      const asOwner = await repository.findRecallCandidates({
        guildId: "guild", channelId: "general", userId: "alice", now: 2_000,
      });
      const asOther = await repository.findRecallCandidates({
        guildId: "guild", channelId: "general", userId: "bob", now: 2_000,
      });
      expect(asOwner.memories).toHaveLength(1);
      expect(asOther.memories).toHaveLength(0);
    });

    it("findRecallCandidates enforces channel scoping for audience=channel", async () => {
      const repository = await createRepository();
      await repository.ingest(ingestInput({
        audience: "channel", ownerUserId: null, channelId: "dnd", subjectType: "guild", subjectId: "guild",
      }));
      const inChannel = await repository.findRecallCandidates({
        guildId: "guild", channelId: "dnd", userId: "alice", now: 2_000,
      });
      const outsideChannel = await repository.findRecallCandidates({
        guildId: "guild", channelId: "general", userId: "alice", now: 2_000,
      });
      expect(inChannel.memories).toHaveLength(1);
      expect(outsideChannel.memories).toHaveLength(0);
    });

    it("findRecallCandidates enforces the isolation boundary regardless of audience", async () => {
      const repository = await createRepository();
      await repository.ingest(ingestInput({
        audience: "guild", ownerUserId: null, isolationChannelId: "dnd",
        subjectType: "guild", subjectId: "guild",
      }));
      const inDnd = await repository.findRecallCandidates({
        guildId: "guild", channelId: "dnd", userId: "alice", now: 2_000,
      });
      const inGeneral = await repository.findRecallCandidates({
        guildId: "guild", channelId: "general", userId: "alice", now: 2_000,
      });
      expect(inDnd.memories).toHaveLength(1);
      expect(inGeneral.memories).toHaveLength(0);
    });

    it("findRecallCandidates excludes expired memories", async () => {
      const repository = await createRepository();
      await repository.ingest(ingestInput({ expiresAt: 1_500 }));
      const beforeExpiry = await repository.findRecallCandidates({
        guildId: "guild", channelId: "general", userId: "alice", now: 1_200,
      });
      const afterExpiry = await repository.findRecallCandidates({
        guildId: "guild", channelId: "general", userId: "alice", now: 1_800,
      });
      expect(beforeExpiry.memories).toHaveLength(1);
      expect(afterExpiry.memories).toHaveLength(0);
    });

    it("findRecallCandidates excludes non-active status", async () => {
      const repository = await createRepository();
      await repository.ingest(ingestInput({ status: "candidate" }));
      const candidates = await repository.findRecallCandidates({
        guildId: "guild", channelId: "general", userId: "alice", now: 2_000,
      });
      expect(candidates.memories).toHaveLength(0);
    });

    it("listByUser returns only that user's owned memories, active and candidate", async () => {
      const repository = await createRepository();
      await repository.ingest(ingestInput({ ownerUserId: "alice", status: "active", slot: "food.fruit" }));
      await repository.ingest(ingestInput({ ownerUserId: "alice", status: "candidate", slot: "food.veg" }));
      await repository.ingest(ingestInput({ ownerUserId: "bob", status: "active", slot: "food.fruit" }));
      const aliceMemories = await repository.listByUser("guild", "alice");
      expect(aliceMemories).toHaveLength(2);
      expect(aliceMemories.every((memory) => memory.ownerUserId === "alice")).toBe(true);
    });

    it("forget by memoryId removes exactly that memory, scoped to the guild", async () => {
      const repository = await createRepository();
      const memory = await repository.ingest(ingestInput());
      const removedWrongGuild = await repository.forget({ guildId: "other-guild", memoryId: memory.id });
      expect(removedWrongGuild).toBe(0);
      const removed = await repository.forget({ guildId: "guild", memoryId: memory.id });
      expect(removed).toBe(1);
      expect(await repository.findById("guild", memory.id)).toBeNull();
    });

    it("forget by ownerUserId removes every memory that user owns", async () => {
      const repository = await createRepository();
      await repository.ingest(ingestInput({ ownerUserId: "alice", slot: "food.fruit" }));
      await repository.ingest(ingestInput({ ownerUserId: "alice", slot: "food.veg" }));
      await repository.ingest(ingestInput({ ownerUserId: "bob", slot: "food.fruit" }));
      const removed = await repository.forget({ guildId: "guild", ownerUserId: "alice" });
      expect(removed).toBe(2);
      expect(await repository.listByUser("guild", "alice")).toHaveLength(0);
      expect(await repository.listByUser("guild", "bob")).toHaveLength(1);
    });

    it("idempotent natural identity: repeated ingest of an identical proposal never grows the active row count", async () => {
      const repository = await createRepository();
      for (let i = 0; i < 3; i++) {
        await repository.ingest(ingestInput({ now: 1_000 + i }));
      }
      const candidates = await repository.findRecallCandidates({
        guildId: "guild", channelId: "general", userId: "alice", now: 5_000,
      });
      expect(candidates.memories).toHaveLength(1);
    });

    it("findRecallCandidates orders subject-matches first, then most-recently-updated — so a bounded cap never silently drops the most relevant rows", async () => {
      const repository = await createRepository();
      // Deliberately ingested oldest-first so an ordering bug (falling back
      // to insertion order) would put them in this same order — the
      // assertion below only passes if the query actually orders by
      // subject-match then recency, not merely returns whatever it stored.
      const oldestUnrelated = await repository.ingest(ingestInput({
        audience: "guild", ownerUserId: null, subjectType: "member", subjectId: "carol",
        slot: "topic.a", statement: "oldest, unrelated subject", now: 1_000,
      }));
      const recentUnrelated = await repository.ingest(ingestInput({
        audience: "guild", ownerUserId: null, subjectType: "member", subjectId: "carol",
        slot: "topic.b", statement: "newest, unrelated subject", now: 3_000,
      }));
      const oldMatch = await repository.ingest(ingestInput({
        audience: "guild", ownerUserId: null, subjectType: "member", subjectId: "alice",
        slot: "topic.c", statement: "older, matching subject", now: 2_000,
      }));
      const candidates = await repository.findRecallCandidates({
        guildId: "guild", channelId: "general", userId: "alice", now: 5_000, subjectIds: ["alice"],
      });
      // subjectIds narrows the SQL filter itself (see the query's own
      // comment), so only the matching-subject row comes back here — this
      // is a different mechanism from prioritySubjectIds below, and
      // asserted separately.
      expect(candidates.memories.map((m) => m.id)).toEqual([oldMatch.id]);
      const unprioritized = await repository.findRecallCandidates({
        guildId: "guild", channelId: "general", userId: "alice", now: 5_000,
      });
      // With no priority hint at all, ordering falls back to recency alone.
      expect(unprioritized.memories.map((m) => m.id)).toEqual([recentUnrelated.id, oldMatch.id, oldestUnrelated.id]);
      const prioritized = await repository.findRecallCandidates({
        guildId: "guild", channelId: "general", userId: "alice", now: 5_000, prioritySubjectIds: ["alice"],
      });
      // prioritySubjectIds is ordering-only, not a filter (unlike
      // subjectIds above): every eligible memory still comes back, but the
      // matching subject's row sorts first regardless of recency, and the
      // two unrelated rows keep falling back to recency ordering.
      expect(prioritized.memories.map((m) => m.id)).toEqual([oldMatch.id, recentUnrelated.id, oldestUnrelated.id]);
    });

    it("repository results agree with the canRecall predicate", async () => {
      const repository = await createRepository();
      const memory = await repository.ingest(ingestInput({
        audience: "channel", ownerUserId: null, channelId: "dnd", isolationChannelId: "dnd",
        subjectType: "guild", subjectId: "guild",
      }));
      const context = { guildId: "guild", channelId: "dnd", userId: "alice" };
      const predicate = canRecall(memory, context, 2_000);
      const candidates = await repository.findRecallCandidates({ ...context, now: 2_000 });
      expect(candidates.memories.some((m) => m.id === memory.id)).toBe(predicate);
    });

    it("pages memories and relations that carry a v1 proof, by ID, for the graph backfill", async () => {
      const repository = await createRepository();
      const proof = (output: string, purpose: "memory_claim" | "relation"): ContextProvenance => ({ version: 1 as const, coverage: "complete" as const, purpose,
        audience: { guildId: "guild", channelId: "general", userId: null }, outputHash: hashContent(output), unresolved: [],
        dependencies: [{ guildId: "guild", channelId: "general", messageId: "m1", authorId: "alice", timestampMs: 1_000, representationHash: hashContent("m1") }] });
      const claim = (slot: string): RepositoryIngestInput => ingestInput({ slot, statement: `likes ${slot}` });
      const proven = await Promise.all(["a", "b", "c"].map((slot) => repository.ingest({ ...claim(slot), contextProvenance: proof(memoryClaimPayload(claim(slot)), "memory_claim") })));
      await repository.ingest(ingestInput({ slot: "unproven", statement: "likes d" }));
      const ids = proven.map((memory) => memory.id).sort();
      const first = await repository.pageProofMemories!(null, 2);
      expect(first.map((memory) => memory.id)).toEqual(ids.slice(0, 2));
      expect((await repository.pageProofMemories!(first[1]!.id, 2)).map((memory) => memory.id)).toEqual(ids.slice(2));
      const withProof = relationInput({ channelId: "general", toSubjectId: "bob" });
      const payload = memoryRelationPayload(withProof)!;
      await repository.createRelations([{ ...withProof, contextProvenance: proof(payload, "relation") }, relationInput({ channelId: "general", toSubjectId: "carol" })]);
      const [row, ...rest] = await repository.pageProofRelations!(null, 10);
      expect(rest).toEqual([]);
      expect(row).toMatchObject({ guildId: "guild", channelId: "general", payload, contextProvenance: proof(payload, "relation") });
      expect(await repository.findProofRelation!("guild", row!.id)).toEqual(row);
      expect(await repository.findProofRelation!("other-guild", row!.id)).toBeNull();
    });

    it("forgetRelations: deletes only the channel's relations whose payload hashes match", async () => {
      const repository = await createRepository();
      const owned = relationInput({ channelId: "general", fromSubjectId: "alice", toSubjectId: "bob" });
      const kept = relationInput({ channelId: "general", fromSubjectId: "alice", toSubjectId: "carol" });
      const elsewhere = relationInput({ channelId: "other", fromSubjectId: "alice", toSubjectId: "bob" });
      await repository.createRelations([owned, kept, elsewhere]);
      const hash = (input: RelationCreateInput): string => hashContent(memoryRelationPayload(input)!);
      expect(await repository.forgetRelations!({ guildId: "guild", channelId: "general", payloadHashes: [hash(owned), hash(elsewhere)] })).toBe(1);
      expect(await repository.forgetRelations!({ guildId: "guild", channelId: "general", payloadHashes: [] })).toBe(0);
      const related = async (channelId: string): Promise<string[]> => (await repository.findRelatedSubjects({ unguarded: true, guildId: "guild", channelId, subjectIds: ["alice"], maxHops: 1 }))
        .map((subject) => subject.subjectId).sort();
      expect(await related("general")).toEqual(["carol"]);
      expect(await related("other")).toEqual(["bob"]);
    });

    it("findRelatedSubjects: a direct relation is found at hop 1, bidirectionally", async () => {
      const repository = await createRepository();
      await repository.createRelations([relationInput({ fromSubjectId: "alice", toSubjectId: "bob" })]);
      const fromAlice = await repository.findRelatedSubjects({ unguarded: true,
        guildId: "guild", channelId: "general", subjectIds: ["alice"], maxHops: 2,
      });
      expect(fromAlice).toEqual([expect.objectContaining({ subjectId: "bob", hopDistance: 1, viaSubjectId: "alice" })]);
      const fromBob = await repository.findRelatedSubjects({ unguarded: true,
        guildId: "guild", channelId: "general", subjectIds: ["bob"], maxHops: 2,
      });
      expect(fromBob).toEqual([expect.objectContaining({ subjectId: "alice", hopDistance: 1, viaSubjectId: "bob" })]);
    });

    it("findRelatedSubjects: a chain is reachable at hop 2, respecting maxHops", async () => {
      const repository = await createRepository();
      await repository.createRelations([
        relationInput({ fromSubjectId: "alice", toSubjectId: "guild-x", predicate: "member_of" }),
        relationInput({ fromSubjectId: "guild-x", toSubjectId: "watch", predicate: "hostile_to" }),
      ]);
      const hop1Only = await repository.findRelatedSubjects({ unguarded: true,
        guildId: "guild", channelId: "general", subjectIds: ["alice"], maxHops: 1,
      });
      expect(hop1Only.map((r) => r.subjectId)).toEqual(["guild-x"]);
      const hop2 = await repository.findRelatedSubjects({ unguarded: true,
        guildId: "guild", channelId: "general", subjectIds: ["alice"], maxHops: 2,
      });
      expect(hop2).toEqual(expect.arrayContaining([
        expect.objectContaining({ subjectId: "guild-x", hopDistance: 1 }),
        expect.objectContaining({ subjectId: "watch", hopDistance: 2, viaSubjectId: "guild-x" }),
      ]));
      expect(hop2).toHaveLength(2);
    });

    it("findRelatedSubjects: an isolated-channel relation only expands in its own channel", async () => {
      const repository = await createRepository();
      await repository.createRelations([relationInput({ isolationChannelId: "dnd-table" })]);
      const inDnd = await repository.findRelatedSubjects({ unguarded: true,
        guildId: "guild", channelId: "dnd-table", subjectIds: ["alice"], maxHops: 1,
      });
      expect(inDnd).toHaveLength(1);
      const inGeneral = await repository.findRelatedSubjects({ unguarded: true,
        guildId: "guild", channelId: "general", subjectIds: ["alice"], maxHops: 1,
      });
      expect(inGeneral).toHaveLength(0);
    });

    it("findRelatedSubjects: never returns one of the query's own subjectIds, even if reachable via a cycle", async () => {
      const repository = await createRepository();
      await repository.createRelations([
        relationInput({ fromSubjectId: "alice", toSubjectId: "bob" }),
        relationInput({ fromSubjectId: "bob", toSubjectId: "alice" }),
      ]);
      const related = await repository.findRelatedSubjects({ unguarded: true,
        guildId: "guild", channelId: "general", subjectIds: ["alice"], maxHops: 3,
      });
      expect(related.map((r) => r.subjectId)).toEqual(["bob"]);
    });

    it("a restatement never lowers importance", async () => {
      const repository = await createRepository();
      await repository.ingest(ingestInput({ importance: 3, now: 1_000 }));
      const restated = await repository.ingest(ingestInput({ importance: 1, now: 2_000 }));
      expect(restated.importance).toBe(3);
    });

    it("revises a guild-audience fact (ownerUserId null) without tripping the one-active-per-identity index", async () => {
      const repository = await createRepository();
      const guildFact = { audience: "guild" as const, ownerUserId: null, subjectType: "guild" as const, subjectId: "guild" };
      const first = await repository.ingest(ingestInput({ ...guildFact, statement: "meets on fridays", now: 1_000 }));
      const second = await repository.ingest(ingestInput({ ...guildFact, statement: "meets on saturdays", now: 2_000 }));
      expect((await repository.findById("guild", first.id))!.status).toBe("superseded");
      expect(second.status).toBe("active");
    });

    it("forget by memoryId also removes that fact's earlier superseded versions", async () => {
      const repository = await createRepository();
      const v1 = await repository.ingest(ingestInput({ statement: "likes apples", now: 1_000 }));
      const v2 = await repository.ingest(ingestInput({ statement: "likes pears", now: 2_000 }));
      const v3 = await repository.ingest(ingestInput({ statement: "likes plums", now: 3_000 }));
      const unrelated = await repository.ingest(ingestInput({ slot: "food.veg", statement: "likes kale", now: 3_000 }));
      expect(await repository.forget({ guildId: "guild", memoryId: v3.id })).toBe(3);
      for (const id of [v1.id, v2.id, v3.id]) expect(await repository.findById("guild", id)).toBeNull();
      expect(await repository.findById("guild", unrelated.id)).not.toBeNull();
    });

    it("forget by memoryId with an ownerUserId guard refuses someone else's memory", async () => {
      const repository = await createRepository();
      const memory = await repository.ingest(ingestInput({ ownerUserId: "alice" }));
      expect(await repository.forget({ guildId: "guild", memoryId: memory.id, ownerUserId: "bob" })).toBe(0);
      expect(await repository.findById("guild", memory.id)).not.toBeNull();
    });

    it("forget by subjectId removes relations naming that member", async () => {
      const repository = await createRepository();
      await repository.createRelations([
        relationInput({ fromSubjectId: "alice", toSubjectId: "bob" }),
        relationInput({ fromSubjectId: "carol", toSubjectId: "alice", predicate: "owes" }),
        relationInput({ fromSubjectId: "bob", toSubjectId: "carol" }),
      ]);
      await repository.forget({ guildId: "guild", ownerUserId: "alice", subjectId: "alice" });
      const fromBob = await repository.findRelatedSubjects({ unguarded: true,
        guildId: "guild", channelId: "general", subjectIds: ["bob"], maxHops: 1,
      });
      expect(fromBob.map((r) => r.subjectId)).toEqual(["carol"]);
    });

    it("forget by assertedByUserId strips that user's provenance and drops candidates only they asserted", async () => {
      const repository = await createRepository();
      const aboutCarol = { audience: "guild" as const, ownerUserId: null, subjectType: "member" as const, subjectId: "carol" };
      const soloClaim = await repository.ingest(ingestInput({
        ...aboutCarol, slot: "drink.tea", status: "candidate", assertedByUserId: "alice", statement: "carol likes tea",
      }));
      const bobsClaim = await repository.ingest(ingestInput({
        ...aboutCarol, slot: "drink.tea", status: "candidate", assertedByUserId: "bob", statement: "carol likes tea",
      }));
      const activeFact = await repository.ingest(ingestInput({
        ...aboutCarol, slot: "game.chess", status: "active", assertedByUserId: "alice", statement: "carol plays chess",
      }));
      await repository.forget({ guildId: "guild", assertedByUserId: "alice" });
      expect(await repository.findById("guild", soloClaim.id)).toBeNull();
      expect(await repository.findById("guild", bobsClaim.id)).not.toBeNull();
      const activeSources = await repository.findSources(activeFact.id);
      expect(await repository.findById("guild", activeFact.id)).not.toBeNull();
      expect(activeSources.some((source) => source.assertedByUserId === "alice")).toBe(false);
    });

    it("forgetting a memory removes its provenance rows too", async () => {
      const repository = await createRepository();
      const memory = await repository.ingest(ingestInput({ sourceMessageId: "m1" }));
      await repository.forget({ guildId: "guild", memoryId: memory.id });
      expect(await repository.findSources(memory.id)).toHaveLength(0);
    });

    it("deleteExpiredCandidates removes only candidates past their expiry", async () => {
      const repository = await createRepository();
      const aboutCarol = { audience: "guild" as const, ownerUserId: null, subjectType: "member" as const, subjectId: "carol" };
      const expired = await repository.ingest(ingestInput({ ...aboutCarol, slot: "a.b", status: "candidate", expiresAt: 1_500 }));
      const fresh = await repository.ingest(ingestInput({ ...aboutCarol, slot: "c.d", status: "candidate", expiresAt: 9_000 }));
      const activeExpired = await repository.ingest(ingestInput({ slot: "e.f", status: "active", expiresAt: 1_500 }));
      expect(await repository.deleteExpiredCandidates("guild", 2_000)).toBe(1);
      expect(await repository.findById("guild", expired.id)).toBeNull();
      expect(await repository.findById("guild", fresh.id)).not.toBeNull();
      expect(await repository.findById("guild", activeExpired.id)).not.toBeNull();
    });

    it("promoteCandidate activates a candidate and absorbs corroborating rows and their provenance", async () => {
      const repository = await createRepository();
      const aboutCarol = {
        audience: "guild" as const, ownerUserId: null, subjectType: "member" as const, subjectId: "carol",
        slot: "drink.tea", status: "candidate" as const, statement: "carol likes tea", expiresAt: 9_000,
      };
      const fromAlice = await repository.ingest(ingestInput({ ...aboutCarol, assertedByUserId: "alice" }));
      const fromBob = await repository.ingest(ingestInput({ ...aboutCarol, assertedByUserId: "bob" }));
      const others = await repository.findCandidatesByIdentity({
        guildId: "guild", ownerUserId: null, channelId: null, isolationChannelId: null, subjectType: "member",
        subjectId: "carol", topic: "preference", slot: "drink.tea", excludeMemoryId: fromBob.id, now: 2_000,
      });
      expect(others).toEqual([expect.objectContaining({ assertedByUserIds: ["alice"] })]);
      const promoted = await repository.promoteCandidate({
        guildId: "guild", memoryId: fromBob.id, absorbedMemoryIds: [fromAlice.id], now: 2_000,
      });
      expect(promoted).toMatchObject({ id: fromBob.id, status: "active", expiresAt: null });
      expect(await repository.findById("guild", fromAlice.id)).toBeNull();
      const asserters = (await repository.findSources(fromBob.id)).map((source) => source.assertedByUserId).sort();
      expect(asserters).toEqual(["alice", "bob"]);
    });

    it("promoteCandidate declines when an active memory already holds the identity", async () => {
      const repository = await createRepository();
      const identity = { audience: "guild" as const, ownerUserId: null, subjectType: "member" as const, subjectId: "carol", slot: "drink.tea" };
      await repository.ingest(ingestInput({ ...identity, status: "active", assertedByUserId: "carol", statement: "likes tea" }));
      const candidate = await repository.ingest(ingestInput({ ...identity, status: "candidate", assertedByUserId: "bob", statement: "hates tea" }));
      expect(await repository.promoteCandidate({ guildId: "guild", memoryId: candidate.id, absorbedMemoryIds: [], now: 2_000 })).toBeNull();
      expect((await repository.findById("guild", candidate.id))!.status).toBe("candidate");
    });

    it("createRelations skips edges that already exist", async () => {
      const repository = await createRepository();
      expect(await repository.createRelations([relationInput()])).toBe(1);
      expect(await repository.createRelations([relationInput({ now: 2_000 }), relationInput({ toSubjectId: "carol" })])).toBe(1);
      const related = await repository.findRelatedSubjects({ unguarded: true,
        guildId: "guild", channelId: "general", subjectIds: ["alice"], maxHops: 1,
      });
      expect(related.map((r) => r.subjectId).sort()).toEqual(["bob", "carol"]);
    });

    it("findRelatedSubjects reports a subject once per relation kind, with edge direction", async () => {
      const repository = await createRepository();
      await repository.createRelations([
        relationInput({ fromSubjectId: "alice", toSubjectId: "bob", kind: "association", now: 1_000 }),
        relationInput({ fromSubjectId: "bob", toSubjectId: "alice", kind: "consequence", predicate: "owes", now: 2_000 }),
      ]);
      const related = await repository.findRelatedSubjects({ unguarded: true,
        guildId: "guild", channelId: "general", subjectIds: ["alice"], maxHops: 1,
      });
      expect(related).toHaveLength(2);
      expect(related).toEqual(expect.arrayContaining([
        expect.objectContaining({ subjectId: "bob", kind: "association", edgePointsToVia: false }),
        expect.objectContaining({ subjectId: "bob", kind: "consequence", edgePointsToVia: true }),
      ]));
    });
  });
}
