import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GuildMember, Message, User } from "discord.js";
import type { ApplicationConfiguration } from "../../src/config/configuration.js";
import type { GuildConfigurationProvider } from "../../src/config/guild-configuration-provider.js";
import { SocialChatEligibility } from "../../src/infrastructure/discord/behaviors/social-chat-eligibility.js";
import { ChatTurnSupport } from "../../src/infrastructure/discord/behaviors/chat-turn-support.js";
import { GuardedConversationContext } from "../../src/application/chat/guarded-conversation-context.js";
import { classifySimpleTurn } from "../../src/application/chat/simple-exchange.js";
import { createSqliteDatabaseConnection } from "../../src/infrastructure/database/sqlite-database.js";
import { SqliteMemoryRepository } from "../../src/infrastructure/persistence/sqlite-memory-repository.js";
import { SqliteMessageOriginStore } from "../../src/infrastructure/persistence/sqlite-message-origin-store.js";
import type { MessageOriginStore } from "../../src/application/chat/message-origin-store.js";
import { productionProvenance } from "../helpers/production-provenance.js";
import { SqliteMessageRevocationStore } from "../../src/infrastructure/persistence/sqlite-message-revocation-store.js";
import { freshProfile } from "../helpers/settings-fixtures.js";
import { captureDiagnosticLogger } from "../helpers/diagnostic-logger.js";

const close: (() => void)[] = [];
afterEach(() => close.splice(0).forEach((cleanup) => cleanup()));
function fixture(warm: boolean): {
  support: ChatTurnSupport; current: Message; old: Message; repository: SqliteMemoryRepository;
  messages: Map<string, Message>; origins: MessageOriginStore; client: EventEmitter; profile: ReturnType<typeof freshProfile>; policy: SocialChatEligibility; members: Map<string, GuildMember>; fetchMember: ReturnType<typeof vi.fn>;
  records: ReturnType<typeof captureDiagnosticLogger>["records"]; revocations: SqliteMessageRevocationStore;
} {
  const connection = createSqliteDatabaseConnection(mkdtempSync(join(tmpdir(), "guarded-discord-"))); close.push(() => connection.close());
  const repository = new SqliteMemoryRepository(connection.database);
  // Production's wiring: a reply recorded with its inputs is published to the graph, which admits it later.
  const provenance = productionProvenance(connection.database, new SqliteMessageOriginStore(connection.database)); const origins = provenance.origins;
  const profile = freshProfile(); profile.features.chatbot = true; profile.features.channelHistory = true; profile.channels.chatbot = new Set(["channel"]); profile.roles.chatbot = new Set(["chat-role"]);
  const policy = new SocialChatEligibility({ ownerUserIds: new Set() } as unknown as ApplicationConfiguration,
    { find: () => profile } as unknown as GuildConfigurationProvider, origins, null);
  policy.bindProvenanceGate(provenance.gate);
  policy.bindGuardedForgetPolicy((message) => repository.isSourceForgotten({ guildId: profile.guildId, subjectId: message.author.id,
    topic: "*", slot: `source:${message.id}`, channelId: message.channelId, sourceTimestampMs: message.createdTimestamp }), undefined,
  (guildId, channelId, sources) => repository.sourcesForgotten(sources.map((item) => ({
    guildId, subjectId: item.authorId, topic: "*", slot: `source:${item.messageId}`, channelId, sourceTimestampMs: item.timestampMs }))));
  const members = new Map<string, GuildMember>(); const messages = new Map<string, Message>();
  const fetchMember = vi.fn((input: { user: string }) => {
    const member = members.get(input.user) ?? null;
    if (member) current.guild!.members.cache.set(input.user, member);
    return Promise.resolve(member);
  });
  const client = Object.assign(new EventEmitter(), { user: { id: "bot" }, isReady: (): boolean => true });
  const guild = { id: profile.guildId, members: { me: {} as GuildMember, cache: members, fetch: fetchMember } };
  const channel = { permissionsFor: (): { has: () => boolean } => ({ has: (): boolean => true }), messages: { cache: new Map(), fetch: vi.fn((input: { message?: string; before?: string }) => {
    if (input.message) return Promise.resolve(messages.get(input.message) ?? null);
    const before = input.before ? messages.get(input.before)?.createdTimestamp ?? Infinity : Infinity;
    return Promise.resolve(new Map([...messages].filter(([, message]) => message.createdTimestamp < before).reverse()));
  }) } };
  const message = (id: string, authorId: string, createdTimestamp: number, content: string): Message => {
    const user = { id: authorId, username: authorId, displayName: authorId, globalName: null, bot: false } as User;
    const member = { user, id: authorId, displayName: authorId, nickname: null, guild, roles: { cache: new Map([["chat-role", { id: "chat-role", name: "Chat" }]]) } } as unknown as GuildMember;
    members.set(authorId, member);
    const result = { id, guildId: profile.guildId, channelId: "channel", guild, channel, author: user, member: warm ? member : null,
      createdTimestamp, content, inGuild: () => true, client, attachments: new Map(), mentions: { users: new Map() } } as unknown as Message;
    messages.set(id, result); return result;
  };
  const old = message("old", "bob", 1000, "SECRET_OLD_SOURCE"); const current = message("current", "alice", 10_000_000, "@bot");
  const { logger, records } = captureDiagnosticLogger(); const support = new ChatTurnSupport(logger, policy, origins);
  return { support, policy, current, old, repository, members, fetchMember, records, client, profile, messages, origins, revocations: new SqliteMessageRevocationStore(connection.database) };
}

