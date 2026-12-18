import { defaultSecurity } from "../../src/config/guild-configuration-schema.js";
import { Collection, type GuildMember, type Message } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AmbientChatBehavior } from "../../src/infrastructure/discord/behaviors/ambient-chat-behavior.js";
import { BehaviorResult } from "../../src/application/behaviors/behavior.js";
import { defaultMemoryEngineLimits } from "../../src/application/memory/memory-engine.js";
import type { ApplicationConfiguration } from "../../src/config/configuration.js";
import type { GuildConfiguration } from "../../src/config/guild-configuration.js";
import type { GuildConfigurationProvider } from "../../src/config/guild-configuration-provider.js";
import type { ChatConversationService } from "../../src/application/chat/chat-conversation-service.js";
import type { ChatResponse } from "../../src/application/chat/chat-provider.js";
import { ChatTurnSupport } from "../../src/infrastructure/discord/behaviors/chat-turn-support.js";
import { SocialChatEligibility } from "../../src/infrastructure/discord/behaviors/social-chat-eligibility.js";
import type { MessageOriginStore } from "../../src/application/chat/message-origin-store.js";
import { defaultParticipation } from "../../src/application/chat/participation-policy.js";

afterEach(() => vi.restoreAllMocks());

const botId = "111111111111111111";
const ownerId = "678901234567890123";
const chatbotRoleId = "234567890123456789";
const chatChannelId = "567890123456789012";
const otherChannelId = "222222222222222222";

function configuration(): ApplicationConfiguration {
  return {
    environment: "test",
    logLevel: "fatal",
    discord: { token: "test-token", applicationId: "789012345678901234", clientSecret: null },
    ownerUserIds: new Set([ownerId]),
    guildConfigurationDirectory: "unused",
    runtimeDataDirectory: "unused",
    persistence: { driver: "file", databaseUrl: null },
    chat: null,
    utilityChat: null, campaign: null,
    embeddings: null,
    memory: defaultMemoryEngineLimits,
    chatDelivery: { maxGeneratedImageAggregateBytes: 10 * 1024 * 1024 },
  };
}

function profile(overrides: { ambientReplies?: boolean } = {}): GuildConfiguration {
  return {
    schemaVersion: 1,
    guildId: "123456789012345678",
    guildName: "Test Guild",
    displayName: "Yohta",
    embedColor: "#3B82F6",
    idleImageUrl: null,
    idleImageAsset: null,
    panel: { progressBar: { style: "standard", length: 12, customTheme: null } },
    features: {
      common: true, diagnostics: true, music: true, chatbot: true, birthdays: false, reminders: false, campaign: false,
      nsfw: false, linkFix: false, retainMemberDataOnLeave: true,
      ambientReplies: overrides.ambientReplies ?? true,
      channelHistory: false, reactionReplies: false, historyReactions: false,
    },
    roles: {
      botAdministrator: new Set(),
      musicController: new Set(),
      restricted: new Set(),
      chatbot: new Set([chatbotRoleId]),
    },
    channels: {
      musicCommands: new Set(),
      controlPanel: null,
      auditLog: null,
      adminPanel: null,
      chatbot: new Set([chatChannelId]),
      birthdayAnnouncements: null,
      joinAnnouncements: null,
      leaveAnnouncements: null,
      linkFix: new Set(),
    },
    timezone: "UTC",
    language: "en",
    linkFixPlatforms: {
      twitter: true, threads: true, tiktok: true, instagram: true, reddit: true, bilibili: true,
    },
    music: {
      defaultVolume: 75, maximumVolume: 150, volumeButtonStep: 10,
      emptyQueueAction: "disconnect", emptyQueueDelayMs: 120_000,
      emptyChannelAction: "pause", emptyChannelGracePeriodMs: 30_000, resumeWhenOccupied: true,
      djModeEnabled: false,
    openQueueRequestsEnabled: false,
    autoQueueVoteEnabled: true,
    autoQueueVoteBarStyle: "squares", autoQueueVoteOptionCount: 3,
    },
    chat: {
      personalityFile: null, personalityAsset: null, examplesFile: null, examplesAsset: null, cooldownSeconds: 30,
      deniedMessage: "Premium required.", deniedLinkUrl: null, deniedLinkLabel: null,
      webSearchMode: "off", toolCallingEnabled: false, disabledTools: [], imageInputEnabled: false, imageGenerationEnabled: false, selfReferenceImageAsset: null,
      includeSources: true, maxImagesPerRequest: 2, ambientCooldownSeconds: 20,
      channelHistoryLimit: 8, reactionReplyWaitMinMinutes: 2, reactionReplyWaitMaxMinutes: 5, reactionReplyMinReactors: 1, channelMemoryModes: {}, personaDriftEnabled: false, contextScanChannelIds: [], contextDailyChannelIds: [], contextSeedDays: 7,
    },
    security: defaultSecurity,
    sourceFile: "test.yaml",
  };
}

