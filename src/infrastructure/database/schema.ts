import type { ContextProvenance } from "../../application/chat/context-provenance.js";
import { sql } from "drizzle-orm";
import { bigint, boolean, index, integer, json, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid, vector } from "drizzle-orm/pg-core";
import type { MessageOrigin } from "../../application/chat/message-origin-store.js";
import type { MessageCleanupState } from "../../application/chat/message-revocation-store.js";
import type { ProvenanceCompleteness, ProvenanceLineage, ProvenanceRevisionKind, ProvenanceRevisionState } from "../../application/provenance/provenance-graph.js";
import type { ChannelHistoryMessage } from "../../application/chat/chat-provider.js";

export const memoryObservedAliases = pgTable("memory_observed_aliases", {
  guildId: text("guild_id").notNull(),
  alias: text("alias").notNull(),
  memoryId: uuid("memory_id").notNull().references(() => memories.id, { onDelete: "cascade" }),
}, (table) => [primaryKey({ columns: [table.memoryId, table.alias] }), index("memory_observed_aliases_lookup").on(table.guildId, table.alias)]);

export const conversationEpisodes = pgTable("conversation_episodes", {
  retentionMs: integer("retention_ms").notNull().default(900_000),
  guildId: text("guild_id").notNull(), channelId: text("channel_id").notNull(),
  events: jsonb("events").$type<ChannelHistoryMessage[]>().notNull().default([]),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
}, (table) => [primaryKey({ columns: [table.guildId, table.channelId] })]);

export const messageOrigins = pgTable("message_origins", {
  messageId: text("message_id").primaryKey(),
  guildId: text("guild_id").notNull(),
  channelId: text("channel_id").notNull(),
  origin: text("origin").$type<MessageOrigin>().notNull(),
  sourceMessageId: text("source_message_id"),
  contextProvenance: jsonb("context_provenance").$type<ContextProvenance>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
}, (table) => [index("message_origins_scope_idx").on(table.guildId, table.channelId)]);

export const memoryForgetCutoffs = pgTable("memory_forget_cutoffs", {
  guildId: text("guild_id").notNull(), subjectId: text("subject_id").notNull(),
  topic: text("topic").notNull(), slot: text("slot").notNull(), scopeKey: text("scope_key").notNull(),
  cutoff: timestamp("cutoff", { withTimezone: true }).notNull(),
}, (table) => [primaryKey({ columns: [table.guildId, table.subjectId, table.topic, table.slot, table.scopeKey] })]);

// Discord deletes the guild honours, keyed without author so bot messages and author-less events are covered.
// Each channel's revision only increases; revocations in one channel take its scope row lock in order.
export const messageRevocations = pgTable("message_revocations", {
  guildId: text("guild_id").notNull(), channelId: text("channel_id").notNull(), messageId: text("message_id").notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }).notNull(),
  revision: integer("revision").notNull(),
}, (table) => [primaryKey({ columns: [table.guildId, table.channelId, table.messageId] })]);

export const messageRevocationScopes = pgTable("message_revocation_scopes", {
  guildId: text("guild_id").notNull(), channelId: text("channel_id").notNull(),
  revision: integer("revision").notNull(),
  // Last provenance ordinal handed out in this scope; see provenanceRevisions.
  ordinal: bigint("ordinal", { mode: "number" }).notNull().default(0),
}, (table) => [primaryKey({ columns: [table.guildId, table.channelId] })]);

// Physical cleanup for a revocation, committed with it. state is pending, claimed or done; nextAt is when
// pending work becomes due or when a claimed lease expires.
export const messageCleanupWork = pgTable("message_cleanup_work", {
  guildId: text("guild_id").notNull(), channelId: text("channel_id").notNull(), messageId: text("message_id").notNull(),
  state: text("state").$type<MessageCleanupState>().notNull(),
  attempts: integer("attempts").notNull().default(0),
  nextAt: timestamp("next_at", { withTimezone: true }).notNull(),
}, (table) => [primaryKey({ columns: [table.guildId, table.channelId, table.messageId] }), index("message_cleanup_work_due_idx").on(table.state, table.nextAt)]);