describe("Discord context guard", () => {
  // A3: the audit's reproduction. After a delete is revoked, an earlier reply that cites the deleted
  // message is not reused, and its citation stays out of the next proof.
  it("stops reusing an earlier reply once a message it cites is revoked, and only in that channel", async () => {
    const { support, current, old, policy, profile, repository, messages, origins, revocations } = fixture(true);
    policy.bindGuardedForgetPolicy(() => Promise.resolve(false), undefined, (guildId, channelId, sources) => repository.sourcesForgotten(sources.map((item) => ({
      guildId, subjectId: item.authorId, topic: "*", slot: `source:${item.messageId}`, channelId, sourceTimestampMs: item.timestampMs }))));
    policy.bindRevocations(revocations);
    const prior = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    const bot = { ...old, id: "derived", content: "DERIVED", createdTimestamp: 2000, author: { ...old.author, id: "bot", bot: true }, reference: null } as Message;
    messages.set(bot.id, bot);
    await origins.record({ guildId: profile.guildId, channelId: "channel", messageId: bot.id, origin: "chat", sourceMessageId: current.id,
      contextProvenance: prior.provenance(bot.content), createdAt: bot.createdTimestamp }, prior.graphInputs());
    messages.delete(old.id);
    const open = async (): Promise<GuardedConversationContext> => GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    // The same message ID revoked in another channel changes nothing here.
    await revocations.revoke({ guildId: profile.guildId, channelId: "elsewhere", messageIds: [old.id], revokedAt: 3000 });
    const unaffected = await open();
    expect(unaffected.history.map((event) => event.messageId)).toContain("derived");
    await revocations.revoke({ guildId: profile.guildId, channelId: "channel", messageIds: [old.id], revokedAt: 3000 });
    // The lease opened before the revocation holds a warm snapshot; its next effect is still refused.
    expect(await unaffected.validate("effect")).toBe(false);
    const next = await open();
    expect(next.history.map((event) => event.messageId)).not.toContain("derived");
    expect(next.provenance("answer")?.dependencies.map((dependency) => dependency.messageId) ?? []).not.toContain(old.id);
  });
  it("stops reusing a revoked bot reply that Discord still returns", async () => {
    const { support, current, old, profile, messages, origins, revocations, policy } = fixture(true);
    policy.bindRevocations(revocations);
    const prior = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    const bot = { ...old, id: "answer", content: "ANSWER", createdTimestamp: 2000, author: { ...old.author, id: "bot", bot: true }, reference: null } as Message;
    messages.set(bot.id, bot);
    await origins.record({ guildId: profile.guildId, channelId: "channel", messageId: bot.id, origin: "chat", sourceMessageId: current.id,
      contextProvenance: prior.provenance(bot.content), createdAt: bot.createdTimestamp }, prior.graphInputs());
    await revocations.revoke({ guildId: profile.guildId, channelId: "channel", messageIds: [bot.id], revokedAt: 3000 });
    const next = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    expect(next.history.map((event) => event.messageId)).toEqual(["old"]);
  });
  it.each(["channel_access", "chat_disabled"] as const)("blocks delivery authority after %s is revoked", async (kind) => {
    const { support, current, profile, client } = fixture(true);
    const context = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    if (kind === "chat_disabled") profile.features.chatbot = false;
    else Object.assign(current.channel, { permissionsFor: () => ({ has: (): boolean => false }) });
    client.emit("channelUpdate", {}, { guildId: profile.guildId });
    expect(await context.validate("effect")).toBe(false);
  });
  it("resolves uncached exclusion-role membership once per author and shares it across phases", async () => {
    const { support, current, profile, fetchMember } = fixture(false);
    profile.chat.contextOptOutRoleIds = ["private-role"];
    Object.assign(current.guild!.members, { cache: new Map() });
    const context = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    expect(fetchMember).toHaveBeenCalledTimes(2);
    await context.participants(["bob"]); await context.images(2); await context.sessions([]);
    for (let index = 0; index < 20; index++) expect(await context.validate()).toBe(true);
    expect(fetchMember).toHaveBeenCalledTimes(2);
  });
  it("recognises an open exchange after an optional reply sent without a Discord reply link", async () => {
    const { support, current, old, profile, messages, origins } = fixture(true);
    const prior = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    const bot = { ...old, id: "answer", content: "sure", createdTimestamp: current.createdTimestamp + 50, author: { ...old.author, id: "bot", bot: true }, reference: null } as Message;
    messages.set(bot.id, bot);
    await origins.record({ guildId: profile.guildId, channelId: "channel", messageId: bot.id, origin: "chat", sourceMessageId: current.id,
      contextProvenance: prior.provenance(bot.content), createdAt: bot.createdTimestamp }, prior.graphInputs());
    const later = { ...current, id: "later", content: "and tomorrow?", createdTimestamp: current.createdTimestamp + 100 } as Message; messages.set(later.id, later);
    const next = await GuardedConversationContext.open(support.createContextPort(later), { count: 40, budget: 12000, burstIds: [] });
    expect(next.history.find((event) => event.messageId === bot.id)).toMatchObject({ replyToMessageId: current.id, replyToAuthorId: current.author.id });
    expect(classifySimpleTurn({ events: next.history, current: next.current, botId: "bot", startedAt: 0, recentMessages: 10 })).toMatchObject({ kind: "followup", basis: "open_exchange", anchorMessageId: bot.id });
  });
  it.each(["user", "role"] as const)("excludes %s opt-outs from both literal messages and derived bot context", async (kind) => {
    const { support, current, old, profile, members, messages, origins } = fixture(true);
    const prior = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    const bot = { ...old, id: "derived", content: "DERIVED_SECRET", createdTimestamp: 2000, author: { ...old.author, id: "bot", bot: true }, reference: null } as Message;
    messages.set(bot.id, bot);
    await origins.record({ guildId: profile.guildId, channelId: "channel", messageId: bot.id, origin: "chat", sourceMessageId: current.id,
      contextProvenance: prior.provenance(bot.content), createdAt: bot.createdTimestamp }, prior.graphInputs());
    if (kind === "user") profile.chat.contextOptOutUserIds = ["bob"];
    else { profile.chat.contextOptOutRoleIds = ["private-role"]; members.get("bob")!.roles.cache.set("private-role", { id: "private-role", name: "Private" } as never); }
    const next = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    expect(JSON.stringify(next.history)).not.toContain("SECRET");
    expect(next.history.map((event) => event.messageId)).not.toContain("old");
    expect(next.history.map((event) => event.messageId)).not.toContain("derived");
  });
  it("checks what an earlier bot reply cites against forget and opt-out records, without fetching those messages again", async () => {
    const { support, current, old, policy, profile, repository, messages, origins } = fixture(true);
    policy.bindGuardedForgetPolicy(() => Promise.resolve(false), undefined, (guildId, channelId, sources) => repository.sourcesForgotten(sources.map((item) => ({
      guildId, subjectId: item.authorId, topic: "*", slot: `source:${item.messageId}`, channelId, sourceTimestampMs: item.timestampMs }))));
    const prior = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    const bot = { ...old, id: "derived", content: "DERIVED", createdTimestamp: 2000, author: { ...old.author, id: "bot", bot: true }, reference: null } as Message;
    messages.set(bot.id, bot);
    await origins.record({ guildId: profile.guildId, channelId: "channel", messageId: bot.id, origin: "chat", sourceMessageId: current.id,
      contextProvenance: prior.provenance(bot.content), createdAt: bot.createdTimestamp }, prior.graphInputs());
    expect(prior.provenance(bot.content)?.dependencies.map((dependency) => dependency.messageId)).toContain("old");
    // The cited message is deleted from Discord; the reply that used it stays usable.
    messages.delete("old");
    const fetch = vi.mocked((current.channel as unknown as { messages: { fetch: (input: unknown) => unknown } }).messages).fetch; fetch.mockClear();
    const next = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    expect(next.history.map((event) => event.messageId)).toContain("derived");
    expect(fetch).not.toHaveBeenCalledWith(expect.objectContaining({ message: "old" }));
    // The reply is one input; what it cites is reached through the graph, not copied into the new proof.
    const again = next.provenance("again");
    expect(again?.dependencies.map((dependency) => dependency.messageId)).toContain("derived");
    expect(again?.dependencies.map((dependency) => dependency.messageId)).not.toContain("old");
    // Forgetting the cited message, or its author opting out, removes the reply from context.
    await repository.recordForgetCutoff({ guildId: profile.guildId, subjectId: "bob", topic: "*", slot: "source:old", scopeKey: "*", cutoff: 5000 });
    const forgotten = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    expect(forgotten.history.map((event) => event.messageId)).not.toContain("derived");
    await repository.recordForgetCutoff({ guildId: profile.guildId, subjectId: "bob", topic: "*", slot: "source:old", scopeKey: "*", cutoff: 0 });
    profile.chat.contextOptOutUserIds = ["bob"];
    const optedOut = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    expect(optedOut.history.map((event) => event.messageId)).not.toContain("derived");
  });
  it("links an optional bot reply sent without a Discord reference to the message it answered", async () => {
    const { support, current, old, profile, messages, origins } = fixture(true);
    const prior = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    const bot = { ...old, id: "joined", content: "same here", createdTimestamp: 2000, author: { ...old.author, id: "bot", bot: true }, reference: null } as Message;
    messages.set(bot.id, bot);
    await origins.record({ guildId: profile.guildId, channelId: "channel", messageId: bot.id, origin: "chat", sourceMessageId: old.id,
      contextProvenance: prior.provenance(bot.content), createdAt: bot.createdTimestamp }, prior.graphInputs());
    const next = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    expect(next.history.find((event) => event.messageId === "joined")).toMatchObject({ replyToMessageId: "old", replyToAuthorId: "bob" });
  });
  it.each([false, true])("uses cached channel membership without REST lookups when role exclusions are absent, warm message cache=%s", async (warm) => {
    const { support, current, fetchMember } = fixture(warm);
    const context = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    expect(context.history.map((event) => event.messageId)).toEqual(["old"]);
    expect(fetchMember).not.toHaveBeenCalled();
  });
  it("honors persistent forgetting on revalidation and on a newly created lease", async () => {
    const { support, current, repository, old, records } = fixture(false);
    const context = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    await repository.recordForgetCutoff({ guildId: old.guildId!, subjectId: old.author.id, topic: "*", slot: "*", scopeKey: "*", cutoff: 2000 });
    expect(await context.validate("effect")).toBe(false);
    const later = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    expect(later.history).toEqual([]);
    expect(JSON.stringify(records)).not.toContain("SECRET");
    expect(records.some((record) => record.reason === "source_forgotten")).toBe(true);
  });
  it("invalidates collected context when a member gains an explicit opt-out role", async () => {
    const { support, current, members, profile, client } = fixture(true);
    profile.chat.contextOptOutRoleIds = ["private-role"];
    const context = await GuardedConversationContext.open(support.createContextPort(current), { count: 40, budget: 12000, burstIds: [] });
    members.get("bob")!.roles.cache.set("private-role", { id: "private-role", name: "private-role" } as never);
    client.emit("guildMemberUpdate", {}, { guild: { id: profile.guildId } });
    expect(await context.validate()).toBe(false);
  });
});
