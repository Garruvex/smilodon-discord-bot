// Central memory domain model (Plan 1). Supersedes the split
// chat_memories/guild_knowledge representation — see the plan doc for the
// structural gaps that motivated unifying them (isolated-private-memory
// expression, provenance, contradictory-claim loss, duplicated authorization).

import type { ChannelMemoryMode } from "./memory-channel-policy.js";
import type { GuardedRetrievalQuery } from "../context/retrieval-query.js";
import type { ContextProvenance } from "../chat/context-provenance.js";
import type { GuardedBackgroundContext } from "../context/guarded-background-context.js";
import type { GuardedConversationContext } from "../chat/guarded-conversation-context.js";

export type MemoryKind = "fact" | "preference" | "episode" | "impression" | "state";
export type MemoryAudience = "private" | "channel" | "guild";
// npc/faction/location: campaign-lore entities (D&D bot use case) — they
// have no self-report path (see resolveInitialStatus in memory-engine.ts),
// so a live-chat-sourced fact about one stays "candidate" the same way
// team/project facts already do; only consolidation-sourced facts about
// them auto-activate.
export type MemorySubjectType = "member" | "guild" | "team" | "project" | "npc" | "faction" | "location" | "persona";
export type MemoryStatus = "candidate" | "active" | "superseded" | "expired";
export type MemorySourceKind = "live" | "explicit" | "administrator" | "consolidation";

export interface Memory {
  contextProvenance?: ContextProvenance | null;
  id: string;
  guildId: string;
  // Null/omitted means an ordinary fact. Module-owned records are retained
  // for management but must never enter generic conversational recall.
  moduleId?: string | null;
  kind: MemoryKind;
  audience: MemoryAudience;
  ownerUserId: string | null;
  channelId: string | null;
  // One-way leak boundary, independent of `audience` — see canRecall in
  // memory-engine.ts. Non-null means this memory cannot be recalled from any
  // channel other than this one, regardless of audience.
  isolationChannelId: string | null;
  subjectType: MemorySubjectType;
  subjectId: string;
  topic: string;
  slot: string;
  statement: string;
  structuredValue: unknown;
  status: MemoryStatus;
  supersededById: string | null;
  source: MemorySourceKind;
  importance: number;
  embedding: readonly number[] | null;
  embeddingModel: string | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  // Bi-temporal history — see schema.ts's memories table for the rationale.
  // validUntil is null exactly when this row is the current one for its
  // identity (independent of status: "candidate" rows are also current).
  validFrom: number;
  validUntil: number | null;
}

export interface MemorySource {
  sourceTimestampMs?: number | null;
  sourceQuote?: string | null;
  sourceChannelMode?: ChannelMemoryMode | null;
  id: string;
  memoryId: string;
  sourceMessageId: string | null;
  sourceChannelId: string | null;
  assertedByUserId: string | null;
  // What THIS source actually claimed — may differ from the canonical
  // memory's statement once dedup/consolidation has merged multiple sources.
  statement: string;
  source: MemorySourceKind;
  createdAt: number;
}

// Bounded multi-hop relational retrieval (see DefaultMemoryEngine.recall in
// memory-engine.ts). Deliberately a small closed predicate vocabulary, not
// model-invented predicates — validated at the app layer, not a DB
// constraint, matching how kind/status/source are already
// free-text-with-TS-enum rather than DB-enum. General-purpose: connects any
// two existing subjects (member/guild/team/project), nothing here is
// domain-specific.
export type MemoryRelationPredicate =
  | "member_of" | "allied_with" | "hostile_to" | "owes" | "controls" | "located_in" | "owns";

// "association": semantic relatedness only — feeds the hop-weighted recall
// boost. "consequence": directional causal succession (from led to to) —
// additionally rendered as an ordered chain in recall context, not just a
// ranking nudge, since the point of a causal chain is the order. Both use
// the same predicate vocabulary; kind is set at extraction time based on
// whether the source judged the relationship causal or merely associative.
export type MemoryRelationKind = "association" | "consequence";

export interface MemoryRelation {
  channelId?: string | null;
  contextProvenance?: ContextProvenance | null;
  id: string;
  guildId: string;
  fromSubjectType: MemorySubjectType;
  fromSubjectId: string;
  predicate: MemoryRelationPredicate;
  kind: MemoryRelationKind;
  toSubjectType: MemorySubjectType;
  toSubjectId: string;
  // Same semantics as Memory.isolationChannelId — see canRecall.
  isolationChannelId: string | null;
  supportingMemoryId: string | null;
  createdAt: number;
}