// Shadow provenance graph (see application/provenance/provenance-graph.ts). Revisions are immutable once
// published. ordinal increases within a scope and every parent's is smaller than its child's, which keeps
// the graph acyclic; it comes from message_revocation_scopes.ordinal, so publication takes the same
// scope row as revocation. Roles (author, subject, owner, asserter) are indexed apart from each other.
export const provenanceRevisions = pgTable("provenance_revisions", {
  id: text("id").primaryKey(),
  guildId: text("guild_id").notNull(), channelId: text("channel_id").notNull(),
  kind: text("kind").$type<ProvenanceRevisionKind>().notNull(), artifactId: text("artifact_id").notNull(),
  version: integer("version").notNull(), ordinal: bigint("ordinal", { mode: "number" }).notNull(),
  state: text("state").$type<ProvenanceRevisionState>().notNull(),
  completeness: text("completeness").$type<ProvenanceCompleteness>().notNull(),
  purpose: text("purpose"), audienceUserId: text("audience_user_id"),
  outputHash: text("output_hash"), attachmentHash: text("attachment_hash"),
  // A message's Discord author and time and the hash of the representation this revision stands for.
  authorId: text("author_id"), sourceTimestampMs: bigint("source_timestamp_ms", { mode: "number" }), representationHash: text("representation_hash"),
  subjectId: text("subject_id"), ownerId: text("owner_id"), asserterId: text("asserter_id"),
  lineage: jsonb("lineage").$type<ProvenanceLineage>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  // When this revision stops counting and is purged. A child never outlives a parent: it takes the
  // earliest expiry among its parents. Null: kept until retracted or revoked.
  expiresAt: timestamp("expires_at", { withTimezone: true }),
}, (table) => [
  index("provenance_revisions_expires_idx").on(table.expiresAt),
  uniqueIndex("provenance_revisions_version_idx").on(table.guildId, table.channelId, table.kind, table.artifactId, table.version),
  uniqueIndex("provenance_revisions_ordinal_idx").on(table.guildId, table.channelId, table.ordinal),
  index("provenance_revisions_author_idx").on(table.guildId, table.authorId),
  index("provenance_revisions_subject_idx").on(table.guildId, table.subjectId),
  index("provenance_revisions_owner_idx").on(table.guildId, table.ownerId),
  index("provenance_revisions_asserter_idx").on(table.guildId, table.asserterId),
]);

