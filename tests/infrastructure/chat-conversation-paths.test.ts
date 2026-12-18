import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Collection, type Client, type GuildMember, type Message } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BehaviorDispatcher } from "../../src/application/behaviors/behavior-dispatcher.js";
import { BehaviorRegistry } from "../../src/application/behaviors/behavior-registry.js";
import { BehaviorEvent } from "../../src/application/behaviors/behavior.js";
import { CharacterRuntime } from "../../src/application/chat/character-runtime.js";
import { ChatConversationService } from "../../src/application/chat/chat-conversation-service.js";
import { GuardedConversationContext } from "../../src/application/chat/guarded-conversation-context.js";
import type { ChatRequest, ChatResponse } from "../../src/application/chat/chat-provider.js";
import type { PersonaSource } from "../../src/application/chat/persona-source.js";
import { createGuardedMemoryEngine } from "../../src/application/context/guarded-memory-gateway.js";
import { DefaultMemoryEngine } from "../../src/application/memory/memory-engine.js";
import { guardModelTransport } from "../../src/application/context/guarded-model-transport.js";
import type { ApplicationConfiguration } from "../../src/config/configuration.js";
import { AmbientChatBehavior } from "../../src/infrastructure/discord/behaviors/ambient-chat-behavior.js";
import { MentionChatBehavior } from "../../src/infrastructure/discord/behaviors/mention-chat-behavior.js";
import { ProactiveChatBehavior } from "../../src/infrastructure/discord/behaviors/proactive-chat-behavior.js";
import { ReactionReplyScheduler } from "../../src/infrastructure/discord/behaviors/reaction-reply-scheduler.js";
import { SocialChatEligibility } from "../../src/infrastructure/discord/behaviors/social-chat-eligibility.js";
import { ChatTurnSupport } from "../../src/infrastructure/discord/behaviors/chat-turn-support.js";
import { SqliteChatStateStore } from "../../src/infrastructure/persistence/sqlite-chat-state-store.js";
import { SqliteMemoryRepository } from "../../src/infrastructure/persistence/sqlite-memory-repository.js";
import { SqliteMessageOriginStore } from "../../src/infrastructure/persistence/sqlite-message-origin-store.js";
import type { MessageOriginStore } from "../../src/application/chat/message-origin-store.js";
import { productionProvenance, type ProductionProvenance } from "../helpers/production-provenance.js";
import { SqliteMessageReactionWatchStore } from "../../src/infrastructure/persistence/sqlite-message-reaction-watch-store.js";
import { createSqliteDatabaseConnection } from "../../src/infrastructure/database/sqlite-database.js";
import { decisionResponse } from "../helpers/conversation-decision-fixtures.js";
import { contextualProposal } from "../helpers/contextual-decision-fixtures.js";
import { captureDiagnosticLogger } from "../helpers/diagnostic-logger.js";
import { freshDocument, guildId, memoryProvider } from "../helpers/settings-fixtures.js";

const channelId = "500000000000000001"; const botId = "700000000000000001"; const actorId = "800000000000000001";
const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1792526400000); });
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });
type Mode = "mention" | "reply" | "ping" | "name" | "followup" | "group" | "reaction";