// A stored relation as the graph names it: its identity payload (null when the row no longer forms a valid
// relation) and the v1 proof it was written with.
export interface StoredRelationProof {
  id: string;
  guildId: string;
  channelId: string | null;
  createdAt: number;
  payload: string | null;
  contextProvenance: ContextProvenance | null;
}

export interface RelationCreateInput {
  channelId?: string | null;
  contextProvenance?: ContextProvenance | null;
  guildId: string;
  fromSubjectType: MemorySubjectType;
  fromSubjectId: string;
  predicate: MemoryRelationPredicate;
  kind: MemoryRelationKind;
  toSubjectType: MemorySubjectType;
  toSubjectId: string;
  isolationChannelId: string | null;
  supportingMemoryId: string | null;
  now: number;
}

export interface RelatedSubjectsQuery {
  // Authorizes each relation and its supporting memory. Without it the query returns nothing
  // unless `unguarded` is set explicitly (graph-mechanics tests and offline scripts only).
  context?: GuardedConversationContext;
  unguarded?: true;
  now?: number;
  guildId: string;
  // The current channel the recall is happening in — matches canRecall's
  // isolationChannelId rule exactly: a relation is visible when its own
  // isolationChannelId is null (global) OR equals this channel. This is
  // NOT the relation's isolationChannelId; it's what gets compared against it.
  channelId: string;
  subjectIds: readonly string[];
  // Bounded iterative BFS depth — see DefaultMemoryEngine's
  // maxRelationHops. Not a recursive SQL CTE (drizzle-orm has no
  // withRecursive support); the repository walks this many rounds of plain
  // per-hop queries in application code instead.
  maxHops: number;
}

export interface RelatedSubject {
  sourceRelation?: MemoryRelation;
  subjectType: MemorySubjectType;
  subjectId: string;
  // 1 = directly connected to one of the query's subjectIds, 2 = connected
  // through one intermediate subject, etc. — used to decay the recall boost
  // the further out a connection is. A subject reachable through both an
  // "association" and a "consequence" edge appears once per kind (each at
  // the closest hop that kind was found), so neither signal is lost to
  // whichever edge row happened to be scanned first.
  hopDistance: number;
  kind: MemoryRelationKind;
  predicate: MemoryRelationPredicate;
  // The subject on the other end of the edge that discovered this one —
  // one of query.subjectIds when hopDistance is 1, an intermediate subject
  // otherwise. Lets a caller render the last link of a causal chain
  // ("viaSubjectId --predicate--> subjectId") even though this type doesn't
  // carry the full path back to the original query subjects.
  viaSubjectId: string;
  viaSubjectType: MemorySubjectType;
  // The BFS follows edges in both directions; true when the discovering
  // edge is stored as subject -> via (walked backwards), false when it's
  // via -> subject. Matters for "consequence" edges, which are directional.
  edgePointsToVia: boolean;
}

// One-way leak boundary + read audience together decide recall eligibility.
// Applied in the repository query (SQL WHERE), before BM25/vector ranking —
// never as a post-filter.
export interface RecallContext {
  guildId: string;
  channelId: string;
  userId: string;
}

export function canRecall(memory: Pick<Memory, "guildId" | "isolationChannelId" | "audience" | "ownerUserId" | "channelId" | "status" | "expiresAt">, context: RecallContext, now: number): boolean {
  if (memory.guildId !== context.guildId) return false;
  if (memory.status !== "active") return false;
  if (memory.expiresAt !== null && memory.expiresAt <= now) return false;
  if (memory.isolationChannelId !== null && memory.isolationChannelId !== context.channelId) return false;
  switch (memory.audience) {
    case "private": return memory.ownerUserId === context.userId;
    case "channel": return memory.channelId === context.channelId;
    case "guild": return true;
  }
}

export function canRecallOrdinaryMemory(memory: Memory, context: RecallContext, now: number): boolean {
  return memory.moduleId == null && canRecall(memory, context, now);
}

// --- Repository contract -----------------------------------------------