function member(): GuildMember {
  return { roles: { cache: new Map([[chatbotRoleId, {}]]) } } as unknown as GuildMember;
}

function message(overrides: {
  content?: string;
  authorId?: string;
  bot?: boolean;
  mentionsBot?: boolean;
  channelId?: string;
} = {}): Message {
  return {
    inGuild: () => true,
    guildId: "123456789012345678",
    channelId: overrides.channelId ?? chatChannelId,
    content: overrides.content ?? "yohta, what do you think?",
    author: { id: overrides.authorId ?? "890123456789012345", bot: overrides.bot ?? false },
    member: member(),
    mentions: { users: { has: (id: string) => (overrides.mentionsBot ?? false) && id === botId } },
    channel: { isThread: () => false, parentId: null },
    guild: { members: { me: { nickname: null, displayName: "Test Bot" } } },
  } as unknown as Message;
}

function provider(profileValue: GuildConfiguration | null): GuildConfigurationProvider {
  return { find: () => profileValue } as unknown as GuildConfigurationProvider;
}

function behavior(profileValue: GuildConfiguration | null, conversation: ChatConversationService | null = {} as ChatConversationService, isGameChannel: ((guildId: string, channelIds: readonly string[]) => Promise<boolean>) | null = null): AmbientChatBehavior {
  return new AmbientChatBehavior(
    () => botId,
    configuration(),
    provider(profileValue),
    conversation,
    { resolve: () => Promise.resolve({ personality: "Test persona", loreChunks: [], examplePool: [], personaDrift: null, personalitySourceHash: "test-hash" }) },
    { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
    null,
    isGameChannel,
    // The real common gate decides features, access and game ownership.
    new SocialChatEligibility(configuration(), provider(profileValue), { find: () => Promise.resolve(null) } as unknown as MessageOriginStore, isGameChannel),
  );
}

describe("AmbientChatBehavior.matches", () => {
  it("does not treat third-person bot-name references as an address", async () => {
    await expect(behavior(profile()).matches(message({ content: "yohta is neat" }))).resolves.toBe(false);
  });
  it("matches a message addressing the bot by name without an @mention", async () => {
    await expect(behavior(profile()).matches(message())).resolves.toBe(true);
  });

  it("defers to an explicit @mention instead of matching", async () => {
    await expect(behavior(profile()).matches(message({ mentionsBot: true }))).resolves.toBe(false);
  });

  it("does not match when ambientReplies is disabled", async () => {
    await expect(behavior(profile({ ambientReplies: false })).matches(message())).resolves.toBe(false);
  });

  it("does not match when the bot's name doesn't appear in the message", async () => {
    await expect(behavior(profile()).matches(message({ content: "good morning everyone" }))).resolves.toBe(false);
  });

  it("does not match outside configured chatbot channels", async () => {
    await expect(behavior(profile()).matches(message({ channelId: otherChannelId }))).resolves.toBe(false);
  });

  it("does not match without a conversation service configured", async () => {
    await expect(behavior(profile(), null).matches(message())).resolves.toBe(false);
  });

  it("does not match a bot author", async () => {
    await expect(behavior(profile()).matches(message({ bot: true }))).resolves.toBe(false);
  });

  it("stays out of a D&D game's channel even when chat is allowed there", async () => {
    await expect(behavior(profile(), {} as ChatConversationService, () => Promise.resolve(true)).matches(message())).resolves.toBe(false);
    await expect(behavior(profile(), {} as ChatConversationService, () => Promise.resolve(false)).matches(message())).resolves.toBe(true);
  });
});

describe("AmbientChatBehavior outcome logs", () => {
  it.each(["implicit_followup", "group_conversation"] as const)("delivers %s in the source thread and records only actual references", async (interaction) => {
    const observe = vi.fn();
    const run = async (_input: unknown, deliver: (response: ChatResponse) => Promise<string>): Promise<ChatResponse> => {
      const response: ChatResponse = { text: "hello", ambientAction: "reply", reactionEmoji: null, historyReactions: [],
        generatedImages: [], sources: [], userMemoryActions: [], guildKnowledgeCandidates: [], usage: null, webSearchUsed: false };
      await deliver(response); return response;
    };
    vi.spyOn(ChatTurnSupport.prototype, "isEligible").mockResolvedValue(true);
    const reply = vi.fn().mockResolvedValue({ id: "sent", content: "hello", reference: { messageId: "source" } });
    const send = vi.fn().mockResolvedValue({ id: "sent", content: "hello" });
    const source = { ...message(), id: "source", createdTimestamp: 1000, member: null, attachments: new Collection(), reply,
      channel: { send, isThread: () => true, parentId: "parent" },
      author: { id: "human", username: "Human", displayName: "Human", bot: false }, mentions: { users: new Collection() } } as unknown as Message;
    await behavior(profile(), { run, observe } as unknown as ChatConversationService).execute(source, interaction);
    if (interaction === "implicit_followup") {
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({ allowedMentions: { parse: [], repliedUser: false } }));
      expect(send).not.toHaveBeenCalled();
      expect(observe.mock.calls[0]![2]).toMatchObject({ replyToMessageId: "source", replyToAuthorId: "human" });
    } else {
      expect(send).toHaveBeenCalledOnce(); expect(reply).not.toHaveBeenCalled();
      expect(observe.mock.calls[0]![2]).not.toHaveProperty("replyToMessageId");
    }
  });
  it("keeps a response/error path for a clear name address when generation fails", async () => {
    vi.spyOn(ChatTurnSupport.prototype, "isEligible").mockResolvedValue(true);
    const run = vi.fn(() => Promise.reject(new Error("provider unavailable")));
    const subject = behavior(profile(), { run } as unknown as ChatConversationService);
    const reply = vi.fn(() => Promise.resolve({ id: "error-note" }));
    const source = { ...message(), id: "source", createdTimestamp: 1000, member: null, attachments: new Collection(), reply,
      author: { id: "human", username: "Human", displayName: "Human", bot: false }, mentions: { users: new Collection() } } as unknown as Message;
    expect(await subject.execute(source)).toBe(BehaviorResult.StopPropagation);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ interaction: "name_address" }), expect.any(Function));
    expect(reply).toHaveBeenCalledOnce();
  });
  it.each([["name_address", true], ["name_address", false], ["implicit_followup", true], ["implicit_followup", false], ["group_conversation", true], ["group_conversation", false]] as const)("does not report an unsent reply as delivered (%s shadow=%s)", async (trigger, shadowMode) => {
    const configured = profile();
    configured.chat.participation = { ...defaultParticipation, shadowMode };
    configured.chat.toolCallingEnabled = true;
    const info = vi.fn(); const error = vi.fn();
    const run = vi.fn((): Promise<ChatResponse> => Promise.resolve({ text: "proposed reply", ambientAction: "reply", reactionEmoji: null,
      historyReactions: [], generatedImages: [], sources: [], userMemoryActions: [], guildKnowledgeCandidates: [], usage: null, webSearchUsed: false }));
    const subject = new AmbientChatBehavior(() => botId, configuration(), provider(configured), { run } as unknown as ChatConversationService,
      { resolve: (): Promise<{ personality: string; loreChunks: []; examplePool: []; personaDrift: null; personalitySourceHash: string }> => Promise.resolve({ personality: "Test persona", loreChunks: [], examplePool: [], personaDrift: null, personalitySourceHash: "test-hash" }) },
      { warn: vi.fn(), error, info, debug: vi.fn() } as never);
    vi.spyOn(ChatTurnSupport.prototype, "isEligible").mockResolvedValue(true);
    const source = { ...message(), id: "source", createdTimestamp: 1000, member: null, attachments: new Collection(),
      author: { id: "human", username: "Human", displayName: "Human", bot: false },
      mentions: { users: new Collection() } } as unknown as Message;
    await subject.execute(source, trigger);
    expect(error).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ toolsEnabled: !shadowMode,
      ...(trigger === "name_address" ? {} : { allowedToolNames: new Set(["lookup_discord_server"]) }) }), expect.any(Function));
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ interaction: trigger, shadowMode, textDelivered: false, ambientAction: "reply" }),
      shadowMode ? "Ambient chat: previewed" : "Ambient chat: reply suppressed");
  });
});