// Only Discord transport and structured providers are simulated. Dispatch,
// adapters, access, profile parsing, provenance, lease, runtime, policy,
// scheduler, delivery support and persistence are the production components.
async function setup(mode: Mode, behavior: "reply" | "react" | "failed" | "invalid_generation" | "revoked" | "shadow" = "reply", actorCount = 1, historyEnabled = true): Promise<{
  seedAnswer: (question: Message, text: string) => Promise<void>;
  execute: (event?: Message) => Promise<void>; records: Record<string, unknown>[];
  decision: ReturnType<typeof vi.fn<(prompt: string) => Promise<unknown>>>;
  reply: ReturnType<typeof vi.fn<(request: ChatRequest) => Promise<ChatResponse>>>;
  sent: { target: string | null; content: string }[]; reacted: string[]; source: Message;
  addMessage: (id: string, content: string, authorId?: string, at?: number, replyTo?: string) => Message; members: Map<string, GuildMember>;
  origins: MessageOriginStore; graph: ProductionProvenance["graph"]; state: SqliteChatStateStore; fetch: ReturnType<typeof vi.fn>; profiles: ReturnType<typeof memoryProvider>;
  client: EventEmitter; service: ChatConversationService;
}> {
  const connection = createSqliteDatabaseConnection(mkdtempSync(join(tmpdir(), "adapter-paths-")));
  const repository = new SqliteMemoryRepository(connection.database);
  const provenance = productionProvenance(connection.database, new SqliteMessageOriginStore(connection.database)); const origins = provenance.origins;
  const watches = new SqliteMessageReactionWatchStore(connection.database); const state = new SqliteChatStateStore(connection.database);
  const document = freshDocument(); document.branding.displayName = "MapleBell";
  Object.assign(document.features, { chatbot: true, channelHistory: historyEnabled, ambientReplies: true, reactionReplies: true, historyReactions: true, music: false });
  document.chat.contextOptOutRoleIds = ["900000000000000003"];
  document.roles.chatbot = [guildId]; document.roles.restricted = ["900000000000000002"];
  document.channels.chatbot = [channelId]; document.chat.toolCallingEnabled = false; document.chat.webSearchMode = "off";
  document.chat.participation.continuationEnabled = true; document.chat.participation.spontaneousEnabled = true;
  document.chat.participation.spontaneousChannelIds = [channelId];
  document.chat.participation.messagesPerDecision = 1;
  document.chat.participation.shadowMode = behavior === "shadow";
  const profiles = memoryProvider(document);
  const config = { ownerUserIds: new Set<string>(), chat: null, chatDelivery: { maxGeneratedImageAggregateBytes: 1000000 } } as unknown as ApplicationConfiguration;
  const { logger, records } = captureDiagnosticLogger();
  const eligibility = new SocialChatEligibility(config, profiles, origins, null); provenance.bind(eligibility);
  const members = new Map<string, GuildMember>();
  const messages = new Collection<string, Message>(); const sent: { target: string | null; content: string }[] = []; const reacted: string[] = [];
  const client = Object.assign(new EventEmitter(), { user: { id: botId }, isReady: (): boolean => true });
  const guild = { id: guildId, members: { me: {} as GuildMember, cache: members, fetch: vi.fn((value: string | { user: string }) => Promise.resolve(members.get(typeof value === "string" ? value : value.user) ?? null)) } };
  const fetch = vi.fn((value: string | { message?: string; before?: string; after?: string; limit?: number }) => {
    if (typeof value === "string" || value.message) return Promise.resolve(messages.get(typeof value === "string" ? value : value.message!) ?? null);
    const before = value.before ? messages.get(value.before)?.createdTimestamp ?? Infinity : Infinity;
    const after = value.after ? messages.get(value.after)?.createdTimestamp ?? -Infinity : -Infinity;
    return Promise.resolve(new Collection([...messages].filter(([, item]) => item.createdTimestamp < before && item.createdTimestamp > after)
      .sort((a, b) => b[1].createdTimestamp - a[1].createdTimestamp).slice(0, value.limit ?? 100)));
  });
  const channel = { permissionsFor: (): { has: () => boolean } => ({ has: (): boolean => true }), id: channelId, guildId, nsfw: false, isThread: (): boolean => false, isTextBased: (): boolean => true, isDMBased: (): boolean => false,
    messages: { cache: new Collection<string, Message>(), fetch }, sendTyping: (): Promise<void> => Promise.resolve(),
    send: (payload: { content: string }): Promise<Message> => {
      sent.push({ target: null, content: payload.content });
      return Promise.resolve(makeMessage(`delivered-${sent.length}`, payload.content, botId, Date.now()));
    } };
  const makeMessage = (id: string, content: string, authorId = actorId, at = Date.now(), replyTo?: string): Message => {
    const user = { id: authorId, username: authorId, displayName: authorId, bot: authorId === botId, send: (): Promise<void> => Promise.resolve() };
    if (!members.has(authorId)) members.set(authorId, { id: authorId, user, displayName: authorId, guild, nickname: null,
      roles: { cache: new Collection() }, permissions: { has: () => false } } as unknown as GuildMember);
    const mentions = new Collection(content.includes(`<@${botId}>`) ? [[botId, { ...user, id: botId, bot: true }]] : []);
    const message = { id, content, guildId, channelId, guild, channel, client, createdTimestamp: at,
      author: user, member: members.get(authorId), inGuild: () => true, attachments: new Collection(),
      reference: replyTo ? { messageId: replyTo, channelId } : null, mentions: { users: mentions, members: new Collection(), repliedUser: null },
      reactions: { cache: new Collection() }, react: (emoji: string) => { reacted.push(`${id}:${emoji}`); return Promise.resolve(); },
      reply: (payload: { content: string }) => {
        sent.push({ target: id, content: payload.content });
        return Promise.resolve(makeMessage(`delivered-${sent.length}`, payload.content, botId, Date.now(), id));
      },
    } as unknown as Message;
    messages.set(id, message); return message;
  };
  const support = new ChatTurnSupport(logger, eligibility, origins);
  const gap = 16 * 60000;
  const original = makeMessage("question", "Please check the second test option.", actorId, Date.now() - gap);
  const previous = await GuardedConversationContext.open(support.createContextPort(original), { count: 40, budget: 12000, burstIds: [] });
  const bot = makeMessage("answer", "Would you like the first or second option?", botId, Date.now() - gap + 1000, original.id);
  await origins.record({ messageId: bot.id, guildId, channelId, origin: "chat", sourceMessageId: original.id, createdAt: bot.createdTimestamp,
    contextProvenance: previous.provenance(bot.content) }, previous.graphInputs());
  const denied = makeMessage("private", "PRIVATE_SOURCE_TEXT", "denied", Date.now() - 500);
  members.get(denied.author.id)!.roles.cache.set("900000000000000003", { id: "900000000000000003", name: "900000000000000003" } as never);
  if (mode === "ping") makeMessage("pending", "Please explain the second option details.", actorId, Date.now() - 250);
  const text = mode === "mention" ? `<@${botId}> Please check the second option.` : mode === "ping" ? `<@${botId}>` :
    mode === "name" ? "MapleBell, please check the second option." : mode === "group" ? "The new pottery glaze is here. Anyone tried it?" : "The second one";
  const source = mode === "reaction" ? bot : makeMessage("current", text, actorId, Date.now(), mode === "reply" ? bot.id : undefined);
  if (mode === "reaction") {
    const actors = [actorId];
    for (let index = 1; index < actorCount; index++) { const id = `reactor-${index}`; actors.push(id); makeMessage(`reactor-source-${index}`, "hello", id, Date.now() - 250); }
    source.reactions.cache.set("👍", { emoji: { id: null, name: "👍" },
      users: { fetch: () => Promise.resolve(new Collection(actors.map((id) => [id, members.get(id)!.user]))) } } as never);
  }
  const decision = vi.fn((prompt: string) => {
    expect(prompt).not.toContain("PRIVATE_SOURCE_TEXT");
    if (behavior === "failed") return Promise.reject(new Error("Synthetic provider failure"));
    const reaction = mode === "reaction"; const target = reaction ? bot.id : source.id;
    return Promise.resolve(contextualProposal({
      relationship: reaction || mode === "group" ? "group" : "followup", referent: mode === "group" ? "self_contained" : "context_linked",
      intent: behavior === "react" ? "social" : reaction || mode === "group" ? "contribute" : "answer",
      action: behavior === "react" ? "react" : "reply", reaction: behavior === "react" ? "👍" : null,
      linkKey: reaction ? "reaction" : mode === "group" ? null : "speaker_1", recipientEvidence: [target],
      ...(behavior === "react" ? { contribution: null } : {}),
    }));
  });
  const reply = vi.fn((request: ChatRequest) => {
    expect(JSON.stringify(request.channelHistory)).not.toContain("PRIVATE_SOURCE_TEXT");
    if (mode === "ping" && historyEnabled) expect(request.channelHistory.some((event) => event.messageId === "pending")).toBe(true);
    expect(request.contextLease).toBeDefined();
    if (decision.mock.calls.length) {
      const projection = JSON.parse(decision.mock.calls[0]![0].split("Data: ")[1]!) as { events: { evidenceKey: string; content: string }[] };
      const generation = [...request.channelHistory, ...request.replyChain, ...(request.currentBurst ?? [])];
      for (const event of projection.events) expect(generation.find((source) => source.messageId === event.evidenceKey)?.content).toBe(event.content);
    }
    if (behavior === "revoked") { members.get(actorId)!.roles.cache.set("900000000000000002", { id: "900000000000000002", name: "900000000000000002" } as never); client.emit("guildMemberUpdate", {}, { guild }); }
    return Promise.resolve(decisionResponse({ text: "The second option is ready for testing.", responseIntent: "answer", ambientAction: "reply",
      ...(behavior === "invalid_generation" ? { referentSourceIds: ["private"], reactionEmoji: "👍", historyReactions: [{ messageId: "private", emoji: "👍" }] } : {}) }));
  });
  const provider = guardModelTransport({ reply, generateCharacterData: decision }, logger);
  const runtime = new CharacterRuntime(profiles, repository, null, provider, provider, null, Date.now, logger);
  const memory = createGuardedMemoryEngine(repository, null, null, undefined, null, null, null, () => true);
  const service = new ChatConversationService(provider, state, memory, undefined, undefined, undefined, null, null, null, logger, null, null, null, null, runtime);
  const persona: PersonaSource = { resolve: () => Promise.resolve({ personality: "A fictional test bot", personaDrift: null, examplePool: [], loreChunks: [], personalitySourceHash: "test" }) };
  const ambient = new AmbientChatBehavior(() => botId, config, profiles, service, persona, logger, watches, null, eligibility, origins);
  const proactive = new ProactiveChatBehavior(() => botId, profiles, service, eligibility, ambient, logger);
  const registry = new BehaviorRegistry();
  registry.register(new MentionChatBehavior(() => botId, config, profiles, service, persona, logger, watches, null, eligibility, origins));
  registry.register(ambient); registry.register(proactive);
  const dispatcher = new BehaviorDispatcher(registry, logger);
  cleanups.push(async () => { service.stopScheduling(); await service.drain(); runtime.stop(); connection.close(); });
  const execute = async (event = source): Promise<void> => {
    if (mode === "reaction") {
      await watches.register({ guildId, channelId, messageId: bot.id }, Date.now() - 2000);
      await watches.armOnFirstReaction(bot.id, Date.now() - 1000, 1000);
      const client = { user: { id: botId }, channels: { fetch: () => Promise.resolve(channel) } } as unknown as Client;
      await new ReactionReplyScheduler(client, watches, profiles, service, persona, logger, config, null, eligibility, origins).checkNow(Date.now());
    } else {
      await dispatcher.dispatch(BehaviorEvent.MessageCreated, event);
      await vi.advanceTimersByTimeAsync(16000); await service.drain();
    }
  };
  const seedAnswer = async (question: Message, text: string): Promise<void> => {
    const prior = await GuardedConversationContext.open(support.createContextPort(question), { count: 0, budget: 0, burstIds: [] });
    const answer = makeMessage("other-answer", text, botId, question.createdTimestamp + 1000, question.id);
    await origins.record({ messageId: answer.id, guildId, channelId, origin: "chat", sourceMessageId: question.id,
      createdAt: answer.createdTimestamp, contextProvenance: prior.provenance(text) }, prior.graphInputs());
  };
  return { seedAnswer, execute, records, decision, reply, sent, reacted, source, origins, graph: provenance.graph, state, fetch, profiles, addMessage: makeMessage, members, client, service };
}