export interface RepositoryIngestInput {
  contextProvenance?: ContextProvenance | null;
  // Set only by a dedicated application module, never by model proposals.
  moduleId?: string | null;
  sourceTimestampMs?: number | null;
  sourceQuote?: string | null;
  sourceChannelMode?: ChannelMemoryMode | null;
  guildId: string;
  kind: MemoryKind;
  audience: MemoryAudience;
  ownerUserId: string | null;
  channelId: string | null;
  isolationChannelId: string | null;
  subjectType: MemorySubjectType;
  subjectId: string;
  topic: string;
  slot: string;
  statement: string;
  structuredValue?: unknown;
  status: MemoryStatus;
  source: MemorySourceKind;
  importance: number;
  embedding: readonly number[] | null;
  embeddingModel: string | null;
  expiresAt: number | null;
  now: number;
  // Provenance for this ingest — always recorded, even on an update to an
  // existing identity (a new memory_sources row per ingest call).
  sourceMessageId: string | null;
  sourceChannelId: string | null;
  assertedByUserId: string | null;
}

export interface CandidateQuery {
  guildId: string;
  channelId: string;
  userId: string;
  now: number;
  // Optional: narrow to a specific subject (e.g. "what do we know about
  // Bob") — undefined means no subject filter.
  subjectIds?: readonly string[];
  // Optional, and deliberately separate from subjectIds above: subjects to
  // prefer when the result set has to be truncated at maxEligibleCandidates
  // (see each repository's own comment) — a ranking hint, not a WHERE
  // filter. Ambient recall (DefaultMemoryEngine.recall's main path) passes
  // the turn's mentioned subjects here so a subject-relevant memory is
  // never the one that gets silently dropped by the cap, while every other
  // eligible memory (unrelated to anyone currently in the conversation)
  // still comes back too — unlike subjectIds, which would incorrectly
  // exclude them entirely.
  prioritySubjectIds?: readonly string[];
}

export interface RecallCandidates {
  // Already authorization-filtered (canRecall) and bounded at the
  // repository/SQL layer. Ranking (BM25 + cosine + RRF, via
  // memory-relevance.ts) happens in the engine, uniformly across backends —
  // the repository's only job is producing the eligible candidate set.
  memories: readonly Memory[];
}

export interface ForgetQuery {
  supportingSourceIds?: readonly string[];
  guildId: string;
  // Either a specific memory id, or every memory matching ownerUserId and/or
  // subjectId below. A memoryId forget also removes that memory's earlier
  // superseded versions (the revision/conflict history chained through
  // supersededById) — forgetting a fact must not leave its prior values
  // behind. When ownerUserId is given alongside memoryId it acts as an
  // ownership guard (the row must belong to that user), not a bulk filter.
  memoryId?: string;
  ownerUserId?: string;
  // Also remove any member-subject memory where this user is the SUBJECT,
  // not just the owner/asserter — a third-party claim about them (e.g. "Bob
  // likes pizza", said by someone else) is guild/channel-audience with
  // ownerUserId null, so an ownerUserId-only match never touches it even
  // though it's just as much "about this person" as anything they said
  // themselves. Independent of (and typically set alongside) ownerUserId:
  // matched with OR, not AND — a caller wiping everything about a user needs
  // either condition to catch a row, not both. Also removes every
  // memory_relations edge with this member at either end.
  subjectId?: string;
  // Removes this user's own provenance: every memory_sources row they
  // asserted (their wording, their id), plus any still-unconfirmed
  // "candidate" memory left with no remaining source once theirs is gone —
  // it was only ever their unverified claim. Active memories that lose a
  // source stay, now without this user's attribution. Bulk-forget only;
  // ignored alongside memoryId.
  assertedByUserId?: string;
}

// The natural identity a memory row is keyed by — the same tuple the
// memories_identity unique index covers (see schema.ts).
export interface MemoryIdentity {
  moduleId?: string | null;
  guildId: string;
  ownerUserId: string | null;
  channelId: string | null;
  isolationChannelId: string | null;
  subjectType: MemorySubjectType;
  subjectId: string;
  topic: string;
  slot: string;
}

export interface CandidateIdentityQuery extends MemoryIdentity {
  excludeMemoryId: string;
  now: number;
}

export interface CandidateWithAsserters {
  memory: Memory;
  // Distinct, non-null assertedByUserId values across the candidate's
  // memory_sources rows.
  assertedByUserIds: readonly string[];
}