// Which revision of an artifact is current. Moves only forward, in the transaction that publishes it.
export const provenanceCurrent = pgTable("provenance_current", {
  guildId: text("guild_id").notNull(), channelId: text("channel_id").notNull(),
  kind: text("kind").$type<ProvenanceRevisionKind>().notNull(), artifactId: text("artifact_id").notNull(),
  revisionId: text("revision_id").notNull().references(() => provenanceRevisions.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
}, (table) => [primaryKey({ columns: [table.guildId, table.channelId, table.kind, table.artifactId] })]);

// A parent revision supplied, in a pinned projection, when the child was produced. One row per
// child, parent and projection; indexed both ways for forward reads and reverse cleanup.
export const provenanceEdges = pgTable("provenance_edges", {
  childId: text("child_id").notNull().references(() => provenanceRevisions.id, { onDelete: "cascade" }),
  parentId: text("parent_id").notNull().references(() => provenanceRevisions.id, { onDelete: "cascade" }),
  // kind plus character limit, e.g. "full" or "human_text:1000".
  projection: text("projection").notNull(),
  representationHash: text("representation_hash").notNull(), assetsHash: text("assets_hash"),
}, (table) => [primaryKey({ columns: [table.childId, table.parentId, table.projection] }), index("provenance_edges_parent_idx").on(table.parentId, table.childId)]);

// Fixed at schema-definition time — pgvector columns can't have a variable
// dimension. Matches OpenAI's text-embedding-3-small, the default/most
// common embedding model for this app (see CHAT_EMBEDDING_MODEL). Switching
// to a model with a different output size requires a follow-up migration.
export const embeddingDimensions = 1536;

export const guildConfigurations = pgTable("guild_configurations", {
  guildId: text("guild_id").primaryKey(),
  configuration: jsonb("configuration").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// Three separate messages make up one guild's panel (Now Playing on top,
// lyrics in the middle, queue + controls on the bottom — see
// ControlChannelService). All three are nullable so a legacy single-message
// row (pre-split) loads as "needs recreating" rather than failing outright;
// the service's create-all-three-as-a-unit recovery path takes it from
// there on the next refresh.
export const controlPanels = pgTable("control_panels", {
  guildId: text("guild_id").primaryKey(),
  channelId: text("channel_id").notNull(),
  nowPlayingMessageId: text("now_playing_message_id"),
  lyricsMessageId: text("lyrics_message_id"),
  queueMessageId: text("queue_message_id"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// Where each guild's admin settings panel lives — see AdminPanelStateStore.
export const adminPanels = pgTable("admin_panels", {
  guildId: text("guild_id").primaryKey(),
  channelId: text("channel_id").notNull(),
  // Panel message key ("header", "music#0") → message id.
  messages: jsonb("messages").$type<Record<string, string>>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// Deliberately NOT per-instance: a track's synced lyrics are the same
// regardless of which guild or bot instance (yohta, pinecone) plays it, so
// this table lives in the shared "public" schema instead of each instance's
// isolated one — every other table here is instance-scoped, this is the one
// exception. See its migration file, which is hand-adjusted to target
// "public" explicitly and to be idempotent (each instance's migration
// history is independent, so both instances "migrate" this same table), and
// is excluded from normalize-postgres-migrations.ts's schema-qualifier
// stripping for exactly that reason.
export const cachedLyrics = pgTable("cached_lyrics", {
  // Normalized "title|artist" — see lyrics-cache-store.ts.
  trackKey: text("track_key").primaryKey(),
  // Parsed synced lines, or null if this track is confirmed to have none —
  // caching that negative result too avoids re-querying LRCLIB for it.
  lines: jsonb("lines"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// Hub entity for "this Discord member in this guild." Existing guildId/userId
// columns on the tables below are left as the source of truth for reads —
// memberId is additive, populated on writes via GuildMemberRegistry, and
// exists only to give ON DELETE CASCADE something to cascade from and to
// provide a join point for future per-member features.
export const guildMembers = pgTable("guild_members", {
  id: uuid("id").primaryKey().defaultRandom(),
  guildId: text("guild_id").notNull(),
  userId: text("user_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex("guild_members_guild_user").on(table.guildId, table.userId),
]);

// Recent-exchange transcript, scoped per channel so a user's short-term
// "what did we just say" history doesn't bleed across channels (e.g.
// #general chatter leaking into a DND channel's scene continuity, or vice
// versa). dmNotesEnabled lives separately in dmNotesPreferences — it's a
// per-user preference, not per-channel, and can't live on a row keyed by
// channel.
export const chatSessions = pgTable("chat_sessions", {
  guildId: text("guild_id").notNull(),
  userId: text("user_id").notNull(),
  channelId: text("channel_id").notNull(),
  memberId: uuid("member_id").references(() => guildMembers.id, { onDelete: "cascade" }),
  exchanges: jsonb("exchanges").notNull().default([]),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [primaryKey({ columns: [table.guildId, table.userId, table.channelId] })]);

// Per-user, per-guild preference for whether mention-chat system notes are
// DMed to them — split out of chat_sessions once that table became
// per-channel (a preference isn't scoped to any one channel).
export const dmNotesPreferences = pgTable("dm_notes_preferences", {
  guildId: text("guild_id").notNull(),
  userId: text("user_id").notNull(),
  memberId: uuid("member_id").references(() => guildMembers.id, { onDelete: "cascade" }),
  dmNotesEnabled: boolean("dm_notes_enabled").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [primaryKey({ columns: [table.guildId, table.userId] })]);

export const chatMemories = pgTable("chat_memories", {
  id: uuid("id").primaryKey(),
  guildId: text("guild_id").notNull(),
  assertedByUserId: text("asserted_by_user_id").notNull(),
  // References the asserter (assertedByUserId), not subjectUserId — the
  // asserter is the row's real owner (eviction/limits are scoped to them).
  // subjectUserId stays a plain unconstrained column so a memory can
  // reference someone mentioned in conversation without requiring them to
  // already have a member row.
  memberId: uuid("member_id").references(() => guildMembers.id, { onDelete: "cascade" }),
  subjectUserId: text("subject_user_id").notNull(),
  topic: text("topic").notNull(),
  slot: text("slot").notNull(),
  statement: text("statement").notNull(),
  // Native pgvector storage — HNSW-indexed below for cosine-distance nearest-
  // neighbor queries. Null until vector recall is enabled and/or this record
  // is re-embedded.
  embedding: vector("embedding", { dimensions: embeddingDimensions }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex("chat_memories_owner_subject_topic_slot").on(
    table.guildId, table.assertedByUserId, table.subjectUserId, table.topic, table.slot,
  ),
  index("chat_memories_embedding_hnsw").using("hnsw", table.embedding.op("vector_cosine_ops")),
]);

export const userCustomizations = pgTable("user_customizations", {
  guildId: text("guild_id").notNull(),
  userId: text("user_id").notNull(),
  memberId: uuid("member_id").references(() => guildMembers.id, { onDelete: "cascade" }),
  customization: text("customization").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [primaryKey({ columns: [table.guildId, table.userId] })]);

export const birthdays = pgTable("birthdays", {
  guildId: text("guild_id").notNull(),
  userId: text("user_id").notNull(),
  memberId: uuid("member_id").references(() => guildMembers.id, { onDelete: "cascade" }),
  month: integer("month").notNull(),
  day: integer("day").notNull(),
  birthYear: integer("birth_year"),
  message: text("message"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [primaryKey({ columns: [table.guildId, table.userId] })]);

export const birthdayAnnouncements = pgTable("birthday_announcements", {
  guildId: text("guild_id").notNull(),
  date: text("date").notNull(),
  announcedAt: timestamp("announced_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [primaryKey({ columns: [table.guildId, table.date] })]);

// Append-only log of Nitro boost start/stop transitions, since Discord only
// exposes a member's *current* premiumSince — it has no memory of past boost
// periods. memberId FK cascade handles Postgres-side purge on leave (see
// PostgresMemberDataPurger); the local driver purges rows explicitly instead.
export const memberBoostEvents = pgTable("member_boost_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  guildId: text("guild_id").notNull(),
  userId: text("user_id").notNull(),
  memberId: uuid("member_id").references(() => guildMembers.id, { onDelete: "cascade" }),
  eventType: text("event_type").notNull(), // "started" | "ended"
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("member_boost_events_guild_user").on(table.guildId, table.userId),
]);

// No memberId FK — unlike birthdays/chat data, reminders don't need the
// guildMembers hub (nothing else cascades from a reminder, and no other
// feature joins against it).
export const reminders = pgTable("reminders", {
  id: uuid("id").primaryKey(),
  guildId: text("guild_id").notNull(),
  userId: text("user_id").notNull(),
  channelId: text("channel_id").notNull(),
  message: text("message").notNull(),
  // "dm" (try a DM first, fall back to the channel if closed) or "channel"
  // (always deliver in the origin channel) — see ReminderDelivery.
  delivery: text("delivery").notNull().default("dm"),
  dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  // Null = still pending. Set once delivered (or permanently undeliverable)
  // so the scheduler's listDue never retries it again.
  firedAt: timestamp("fired_at", { withTimezone: true }),
}, (table) => [
  index("reminders_due_at").on(table.dueAt),
  index("reminders_guild_user").on(table.guildId, table.userId),
]);

// Keyed by messageId (not a synthetic uuid) — a role menu is 1:1 with the
// Discord message that carries its select-menu component, and messageId is
// already globally unique, so there's no reason for a second id.
export const roleMenus = pgTable("role_menus", {
  messageId: text("message_id").primaryKey(),
  guildId: text("guild_id").notNull(),
  channelId: text("channel_id").notNull(),
  // Array of { roleId, label } — the full set of roles this menu offers,
  // diffed against a user's submitted selection in RoleMenuService.
  options: jsonb("options").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("role_menus_guild").on(table.guildId),
]);

// Central memory model (Plan 1) — supersedes chatMemories/guildKnowledge.
// audience answers "who's normally allowed to read this"; isolationChannelId
// answers "is this forbidden from leaving one channel, regardless of
// audience" — the two compose independently (see MemoryEngine.canRecall).
// Legacy tables above stay in place, unused, until migration is verified.
export const memories = pgTable("memories", {
  contextProvenance: jsonb("context_provenance").$type<ContextProvenance>(),
  id: uuid("id").primaryKey(),
  guildId: text("guild_id").notNull(),
  moduleId: text("module_id"),
  // Content shape only ("fact" | "preference" | "episode") — independent of
  // who can see it. Never encodes audience (no "guild_fact"/"channel_episode").
  kind: text("kind").notNull(),
  audience: text("audience").notNull(), // "private" | "channel" | "guild"
  ownerUserId: text("owner_user_id"),
  channelId: text("channel_id"),
  isolationChannelId: text("isolation_channel_id"),
  subjectType: text("subject_type").notNull(), // "member" | "guild" | "team" | "project"
  subjectId: text("subject_id").notNull(),
  topic: text("topic").notNull(),
  slot: text("slot").notNull(),
  statement: text("statement").notNull(),
  structuredValue: jsonb("structured_value"),
  status: text("status").notNull(), // "candidate" | "active" | "superseded" | "expired"
  supersededById: uuid("superseded_by_id"),
  source: text("source").notNull(), // "live" | "explicit" | "administrator" | "consolidation"
  importance: integer("importance").notNull(),
  embedding: vector("embedding", { dimensions: embeddingDimensions }),
  embeddingModel: text("embedding_model"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  // Bi-temporal history (Zep-style): the interval during which this row was
  // the current value for its identity. validFrom defaults to createdAt.
  // validUntil is null while the row is current — set once, at the moment a
  // replacement row is inserted for the same identity (see
  // PostgresMemoryRepository.ingest), never mutated again. Distinct from
  // status: an "active" row is also the current row (validUntil null); a
  // "superseded" row keeps its validUntil timestamp permanently as the
  // historical record of when it stopped being true.
  validFrom: timestamp("valid_from", { withTimezone: true }).defaultNow().notNull(),
  validUntil: timestamp("valid_until", { withTimezone: true }),
}, (table) => [
  // Includes isolationChannelId: a member's public preference and their
  // isolated-channel (e.g. D&D character) preference under the same
  // subject/topic/slot are legitimately different rows. Partial (status =
  // 'active' only) so conflicting claims can coexist as separate 'candidate'
  // rows under the same identity instead of colliding — see canRecall/
  // the plan's contradictory-claims fix. Only one *active* memory per
  // identity is enforced at the database level. The nullable columns are
  // COALESCEd because a unique index treats NULLs as distinct — and every
  // row has at least one of them null (private rows have no channelId,
  // every other row has no ownerUserId), so indexing the raw columns
  // constrained nothing at all.
  uniqueIndex("memories_identity").on(
    table.guildId, sql`coalesce(${table.ownerUserId}, '')`, sql`coalesce(${table.channelId}, '')`,
    sql`coalesce(${table.isolationChannelId}, '')`,
    sql`coalesce(${table.moduleId}, '')`,
    table.subjectType, table.subjectId, table.topic, table.slot,
  ).where(sql`${table.status} = 'active'`),
  index("memories_embedding_hnsw").using("hnsw", table.embedding.op("vector_cosine_ops")),
  index("memories_guild_audience_status").on(table.guildId, table.audience, table.status),
]);

export const memorySources = pgTable("memory_sources", {
  sourceTimestamp: timestamp("source_timestamp", { withTimezone: true }),
  sourceQuote: text("source_quote"),
  sourceChannelMode: text("source_channel_mode"),
  id: uuid("id").primaryKey(),
  memoryId: uuid("memory_id").notNull().references(() => memories.id, { onDelete: "cascade" }),
  sourceMessageId: text("source_message_id"),
  sourceChannelId: text("source_channel_id"),
  assertedByUserId: text("asserted_by_user_id"),
  // What THIS source actually claimed — may differ from the canonical
  // memory's statement once dedup/consolidation has merged multiple sources.
  statement: text("statement").notNull(),
  source: text("source").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("memory_sources_memory_id").on(table.memoryId),
]);

// One-hop relational retrieval (see memory-engine.ts's DefaultMemoryEngine.
// recall) — a small, closed-vocabulary graph edge between two memory
// subjects, e.g. (elara, "owes", thieves-guild). Deliberately NOT a general
// entity/relationship system: predicate is validated at the app layer
// against a fixed vocabulary (see memory-relations.ts), and both ends
// reference subjects the same way `memories` does (subjectType/subjectId),
// not a separate entity table — there's no independent "entity" concept
// here, just an edge between two (subjectType, subjectId) pairs that may or
// may not have memories of their own.
export const memoryRelations = pgTable("memory_relations", {
  channelId: text("channel_id"),
  contextProvenance: jsonb("context_provenance").$type<ContextProvenance | null>(),
  id: uuid("id").primaryKey(),
  guildId: text("guild_id").notNull(),
  fromSubjectType: text("from_subject_type").notNull(),
  fromSubjectId: text("from_subject_id").notNull(),
  predicate: text("predicate").notNull(),
  // "association" (semantic relatedness — feeds the hop-weighted recall
  // boost only) vs "consequence" (directional causal succession — from led
  // to to; additionally rendered as an ordered chain in recall context, not
  // just a ranking nudge). See DefaultMemoryEngine.recall.
  kind: text("kind").notNull().default("association"),
  toSubjectType: text("to_subject_type").notNull(),
  toSubjectId: text("to_subject_id").notNull(),
  // Same semantics as memories.isolationChannelId — a relation asserted in
  // an isolated-channel campaign must not expand recall in a different
  // channel's campaign. Enforced in findRelatedSubjects, not just recorded.
  isolationChannelId: text("isolation_channel_id"),
  // The fact whose extraction produced this relation — provenance, and
  // nullable because a relation created outside consolidation (e.g. a
  // future manual/admin path) may have no single supporting memory.
  supportingMemoryId: uuid("supporting_memory_id").references(() => memories.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("memory_relations_guild_from").on(table.guildId, table.fromSubjectType, table.fromSubjectId),
  index("memory_relations_guild_to").on(table.guildId, table.toSubjectType, table.toSubjectId),
  // One edge per (endpoints, predicate, kind, isolation scope) — repeated
  // extraction of the same relation is a no-op (createRelations inserts
  // with ON CONFLICT DO NOTHING). COALESCE for the same NULL-distinctness
  // reason as memories_identity.
  uniqueIndex("memory_relations_identity").on(
    table.guildId, table.fromSubjectType, table.fromSubjectId, table.predicate, table.kind,
    table.toSubjectType, table.toSubjectId, sql`coalesce(${table.isolationChannelId}, '')`, sql`coalesce(${table.channelId}, '')`,
  ),
]);

// Plan 2 (channel context) — drives both the one-time scan
// (contextScanChannelIds, via lastMessageId as a resumable cursor) and the
// daily consolidation (contextDailyChannelIds, via lastRunAt as an
// once-per-day gate). See channel-summary-scheduler.ts.
export const channelSummaryCheckpoints = pgTable("channel_summary_checkpoints", {
  guildId: text("guild_id").notNull(),
  channelId: text("channel_id").notNull(),
  // Scan's resumability cursor — null means the scan has never run for this
  // channel; non-null with scanCompletedAt still null means a capped run
  // stopped partway and should resume from here next tick. Not used by the
  // daily path.
  lastMessageId: text("last_message_id"),
  // Set once the scan reaches the seed-day boundary (or the channel's
  // start) without hitting the per-tick cap — the channel is then never
  // scheduled again by the scan path, regardless of lastMessageId.
  scanCompletedAt: timestamp("scan_completed_at", { withTimezone: true }),
  // Daily's in-progress resume cursor — non-null means a capped daily batch
  // stopped partway and should resume `before` this id next tick, instead of
  // re-fetching from the newest message.
  dailyCursor: text("daily_cursor"),
  // Lower boundary for the next daily cycle — null means "use now - 24h".
  // Advances to the completion tick's timestamp once a cycle fully reaches
  // its boundary, so downtime longer than a day (or a multi-tick capped
  // run) never silently loses messages between cycles.
  dailyHighWaterMarkAt: timestamp("daily_high_water_mark_at", { withTimezone: true }),
  // Daily's "have I already run today" gate — null means never run.
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  // Surfaced by /settings-memory context-status; cleared on next success.
  lastError: text("last_error"),
  lastErrorCode: text("last_error_code"),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.guildId, table.channelId] }),
]);

// Durable per-author dedicated personal-memory extraction jobs. See
// channel-summary-scheduler.ts: one row per (guildId, channelId, batchId,
// subjectId) rather than doing the extraction inline while summarizing a
// batch, so a member's promotion check survives a process restart, isn't
// lost by an unrelated ingest failure elsewhere in the same batch, and can
// retry with real backoff independently of the channel's own scan/daily
// cursor — which no longer needs to be held back waiting on it.
export const personalMemoryExtractionJobs = pgTable("personal_memory_extraction_jobs", {
  sourceMessages: jsonb("source_messages").$type<readonly { messageId: string; content: string; timestampMs: number }[]>().notNull().default([]),
  guildId: text("guild_id").notNull(),
  channelId: text("channel_id").notNull(),
  batchId: text("batch_id").notNull(),
  subjectId: text("subject_id").notNull(),
  displayName: text("display_name").notNull(),
  content: text("content").notNull(),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull(),
  lastError: text("last_error"),
  // "dead_letter" once attempts exhausts maxPersonalMemoryExtractionAttempts
  // — excluded from dequeueDue, kept (not deleted) so it's visible/countable
  // rather than silently vanishing.
  status: text("status").notNull().default("pending"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.guildId, table.channelId, table.batchId, table.subjectId] }),
  index("personal_memory_extraction_jobs_due").on(table.status, table.nextAttemptAt),
  // Backs deleteTerminalOlderThan's periodic backstop cleanup of aged
  // succeeded/dead_letter tombstones (see the store interface).
  index("personal_memory_extraction_jobs_terminal").on(table.status, table.updatedAt),
]);

// See sqlite-schema.ts's messageReactionWatches for the design rationale.
export const messageReactionWatches = pgTable("message_reaction_watches", {
  messageId: text("message_id").primaryKey(),
  guildId: text("guild_id").notNull(),
  channelId: text("channel_id").notNull(),
  status: text("status").notNull().default("watching"),
  firstReactionAt: timestamp("first_reaction_at", { withTimezone: true }),
  dueAt: timestamp("due_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("message_reaction_watches_due").on(table.status, table.dueAt),
  index("message_reaction_watches_cleanup").on(table.status, table.updatedAt),
]);

export const guildKnowledge = pgTable("guild_knowledge", {
  id: uuid("id").primaryKey(),
  guildId: text("guild_id").notNull(),
  // Null = guild-wide fact, visible from every channel. Set = scoped to one
  // channel/scene — only surfaced when that channel is the current one (see
  // PostgresGuildKnowledgeStore.loadConfirmed). Part of the identity index
  // below so a channel-scoped fact and a guild-wide fact can coexist under
  // the same (subjectType, subjectId, topic, slot).
  channelId: text("channel_id"),
  subjectType: text("subject_type").notNull(),
  subjectId: text("subject_id").notNull(),
  topic: text("topic").notNull(),
  slot: text("slot").notNull(),
  statement: text("statement").notNull(),
  status: text("status").notNull(),
  source: text("source").notNull(),
  assertedByUserIds: jsonb("asserted_by_user_ids").notNull().default([]),
  confirmedByUserIds: jsonb("confirmed_by_user_ids").notNull().default([]),
  // Native pgvector storage — HNSW-indexed below for cosine-distance nearest-
  // neighbor queries. Null until vector recall is enabled and/or this record
  // is re-embedded.
  embedding: vector("embedding", { dimensions: embeddingDimensions }),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex("guild_knowledge_subject_topic_slot").on(
    table.guildId, table.channelId, table.subjectType, table.subjectId, table.topic, table.slot,
  ),
  index("guild_knowledge_embedding_hnsw").using("hnsw", table.embedding.op("vector_cosine_ops")),
]);

// ---------------------------------------------------------------------------
// D&D campaigns (plan §9). The same tables as the SQLite campaign store, with
// the payloads as jsonb. Rows that are read in creation order carry an
// identity "position", the counterpart of SQLite's rowid. Instants are epoch
// milliseconds (bigint, read as numbers: a millisecond timestamp fits a double).
// ---------------------------------------------------------------------------

export const campaignCampaigns = pgTable(
  "campaign_campaigns",
  {
    guildId: text("guild_id").notNull(),
    campaignId: text("campaign_id").notNull(),
    revision: integer("revision").notNull(),
    state: json("state").notNull(),
    ruleset: json("ruleset").notNull(),
    adventure: json("adventure").notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.campaignId] })],
);

export const campaignRecords = pgTable(
  "campaign_records",
  {
    guildId: text("guild_id").notNull(),
    campaignId: text("campaign_id").notNull(),
    position: bigint("position", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    revision: integer("revision").notNull(),
    lifecycle: text("lifecycle").notNull(),
    record: json("record").notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.campaignId] }), index("campaign_records_by_guild").on(table.guildId, table.lifecycle)],
);

export const campaignGuildSettings = pgTable("campaign_guild_settings", {
  guildId: text("guild_id").primaryKey(),
  position: bigint("position", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
  settings: json("settings").notNull(),
});

export const campaignEvents = pgTable(
  "campaign_events",
  {
    guildId: text("guild_id").notNull(),
    campaignId: text("campaign_id").notNull(),
    sequence: integer("sequence").notNull(),
    envelope: json("envelope").notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.campaignId, table.sequence] })],
);

export const campaignProcessedCommands = pgTable(
  "campaign_processed_commands",
  {
    guildId: text("guild_id").notNull(),
    campaignId: text("campaign_id").notNull(),
    commandId: text("command_id").notNull(),
    outcome: json("outcome").notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.campaignId, table.commandId] })],
);

export const campaignOutbox = pgTable(
  "campaign_outbox",
  {
    id: text("id").primaryKey(),
    position: bigint("position", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    guildId: text("guild_id").notNull(),
    campaignId: text("campaign_id").notNull(),
    kind: text("kind").notNull(),
    request: json("request").notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    lastError: text("last_error"),
    notBefore: bigint("not_before", { mode: "number" }).default(0).notNull(),
  },
  (table) => [index("campaign_outbox_pending").on(table.status, table.kind)],
);

export const campaignTimers = pgTable(
  "campaign_timers",
  {
    guildId: text("guild_id").notNull(),
    campaignId: text("campaign_id").notNull(),
    timerId: text("timer_id").notNull(),
    position: bigint("position", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    dueAt: bigint("due_at", { mode: "number" }).notNull(),
    timer: json("timer").notNull(),
    status: text("status").notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.campaignId, table.timerId] }), index("campaign_timers_due").on(table.status, table.dueAt)],
);

export const campaignRolls = pgTable(
  "campaign_rolls",
  {
    guildId: text("guild_id").notNull(),
    campaignId: text("campaign_id").notNull(),
    rollId: text("roll_id").notNull(),
    result: json("result").notNull(),
    rolledAt: bigint("rolled_at", { mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.campaignId, table.rollId] })],
);

export const campaignLibraryCharacters = pgTable(
  "campaign_library_characters",
  {
    id: text("id").primaryKey(),
    position: bigint("position", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    ownerUserId: text("owner_user_id").notNull(),
    character: json("character").notNull(),
  },
  (table) => [index("campaign_library_characters_by_owner").on(table.ownerUserId)],
);

export const campaignLibrarySnapshots = pgTable(
  "campaign_library_snapshots",
  {
    id: text("id").primaryKey(),
    characterId: text("character_id").notNull(),
    revision: integer("revision").notNull(),
    sourceKey: text("source_key").notNull(),
    snapshot: json("snapshot").notNull(),
  },
  (table) => [uniqueIndex("campaign_library_snapshots_by_source").on(table.characterId, table.sourceKey), index("campaign_library_snapshots_by_character").on(table.characterId, table.revision)],
);

export const campaignAdventures = pgTable(
  "campaign_adventures",
  {
    entryKey: text("entry_key").primaryKey(),
    position: bigint("position", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    guildId: text("guild_id").notNull(),
    status: text("status").notNull(),
    adventure: json("adventure").notNull(),
  },
  (table) => [index("campaign_adventures_by_guild").on(table.guildId, table.status)],
);