describe("production Discord adapter to effect paths", () => {
  it.each([
    "別插話", "我沒問你啦", "又沒問你", "欸，我又沒有問你啊！", "請不要再插嘴了。",
    "我不是問你 我在問 <@222>", "我不是問你，我在問 <@222>", "我不是問你我是問他", "我不是問你啦是在問她",
    "我不是問你 我是問小麥", "我不是問你我是問阿明", "不是問你 我在問 Alex", "我不是問你我是問Sam",
    "我不是問你的", "不是在問你😂", "我 沒有 問 妳 的 啦～🙃！", "不是問你<@!222>", "不是問你啊👍🏽",
  ])("disengages on a direct rejection after an interruption: %s", async (text) => {
    const f = await setup("reply");
    await f.seedAnswer(f.addMessage("tag", "<@222> 我有兩張展覽票", actorId, Date.now() - 3000), "我也想去看展！");
    const recall = vi.spyOn(DefaultMemoryEngine.prototype, "recall");
    const commit = vi.spyOn(f.state, "commitSuccessfulExchange");
    await f.execute(f.addMessage("current", text, actorId, Date.now(), "other-answer"));
    expect.soft(recall).not.toHaveBeenCalled();
    expect.soft(f.decision).not.toHaveBeenCalled();
    expect.soft(commit).not.toHaveBeenCalled();
    expect.soft(f.service.hasRecentConversation(guildId, channelId, actorId, botId, 20)).toBe(false);
    expect(f.reply).not.toHaveBeenCalled();
    expect(f.sent).toEqual([]);
    expect((await f.state.load(guildId, actorId, channelId, Date.now())).exchanges).toEqual([]);
    await f.execute(f.addMessage("renewed", `<@${botId}> 現在換你，你怎麼看？`));
    expect(f.sent.map((entry) => entry.target)).toEqual(["renewed"]);
  });
  it.each([`我不是問你我是問<@${botId}>，怎麼看？`, "請翻譯「我不是問你我是問他」", "我不是問你的意見嗎？",
    "我不是問你 我是問怎麼拿到第二張票？", "我不是問你問題的原因，我是問你怎麼解決？", "我不是問你我是問你剛才說的第二個選項是什麼？", "我沒問你之前可以先看資料嗎？",
    "我不是沒有在問你啊", "我不是問你，現在換你說說看", "請翻譯「我沒問你啦」", "請幫我翻譯別插話", "我不是沒問你，是你沒回答", "我不是叫你別插話，你怎麼看？", "剛才沒問你，現在想問你怎麼看？"])("keeps explicit asks distinct from rejection: %s", async (text) => {
    const f = await setup("reply");
    await f.execute(f.addMessage("current", text, actorId, Date.now(), "answer"));
    expect(f.sent.map((entry) => entry.target)).toEqual(["current"]);
  });
  it.each([["我也不知道誰要賞花", false], ["他問誰要一起賞花？", false], ["他說「誰要一起賞花？」", false], ["誰要一起賞花？", true],
    ["今晚讀詩，有人想來嗎？", true], ["I wonder if anyone wants to join", false], ["Anyone interested in joining?", true]] as const)(
    "requires a real invitation after disengagement: %s", async (text, open) => {
      const f = await setup("group");
      f.addMessage("rejection", "別插嘴", actorId, Date.now() - 2000);
      await f.execute(f.addMessage("current", text));
      expect(f.decision).toHaveBeenCalledTimes(open ? 1 : 0);
      expect(f.sent.map((entry) => entry.target)).toEqual(open ? [null] : []);
    });
  describe.each([false, true])("reply origin with cached author=%s", (cached) => {
    it.each(["tool", "typed", "human", "chat"] as const)("routes %s by the scoped origin", async (kind) => {
      const f = await setup(kind === "typed" ? "mention" : kind === "chat" ? "reply" : "name");
      const panel = kind === "tool" || kind === "typed";
      const target = panel ? f.addMessage("panel", "tool panel", botId, Date.now() - 2000) :
        kind === "human" ? f.addMessage("human", "分享", "222", Date.now() - 2000) : null;
      if (panel) await f.origins.record({ guildId, channelId, messageId: "panel", origin: "tool", sourceMessageId: null, createdAt: Date.now() - 2000 });
      const text = kind === "typed" ? `<@${botId}> 你怎麼看？` : kind === "chat" ? "那下一步呢？" : "MapleBell，你怎麼看？";
      const current = f.addMessage("current", text, actorId, Date.now(), target?.id ?? "answer");
      if (cached) {
        const referenced = target ?? await current.channel.messages.fetch("answer");
        if (!referenced.inGuild()) throw new Error("Expected a guild message");
        current.channel.messages.cache.set(referenced.id, referenced);
      }
      await f.execute(current);
      expect(f.reply).toHaveBeenCalledTimes(kind === "tool" ? 0 : 1);
      expect(f.sent.map((entry) => entry.target)).toEqual(kind === "tool" ? [] : ["current"]);
      expect((await f.state.load(guildId, actorId, channelId, Date.now())).exchanges).toHaveLength(kind === "tool" ? 0 : 1);
    });
  });

  it.each(["name", "mention"] as const)("answers a clear %s despite a human reference or a quoted correction", async (mode) => {
    const f = await setup(mode);
    f.addMessage("human", "整理好了", "222", Date.now() - 1000);
    const text = mode === "name" ? "MapleBell，你怎麼看？" : `<@${botId}> 請翻譯「不要插話」`;
    await f.execute(f.addMessage("current", text, actorId, Date.now(), mode === "name" ? "human" : undefined));
    expect(f.sent.map((item) => item.target)).toEqual(["current"]);
    expect(f.reply.mock.calls[0]![0].message).toBe(text);
    if (mode === "name") expect(f.reply.mock.calls[0]![0].replyChain.at(-1)?.messageId).toBe("human");
  });
  it.each(["別插嘴", "<@222> 來看展嗎？"] as const)("respects the speaker's boundary through unrelated chatter after %s", async (prior) => {
    const f = await setup("group");
    f.addMessage("prior", prior, actorId, Date.now() - 25000);
    for (let i = 0; i < 16; i++) f.addMessage(`aside-${i}`, "聊天", "333", Date.now() - 20000 + i);
    await f.execute(f.addMessage("current", "你們兩個要報名嗎"));
    expect(f.decision).not.toHaveBeenCalled();
    expect(f.sent).toEqual([]);
    await f.execute(f.addMessage("new", `<@${botId}> 你有什麼建議？`));
    expect(f.sent.map((item) => item.target)).toEqual(["new"]);
  });
  it.each(["new-speaker", "open-invitation"] as const)("keeps disengagement scoped for %s", async (mode) => {
    const f = await setup("group");
    f.addMessage("rejection", "別插嘴", mode === "new-speaker" ? "222" : actorId, Date.now() - 2000);
    await f.execute(f.addMessage("current", mode === "new-speaker" ? "新版本上線了" : "大家想一起賞花嗎？"));
    expect(f.sent.map((item) => item.target)).toEqual([null]);
    expect((await f.state.load(guildId, actorId, channelId, Date.now())).exchanges).toEqual([]);
  });
  it.each(["name", "mention"] as const)("deduplicates %s dispatch by ID while accepting identical text with a new ID", async (mode) => {
    const f = await setup(mode);
    await f.execute();
    if (mode === "mention") await vi.advanceTimersByTimeAsync(600000);
    await f.execute();
    expect(f.sent).toHaveLength(1);
    await f.execute(f.addMessage("new", f.source.content));
    expect(f.sent.map((item) => item.target)).toEqual(["current", "new"]);
    expect((await f.state.load(guildId, actorId, channelId, Date.now())).exchanges.map((ex) => ex.user.sourceMessageId)).toEqual(["current", "new"]);
  });
  it.each(["name", "mention", "followup"] as const)("does not grant continuity to misdirected %s delivery", async (mode) => {
    const f = await setup(mode);
    const send = f.source.reply.bind(f.source);
    f.source.reply = async (payload): ReturnType<Message["reply"]> => Object.assign(await send(payload), { reference: { channelId, messageId: "wrong" } });
    await f.execute();
    expect(f.sent).toHaveLength(1);
    expect((await f.state.load(guildId, actorId, channelId, Date.now())).exchanges).toEqual([]);
    expect(await f.origins.find(guildId, channelId, "delivered-1")).toBeNull();
    expect(f.service.hasRecentConversation(guildId, channelId, actorId, botId, 20)).toBe(false);
  });
  it.each(["missing", "sibling"] as const)("refuses a %s reference without retrying the successful send", async (mode) => {
    const f = await setup("mention");
    const send = f.source.reply.bind(f.source);
    f.source.reply = async (payload): ReturnType<Message["reply"]> => Object.assign(await send(payload), {
      reference: mode === "missing" ? null : { channelId: "sibling", messageId: f.source.id },
    });
    await f.execute();
    expect(f.sent).toHaveLength(1);
    expect((await f.state.load(guildId, actorId, channelId, Date.now())).exchanges).toEqual([]);
    expect(await f.origins.find(guildId, channelId, "delivered-1")).toBeNull();
  });
  it("keeps the speaker's own pair ahead of a newer similarly worded exchange", async () => {
    const f = await setup("mention");
    await f.seedAnswer(f.addMessage("vases", "第二個花瓶是什麼顏色", "222", Date.now() - 3000), "第二個花瓶是紅色的");
    await f.execute(f.addMessage("current", `<@${botId}> 你剛剛給我的第二個選項是什麼`));
    const request = f.reply.mock.calls[0]![0];
    expect(request.contextLease!.retrievalHistory.map((event) => event.content)).toEqual([
      "Please check the second test option.", "Would you like the first or second option?"]);
    expect(request.channelHistory.map((event) => event.messageId)).toEqual(["question", "answer"]);
  });
  it("omits a later committed session when handling a delayed earlier trigger", async () => {
    const f = await setup("mention");
    await f.execute();
    await f.execute(f.addMessage("older", `<@${botId}> earlier question`, actorId, f.source.createdTimestamp - 60000));
    expect(f.reply).toHaveBeenCalledTimes(2);
    const request = f.reply.mock.calls[1]![0];
    expect(request.recentHistory).toEqual([]);
    expect(request.contextLease!.retrievalHistory.map((event) => event.content)).not.toContain(f.source.content);
  });
  it.each([false, true])("requires a currently authorized reactor, while allowing another reactor to lose interaction access (remaining=%s)", async (remaining) => {
    const fixture = await setup("reaction", "reply", remaining ? 2 : 1);
    fixture.reply.mockImplementation(() => {
      fixture.members.get(actorId)!.roles.cache.set("900000000000000002", { id: "900000000000000002", name: "Restricted" } as never);
      fixture.client.emit("guildMemberUpdate", {}, { guild: { id: guildId } });
      return Promise.resolve(decisionResponse({ text: "A reaction answer.", responseIntent: "answer" }));
    });
    await fixture.execute();
    expect(fixture.reply).toHaveBeenCalledOnce();
    expect(fixture.sent).toHaveLength(remaining ? 1 : 0);
  });
  it.each(["mention", "reply", "ping", "name", "followup", "group", "reaction"] as const)("keeps a generated %s through an unrelated guild update", async (mode) => {
    const fixture = await setup(mode);
    fixture.reply.mockImplementation(async (request) => {
      const reads = fixture.fetch.mock.calls.length;
      fixture.client.emit("guildMemberUpdate", {}, { guild: { id: guildId } });
      fixture.client.emit("channelUpdate", {}, { guildId });
      await request.beforeModelAttempt!();
      expect(fixture.fetch).toHaveBeenCalledTimes(reads);
      return decisionResponse({ text: "Authorized answer survives unrelated changes.", responseIntent: "answer" });
    });
    await fixture.execute();
    expect(fixture.sent).toHaveLength(1);
  });
  it.each(["mention", "reply", "ping", "name", "followup", "group", "reaction"] as const)("blocks a generated %s after a contributing user opts out", async (mode) => {
    const fixture = await setup(mode);
    fixture.reply.mockImplementation(async () => {
      await fixture.profiles.update(guildId, { contextOptOutUserIds: [actorId] });
      return decisionResponse({ text: "Must not deliver excluded content.", responseIntent: "answer" });
    });
    await fixture.execute();
    expect(fixture.reply).toHaveBeenCalledOnce();
    expect(fixture.sent).toHaveLength(0);
  });
  it.each(["current", "history"] as const)("reassembles edited %s evidence before delivering a direct answer", async (kind) => {
    const fixture = await setup("mention");
    let attempts = 0;
    fixture.reply.mockImplementation((request) => {
      attempts++;
      if (attempts === 1) {
        const edited = fixture.addMessage(kind === "current" ? fixture.source.id : "question", `<@${botId}> Please use the corrected question.`, actorId,
          kind === "current" ? fixture.source.createdTimestamp : request.channelHistory.find((event) => event.messageId === "question")!.timestampMs);
        fixture.client.emit("messageUpdate", {}, edited);
        return Promise.resolve(decisionResponse({ text: "STALE_UNSENT_ANSWER", responseIntent: "answer" }));
      }
      expect(kind === "current" ? request.message : JSON.stringify(request.channelHistory)).toContain("corrected question");
      return Promise.resolve(decisionResponse({ text: "Answer to the corrected question.", responseIntent: "answer" }));
    });
    await fixture.execute();
    expect(fixture.reply).toHaveBeenCalledTimes(2);
    expect(fixture.sent).toHaveLength(1);
    expect(fixture.sent[0]!.content).toContain("corrected question");
    expect(fixture.sent[0]!.content).not.toContain("STALE_UNSENT_ANSWER");
    expect(fixture.records).toContainEqual(expect.objectContaining({ event: "chat.context.refreshed", reason: "source_edited", attempt: 1 }));
  });
  it("bounds regeneration if the source keeps changing", async () => {
    const fixture = await setup("mention");
    let attempts = 0;
    fixture.reply.mockImplementation(() => {
      attempts++;
      const edited = fixture.addMessage(fixture.source.id, `<@${botId}> revision ${attempts}`, actorId, fixture.source.createdTimestamp);
      fixture.client.emit("messageUpdate", {}, edited);
      return Promise.resolve(decisionResponse({ text: "Unstable draft.", responseIntent: "answer" }));
    });
    await fixture.execute();
    expect(fixture.reply).toHaveBeenCalledTimes(2);
    expect(fixture.sent).toHaveLength(0);
    expect(fixture.records.filter((record) => record.event === "chat.context.refreshed")).toHaveLength(1);
  });
  it("keeps relevant non-triggering context and omits unrelated chatter", async () => {
    const fixture = await setup("mention");
    const roleId = "900000000000000001";
    await fixture.profiles.update(guildId, { chatbotRoleIds: [roleId] });
    fixture.members.get(actorId)!.roles.cache.set(roleId, { id: roleId, name: "Chat" } as never);
    fixture.addMessage("unrelated", "UNRELATED_CHATTER", "non-triggering", Date.now() - 60);
    fixture.addMessage("bystander", "PUBLIC_BYSTANDER_CONTEXT second option", "non-triggering", Date.now() - 50);
    await fixture.execute();
    expect(fixture.sent).toHaveLength(1);
    expect(fixture.reply.mock.calls[0]![0].channelHistory).toContainEqual(expect.objectContaining({ authorId: "non-triggering", content: "PUBLIC_BYSTANDER_CONTEXT second option" }));
    expect(JSON.stringify(fixture.reply.mock.calls[0]![0].channelHistory)).not.toContain("UNRELATED_CHATTER");
  });
  it("delivers a direct tag after repeated nested model checks without another Discord history scan", async () => {
    const fixture = await setup("mention");
    fixture.reply.mockImplementation(async (request) => {
      const reads = fixture.fetch.mock.calls.length;
      for (let index = 0; index < 20; index++) await request.beforeModelAttempt!();
      expect(fixture.fetch).toHaveBeenCalledTimes(reads);
      return decisionResponse({ text: "Direct tag accepted.", responseIntent: "answer" });
    });
    await fixture.execute();
    expect(fixture.sent).toHaveLength(1);
    expect(fixture.sent[0]?.content).toContain("Direct tag accepted.");
    expect(fixture.records.some((record) => record.event === "context.guard.work" && record.status === "deadline")).toBe(false);
    expect(fixture.records.some((record) => record.event === "context.guard.validation" && record.mode === "snapshot")).toBe(true);
    expect(fixture.records.some((record) => record.event === "context.guard.validation" && record.mode === "effect")).toBe(true);
  });
  it.each(["mention", "reply", "ping", "name"] as const)("history opt-out still permits the authorized current %s", async (mode) => {
    const fixture = await setup(mode, "reply", 1, false); await fixture.execute();
    expect(fixture.reply).toHaveBeenCalledOnce();
    expect(fixture.reply.mock.calls[0]![0].channelHistory).toEqual([]);
    expect(fixture.reply.mock.calls[0]![0].replyChain).toEqual([]);
    expect(fixture.sent).toHaveLength(1);
  });

  it("does not confuse the bounded reactor-name projection with the full authorized audience", async () => {
    const fixture = await setup("reaction", "reply", 21); await fixture.execute();
    expect(fixture.reply).toHaveBeenCalledOnce(); expect(fixture.reply.mock.calls[0]![0].mentionedUsers).toHaveLength(21);
    expect(fixture.sent).toHaveLength(1); expect(fixture.sent[0]?.target).toBe("answer");
  });
  {
    it.each(["mention", "reply", "ping", "name", "followup", "group", "reaction"] as const)("%s reaches its planned lifecycle", async (mode) => {
      const fixture = await setup(mode); await fixture.execute();
      expect(fixture.reply).toHaveBeenCalledOnce();
      const optional = mode === "followup" || mode === "group" || mode === "reaction";
      expect(fixture.decision).toHaveBeenCalledTimes(optional ? 1 : 0);
      expect(fixture.sent).toHaveLength(1); expect(fixture.sent[0]?.target).toBe(mode === "reaction" ? "answer" : mode === "group" ? null : "current");
      expect(fixture.records.filter((record) => record.event === "chat.turn.completed")).toHaveLength(1);
      expect(fixture.records).toContainEqual(expect.objectContaining({ event: "chat.turn.plan", context: "guarded_text", state: "ready" }));
      const stored = await fixture.origins.find(guildId, channelId, "delivered-1");
      expect(stored?.origin).toBe("chat");
      // The turn used the earlier reply "answer"; its sources stay in the graph, where delivery published this reply too.
      expect(stored?.contextProvenance).toMatchObject({ coverage: "partial", unresolved: ["graph_ancestry"] });
      expect(await fixture.graph.current(guildId, channelId, "reply_part", "delivered-1")).toMatchObject({ version: 1 });
    });
  }
  it.each(["followup", "reaction"] as const)("%s carries an approved emoji through the actual callback", async (mode) => {
    const fixture = await setup(mode, "react"); await fixture.execute();
    expect(fixture.decision).toHaveBeenCalledOnce(); expect(fixture.reply).not.toHaveBeenCalled();
    expect(fixture.sent).toEqual([]); expect(fixture.reacted).toEqual([`${fixture.source.id}:👍`]);
  });
  it("sends an optional reaction with the history reactions setting off, and none with the optional reactions switch off", async () => {
    const allowed = await setup("followup", "react");
    await allowed.profiles.update(guildId, { historyReactions: false });
    await allowed.execute();
    expect(allowed.reacted).toEqual([`${allowed.source.id}:👍`]);
    const switchedOff = await setup("followup", "react");
    await switchedOff.profiles.update(guildId, { chatParticipation: { reactionsEnabled: false } });
    await switchedOff.execute();
    expect(switchedOff.reacted).toEqual([]);
  });
  it.each(["failed", "invalid_generation", "revoked", "shadow"] as const)("cannot bypass authorization/effect ownership on %s", async (behavior) => {
    const fixture = await setup("followup", behavior); await fixture.execute();
    expect(fixture.decision).toHaveBeenCalledOnce();
    expect(fixture.sent).toEqual([]); expect(fixture.reacted).toEqual([]);
    expect(fixture.reply).toHaveBeenCalledTimes(behavior === "failed" ? 0 : 1);
    expect(fixture.records.filter((record) => record.event === "chat.turn.completed")).toHaveLength(1);
  });
});