export interface PromoteCandidateCommand {
  contextProvenance?: ContextProvenance | null;
  guildId: string;
  memoryId: string;
  // Other candidate rows under the same identity that corroborated this
  // one — merged into it (their provenance moves over, the rows are
  // removed) so the promoted memory carries every asserter.
  absorbedMemoryIds: readonly string[];
  now: number;
}

export interface ActiveSubjectQuery {
  moduleId?: string | null;
  guildId: string;
  subjectType: MemorySubjectType;
  subjectId: string;
  // When supplied, excludes the row just written by the current ingest
  // call. A pre-ingest canonicalization lookup has no row to exclude.
  excludeMemoryId?: string;
  // Scope of the memory that triggered this lookup — candidates outside
  // this scope must never be returned, or conflict detection ends up
  // comparing (and potentially superseding) memories across the same
  // privacy boundary canRecall enforces on read. Mirrors canRecall's
  // per-audience rule: private only conflicts within the same owner,
  // channel only within the same channel, guild only against other guild
  // memories; isolationChannelId must match exactly on top of that.
  audience: MemoryAudience;
  ownerUserId: string | null;
  channelId: string | null;
  isolationChannelId: string | null;
}

export interface SupersedeCommand {
  guildId: string;
  memoryId: string;
  supersededById: string;
  now: number;
}

export interface SourceForgetQuery { guildId: string; subjectId: string; topic: string; slot: string; channelId: string; sourceTimestampMs: number }

export interface MemoryRepository {
  migrateRelationshipExpiries?(guildId: string): Promise<number>;
  deleteExpiredModuleData?(guildId: string, now: number, historyDays: number): Promise<number>;
  clearModuleData?(guildId: string, moduleId: string): Promise<number>;
  findDueCallbackCandidates?(input: CandidateQuery): Promise<RecallCandidates>;
  claimCallbackMemory?(input: { guildId: string; memoryId: string; updatedAt: number; expected: unknown; value: unknown; maxPerDay: number; dayStart: number; now: number }): Promise<boolean>;
  findModuleCandidates?(input: CandidateQuery & { moduleId: string }): Promise<RecallCandidates>;
  compareAndSetStructuredValue?(input: { guildId: string; memoryId: string; updatedAt: number; expected: unknown; value: unknown }): Promise<boolean>;
  findObservedAliases(input: CandidateQuery & { message: string }): Promise<{ alias: string; subjectId: string }[]>;
  findAliasSources?(input: CandidateQuery & { message: string }): Promise<readonly Memory[]>;
  reclassifyPublicMemory(input: { guildId: string; memoryId: string; sourceMessageId: string; sourceChannelId: string;
    assertedByUserId: string; sourceQuote: string; mode: "shared" | "isolated"; sourceTimestampMs?: number; now: number }): Promise<boolean>;
  recordForgetCutoff(input: { guildId: string; subjectId: string; topic: string; slot: string; scopeKey: string; cutoff: number }): Promise<void>;
  isSourceForgotten(input: SourceForgetQuery): Promise<boolean>;
  sourcesForgotten?(inputs: readonly SourceForgetQuery[]): Promise<readonly boolean[]>;
  ingest(input: RepositoryIngestInput): Promise<Memory>;
  findRecallCandidates(input: CandidateQuery): Promise<RecallCandidates>;
  findById(guildId: string, id: string): Promise<Memory | null>;
  listByUser(guildId: string, userId: string): Promise<Memory[]>;
  listBySubject(guildId: string, userId: string): Promise<Memory[]>;
  forget(input: ForgetQuery): Promise<number>;
  // Deletes memories and relations whose proof cites one of these messages, except where the
  // citation came from a background summary or scan. Returns how many rows went.
  forgetCitingMessages(input: { guildId: string; channelId: string; messageIds: readonly string[] }): Promise<number>;
  // Revocation cleanup for relations whose graph ancestry reaches a revoked message: deletes the
  // channel's relations whose payload hashes to one of these. Returns relations removed.
  forgetRelations?(input: { guildId: string; channelId: string; payloadHashes: readonly string[] }): Promise<number>;
  // Provenance graph backfill: memories and relations that carry a v1 proof, ordered by ID, a page at a time.
  pageProofMemories?(after: string | null, limit: number): Promise<readonly Memory[]>;
  pageProofRelations?(after: string | null, limit: number): Promise<readonly StoredRelationProof[]>;
  findProofRelation?(guildId: string, id: string): Promise<StoredRelationProof | null>;
  // Provenance for one memory, oldest first — every ingest() call records a
  // row here (see RepositoryIngestInput's own sourceMessageId/sourceChannelId/
  // assertedByUserId), but until /memory list needed to render a "view
  // source" link nothing ever read them back. memoryId is already guild-
  // scoped by construction (the caller looked it up via findById/listByUser
  // first), so this doesn't take a separate guildId.
  findSources(memoryId: string): Promise<readonly MemorySource[]>;
  findPromptSources?(memoryIds: readonly string[]): Promise<readonly MemorySource[]>;
  // Conflict-at-write support (MOSAIC-style, simplified — see
  // memory-engine.ts's checkForConflicts): every other currently-active
  // memory about the same subject, regardless of topic/slot, so the engine
  // can compare embeddings against a statement that just got written under
  // a different identity than an existing, semantically overlapping one.
  findActiveBySubject(query: ActiveSubjectQuery): Promise<readonly Memory[]>;
  // Closes out a memory found to conflict with a newly-ingested one — same
  // status/validUntil/supersededById transition as ingest()'s own
  // same-identity revision path, just applied across a different identity.
  // Returns false (no-op) if the row was already non-active by the time
  // this runs (e.g. concurrently superseded by something else).
  supersede(command: SupersedeCommand): Promise<boolean>;
  // Candidate lifecycle — see DefaultMemoryEngine's corroboration and
  // candidateTtlMs. Deletes candidates whose expiresAt has passed.
  deleteExpiredCandidates(guildId: string, now: number): Promise<number>;
  // Unexpired candidates sharing this exact identity, with their asserters.
  findCandidatesByIdentity(query: CandidateIdentityQuery): Promise<readonly CandidateWithAsserters[]>;
  // Turns a corroborated candidate active (clearing its TTL) and absorbs the
  // corroborating rows into it. Returns null — changing nothing — when the
  // row is no longer a candidate or an active memory already holds this
  // identity (an established fact isn't overwritten by corroborated
  // hearsay; the candidates simply age out).
  promoteCandidate(command: PromoteCandidateCommand): Promise<Memory | null>;
  // Bounded multi-hop relational retrieval support — see memory-engine.ts's
  // DefaultMemoryEngine.recall. Batch, not one-at-a-time: a single
  // consolidation call may extract several relations from one batch of
  // messages. Idempotent: an edge that already exists (same endpoints,
  // predicate, kind and isolation scope) is skipped, not duplicated.
  // Returns how many new edges were actually written.
  createRelations(inputs: readonly RelationCreateInput[]): Promise<number>;
  // Bidirectional bounded BFS out from query.subjectIds, up to
  // query.maxHops rounds — see RelatedSubjectsQuery's doc comment for why
  // this isn't a recursive SQL CTE. Never returns a subject reachable only
  // through a relation whose isolationChannelId doesn't match
  // query.channelId (checked at every hop, not just the final result) —
  // the same privacy boundary canRecall enforces on memories themselves.
  findRelatedSubjects(query: RelatedSubjectsQuery): Promise<readonly RelatedSubject[]>;
}

// --- Engine contract -----------------------------------------------------

export interface MemoryRecallInput {
  query?: GuardedRetrievalQuery;
  context?: GuardedConversationContext;
  filterSubjectIds?: readonly string[];
  guildId: string;
  channelId: string;
  userId: string;
  message: string;
  recentHistory: readonly { content: string }[];
  // Content of the message this turn directly replies to, if any — folded
  // into the query embedding (see buildEmbeddingQueryText).
  replyToContent?: string;
  subjectIds: readonly string[];
  now: number;
  // "disabled" means no memory reads or writes at all in this channel (see
  // ChannelMemoryMode) — omitted/other modes recall normally. Optional
  // rather than required so existing callers/tests that don't care about
  // channel isolation aren't forced to thread a mode through.
  channelMode?: ChannelMemoryMode;
  // When true, only memories with a genuine textual/semantic match to
  // `message` are eligible — see DefaultMemoryEngine.recall's
  // topicalMatchMinCosine gate. Ordinary ambient recall (the default,
  // false/omitted) doesn't need this: a little topically-loose extra
  // context in the prompt is harmless. A caller that surfaces results
  // directly as "here's what I found" (see MemoryLookupTool) does — without
  // it, an unrelated query can return the subject's most recent memories
  // purely on recency/subject boost and present them as matches.
  requireTopicalMatch?: boolean;
  // When true, only the caller's own private memories about themselves
  // (audience "private", ownerUserId AND subjectId both userId) are
  // eligible — applied before ranking/budgeting, not as a post-hoc filter
  // on the result. Without this, a broad "what do you remember about me"
  // (see MemoryLookupTool's "list" scope, the only caller) shares the same
  // maxSelectedChars budget as every other eligible guild/channel memory
  // and private note about someone else; those can rank higher (recency,
  // subject boost) and consume the whole budget, crowding out the
  // caller's own memories before a post-hoc filter ever gets a chance to
  // discard them. Scoping the candidate set itself, before
  // selectByRelevance runs, is the only way to guarantee the budget is
  // spent exclusively on memories that were even eligible to answer the
  // question.
  onlySelfPrivateMemories?: boolean;
  onlySelfSubjectMemories?: boolean;
}

// A 2-node causal chain surfaced by a "consequence" relation reachable
// within one hop of the turn's subjectIds — see DefaultMemoryEngine.recall.
// Deliberately limited to single-hop chains for now: rendering a genuine
// multi-hop chain (origin -> intermediate -> discovered) needs path
// tracking through the relation BFS, which findRelatedSubjects doesn't do
// yet (it returns each subject's closest discovering edge, not the full
// path back to the query's subjectIds) — a scoped-out follow-up, not
// silently dropped.
export interface CausalChainLink {
  sourceRelation?: MemoryRelation;
  fromSubjectType: MemorySubjectType;
  fromSubjectId: string;
  predicate: MemoryRelationPredicate;
  toSubjectType: MemorySubjectType;
  toSubjectId: string;
}

export interface MemoryContext {
  // Internal minimal alias receipts; never serialized as ordinary facts.
  aliasSources?: readonly Memory[];
  maxSerializedChars?: number;
  aliasCandidates?: readonly { alias: string; subjectIds: readonly string[]; incomplete?: boolean }[];
  memories: readonly Memory[];
  // Rendered into the prompt by chat-structured-output.ts. See
  // CausalChainLink's doc comment for the hop-depth limitation.
  causalChains: readonly CausalChainLink[];
}

export type ProposedMemory =
  | {
      action: "upsert";
      sourceQuote?: string | null;
      sourceMessageId?: string | null;
      sourceTimestampMs?: number;
      observedSubjectNames?: readonly string[];
      supportingSources?: readonly { subjectId: string; messageId: string; timestampMs: number }[];
      // Model's requested intent only — "channel" is never requested
      // directly, it's a resolved output of memory-channel-policy.ts's
      // resolveMemoryScope (audience "guild" + channelScoped narrows to it).
      audience: "private" | "guild";
      kind: MemoryKind;
      ownerUserId: string | null;
      subjectType: MemorySubjectType;
      subjectId: string;
      topic: string;
      slot: string;
      statement: string;
      // Model's own guess at whether this should leave the channel — the
      // engine's channel-mode policy may override this, never trusts it
      // blindly in "isolated" mode. See memory-channel-policy.ts.
      channelScoped: boolean;
      // Per-proposal override for MemoryIngestInput.assertedByUserId —
      // undefined means "use the ingest call's own value" (the normal case:
      // one asserting user per live-chat turn). A consolidation batch has no
      // single asserter, so ChannelSummaryScheduler sets this per-proposal
      // from each fact's evidence (see resolveInitialStatus's consolidation
      // branch in memory-engine.ts) — null explicitly means "no self-report
      // evidence found", distinct from "not applicable".
      assertedByUserId?: string | null;
      // How much this fact should weigh in future recall ranking (see
      // Bm25ScoreWeights.importanceBoost in memory-relevance.ts) —
      // 1 (low) to 3 (high). Undefined means "the source of this proposal
      // doesn't rate importance" (e.g. the main reply model's inline
      // userMemoryActions, as opposed to the dedicated personal-memory
      // extraction pass, which does); DefaultMemoryEngine.upsertOne treats
      // that the same as 1 (low), not as a higher default — an unrated
      // proposal shouldn't outrank one a source deliberately rated low.
      importance?: 1 | 2 | 3;
    }
  | {
      action: "remove";
      ownerUserId: string | null;
      subjectType: MemorySubjectType;
      subjectId: string;
      topic: string;
      slot: string;
    };

export interface MemoryIngestInput {
  context?: GuardedBackgroundContext | GuardedConversationContext;
  sourceTimestampMs?: number;
  guildId: string;
  channelId: string;
  // Resolved by the caller (e.g. ChatConversationService, from guild config)
  // and enforced here — the engine never looks up guild configuration
  // itself, keeping this module decoupled from config schema.
  channelMode: ChannelMemoryMode;
  assertedByUserId: string | null;
  sourceMessageId: string | null;
  source: MemorySourceKind;
  proposals: readonly ProposedMemory[];
  now: number;
}

export interface MemoryIngestResult {
  ingested: readonly Memory[];
  removed: number;
  // Proposals that failed validateProposal (bad topic/slot/subject, secret
  // content, etc.) — permanently invalid content; retrying the same batch
  // will not fix these.
  rejected: number;
  // Proposals that passed validation but failed at the repository/embedding
  // layer (transient infra error) — retryable. Background callers (see
  // ChannelSummaryScheduler) must not advance their checkpoint when this is
  // nonzero; interactive chat may still log-and-continue.
  failed: number;
}

export interface MemoryTurnCommit {
  guildId: string;
  channelId: string;
  userId: string;
  userMessage: string;
  assistantMessage: string;
  now: number;
}

export interface MemoryForgetInput {
  guildId: string;
  ownerUserId: string;
  channelId?: string;
  memoryId?: string;
  // See ForgetQuery.subjectId — set this to ownerUserId's own value to widen
  // a "forget everything" call to also remove third-party claims about this
  // user, not just what they said about themselves.
  subjectId?: string;
  // See ForgetQuery.assertedByUserId — also strips this user's provenance
  // from memories about other people. Ignored alongside memoryId.
  assertedByUserId?: string;
}

// A relation proposal from an extraction call (currently: channel-summary
// consolidation only — see the plan's deliberate scope decision against
// continuous per-turn extraction). Subject ids are expected to already be
// resolved (author references etc. expanded), same expectation as
// ProposedMemory's subjectId — the engine validates existence/vocabulary,
// it doesn't resolve references.
export interface ProposedRelation {
  fromSubjectType: MemorySubjectType;
  fromSubjectId: string;
  predicate: MemoryRelationPredicate;
  kind: MemoryRelationKind;
  toSubjectType: MemorySubjectType;
  toSubjectId: string;
}

export interface MemoryRelationIngestInput {
  context?: GuardedBackgroundContext | GuardedConversationContext;
  guildId: string;
  channelId: string;
  channelMode: ChannelMemoryMode;
  proposals: readonly ProposedRelation[];
  // The single fact whose extraction produced this batch of relations —
  // provenance, same sourceMessageId/batch concept as MemoryIngestInput.
  supportingMemoryId: string | null;
  now: number;
}

export interface MemoryRelationIngestResult {
  created: number;
  // Proposals with a dangling subject reference (neither side resolves to
  // a subject id present in this same batch/known to the caller) or an
  // invalid predicate — see channel-summary-scheduler.ts's validation.
  rejected: number;
}

export interface MemoryEngine {
  recall(input: MemoryRecallInput): Promise<MemoryContext>;
  // Only the names in the message that match a remembered member alias, with no memory
  // claims. A participation decision needs these to tell who a message is for.
  recallAliases(input: MemoryRecallInput): Promise<Pick<MemoryContext, "aliasCandidates" | "aliasSources">>;
  ingest(input: MemoryIngestInput): Promise<MemoryIngestResult>;
  ingestRelations(input: MemoryRelationIngestInput): Promise<MemoryRelationIngestResult>;
  listUserMemories(guildId: string, userId: string, channelId?: string): Promise<readonly Memory[]>;
  forget(input: MemoryForgetInput): Promise<number>;
  // Provenance for one memory — see MemoryRepository.findSources. Exposed at
  // the engine level so callers (e.g. /memory list) don't need direct
  // repository access just to render a "view source" link.
  listSources(memoryId: string, memory?: Memory): Promise<readonly MemorySource[]>;
  listPromptSources?(memoryIds: readonly string[]): Promise<readonly MemorySource[]>;
}
