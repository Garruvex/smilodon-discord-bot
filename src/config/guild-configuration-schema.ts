import { z } from "zod";
import { characterSettingsSchema } from "../application/chat/character-settings.js";

import { defaultLanguage, languages } from "../application/i18n/language.js";
import {
  linkActions, maxListedDomains, raidAccountAgeLimits, raidActions, raidJoinLimits, securityWindows, spamActions,
  spamChannelLimits,
} from "../domain/security/detection-policy.js";
import { trapActions, trapDeleteWindows, trapTimeoutDurations } from "../domain/security/trap-policy.js";
import { CHAT_LIMITS, MUSIC_LIMITS, PANEL_LIMITS, PARTICIPATION_LIMITS } from "./guild-configuration-limits.js";

const snowflake = z.string().regex(/^\d{17,20}$/);
const snowflakeList = z.array(snowflake).default([]);
const bounded = (limit: { min: number; max: number }): z.ZodNumber => z.number().int().min(limit.min).max(limit.max);

export function isValidTimeZone(value: string): boolean {
  try {
    // Constructed purely to throw RangeError on an invalid IANA name.
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const timezoneSchema = z.string().trim().min(1).refine(isValidTimeZone, {
  message: "Must be a valid IANA time zone name (e.g. \"America/New_York\").",
}).default("UTC");

const defaultTrap = { enabled: false, channelId: null, action: "timeout" as const, deleteWindow: "1h" as const, timeout: "28d" as const };
const defaultSpam = {
  enabled: false, channels: spamChannelLimits.default, window: "1m" as const,
  action: "timeout" as const, deleteWindow: "1h" as const, timeout: "1d" as const,
};
const defaultLinks = {
  enabled: false, action: "delete" as const, deleteWindow: "1h" as const, timeout: "1d" as const,
  blockedDomains: [] as string[], allowedDomains: [] as string[], suspicious: true, invites: false,
};
const defaultRaid = {
  enabled: false, joins: raidJoinLimits.default, window: "30s" as const, action: "alert" as const,
  accountAgeDays: raidAccountAgeLimits.default, timeout: "1d" as const,
};
export const defaultSecurity = {
  trap: defaultTrap, spam: defaultSpam, links: defaultLinks, raid: defaultRaid,
  exemptRoleIds: [] as string[], logChannelId: null,
};

const domainList = z.array(z.string().regex(/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/)).max(maxListedDomains).default([]);

const guildSecuritySchema = z
  .object({
    trap: z
      .object({
        enabled: z.boolean().default(false),
        channelId: snowflake.nullable().default(null),
        action: z.enum(trapActions).default("timeout"),
        deleteWindow: z.enum(trapDeleteWindows).default("1h"),
        timeout: z.enum(trapTimeoutDurations).default("28d"),
      })
      .default(defaultTrap),
    spam: z
      .object({
        enabled: z.boolean().default(false),
        channels: z.number().int().min(spamChannelLimits.min).max(spamChannelLimits.max).default(spamChannelLimits.default),
        window: z.enum(securityWindows).default("1m"),
        action: z.enum(spamActions).default("timeout"),
        deleteWindow: z.enum(trapDeleteWindows).default("1h"),
        timeout: z.enum(trapTimeoutDurations).default("1d"),
      })
      .default(defaultSpam),
    links: z
      .object({
        enabled: z.boolean().default(false),
        action: z.enum(linkActions).default("delete"),
        deleteWindow: z.enum(trapDeleteWindows).default("1h"),
        timeout: z.enum(trapTimeoutDurations).default("1d"),
        blockedDomains: domainList,
        allowedDomains: domainList,
        suspicious: z.boolean().default(true),
        invites: z.boolean().default(false),
      })
      .default(defaultLinks),
    raid: z
      .object({
        enabled: z.boolean().default(false),
        joins: z.number().int().min(raidJoinLimits.min).max(raidJoinLimits.max).default(raidJoinLimits.default),
        window: z.enum(securityWindows).default("30s"),
        action: z.enum(raidActions).default("alert"),
        accountAgeDays: z.number().int().min(raidAccountAgeLimits.min).max(raidAccountAgeLimits.max).default(raidAccountAgeLimits.default),
        timeout: z.enum(trapTimeoutDurations).default("1d"),
      })
      .default(defaultRaid),
    exemptRoleIds: snowflakeList,
    logChannelId: snowflake.nullable().default(null),
  })
  .default(defaultSecurity);

const guildChatSchema = z.preprocess((value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const chat = value as Record<string, unknown>;
  if (chat.webSearchMode !== undefined || typeof chat.webSearchEnabled !== "boolean") return value;
  const { webSearchEnabled, ...rest } = chat;
  return { ...rest, webSearchMode: webSearchEnabled ? "auto" : "off" };
}, z.object({
  participation: z.object({
    messagesPerDecision: bounded(PARTICIPATION_LIMITS.joinEveryMessages).optional(),
    spontaneousThreshold: z.number().min(0).max(1).optional(),
    continuationThreshold: z.number().min(0).max(1).optional(),
    observationChannelIds: snowflakeList.optional(),
    continuationEnabled: z.boolean().default(false),
    spontaneousEnabled: z.boolean().default(false),
    spontaneousChannelIds: snowflakeList,
    barePingMode: z.enum(["acknowledge", "personality"]).default("acknowledge"),
    activity: z.enum(["quiet", "balanced", "lively"]).default("balanced"),
    shadowMode: z.boolean().default(false),
    repliesEnabled: z.boolean().optional(),
    reactionsEnabled: z.boolean().optional(),
    joinConfirmation: z.boolean().optional(),
    decisionContract: z.enum(["legacy", "simple"]).optional(),
    simpleActionThresholds: z.object({ followup: z.number().min(0).max(1).optional(), joining: z.number().min(0).max(1).optional() }).optional(),
    channelOverrides: z.record(snowflake, z.object({
      shadowMode: z.boolean().optional(),
      decisionContract: z.enum(["legacy", "simple"]).optional(),
      simpleActionThresholds: z.object({ followup: z.number().min(0).max(1).optional(), joining: z.number().min(0).max(1).optional() }).optional(),
      continuationEnabled: z.boolean().optional(), spontaneousEnabled: z.boolean().optional(),
      repliesEnabled: z.boolean().optional(), reactionsEnabled: z.boolean().optional(), joinConfirmation: z.boolean().optional(), activity: z.enum(["quiet", "balanced", "lively"]).optional(),
    })).default({}),
    advanced: z.object({
      concurrency: bounded(PARTICIPATION_LIMITS.concurrency).optional(),
      optionalTurnsPer10Minutes: bounded(PARTICIPATION_LIMITS.optionalTurnsPer10Minutes).optional(),
      evaluationCooldownSeconds: bounded(PARTICIPATION_LIMITS.evaluationCooldownSeconds).optional(),
      textCooldownSeconds: bounded(PARTICIPATION_LIMITS.textCooldownSeconds).optional(),
      reactionCooldownSeconds: bounded(PARTICIPATION_LIMITS.reactionCooldownSeconds).optional(),
      textPer10Minutes: bounded(PARTICIPATION_LIMITS.textPer10Minutes).optional(),
      reactionsPer10Minutes: bounded(PARTICIPATION_LIMITS.reactionsPer10Minutes).optional(),
      continuationIntervalSeconds: bounded(PARTICIPATION_LIMITS.followUpIntervalSeconds).optional(),
      continuationPerExchange: bounded(PARTICIPATION_LIMITS.followUpsPerExchange).optional(),
      continuationPer10Minutes: bounded(PARTICIPATION_LIMITS.followUpsPer10Minutes).optional(),
    }).default({}),
  }).default({}),
  personalityFile: z.string().trim().min(1).nullable().default(null),
  personalityAsset: z.string().regex(/^guild-assets\/\d{17,20}\/personality\.md$/).nullable().default(null),
  examplesFile: z.string().trim().min(1).nullable().default(null),
  examplesAsset: z.string().regex(/^guild-assets\/\d{17,20}\/examples\.md$/).nullable().default(null),
  cooldownSeconds: z.number().int().min(CHAT_LIMITS.cooldownSeconds.min).max(CHAT_LIMITS.cooldownSeconds.max).default(CHAT_LIMITS.cooldownSeconds.default),
  deniedMessage: z.string().trim().min(1).max(500).default("This feature requires a premium subscription. Try looking richer and ask again."),
  deniedLinkUrl: z.string().trim().url().nullable().default(null),
  deniedLinkLabel: z.string().trim().min(1).max(80).nullable().default(null),
  webSearchMode: z.enum(["off", "auto"]).default("off"),
  toolCallingEnabled: z.boolean().default(false),
  // Deny-list within toolCallingEnabled's master switch — a tool name here
  // (see ChatToolRegistry, matched against ChatTool.name) is withheld from
  // the model even when tool calling is otherwise on. Unknown names (a tool
  // renamed/removed since this was set) are simply ignored, not errors.
  disabledTools: z.array(z.string()).default([]),
  imageInputEnabled: z.boolean().default(false),
  imageGenerationEnabled: z.boolean().default(false),
  selfReferenceImageAsset: z.string().regex(/^guild-assets\/\d{17,20}\/self-reference\.(png|jpg|webp|gif)$/).nullable().default(null),
  includeSources: z.boolean().default(true),
  maxImagesPerRequest: z.number().int().min(CHAT_LIMITS.maxImagesPerRequest.min).max(CHAT_LIMITS.maxImagesPerRequest.max).default(CHAT_LIMITS.maxImagesPerRequest.default),
  ambientCooldownSeconds: z.number().int().min(CHAT_LIMITS.ambientCooldownSeconds.min).max(CHAT_LIMITS.ambientCooldownSeconds.max).default(CHAT_LIMITS.ambientCooldownSeconds.default),
  channelHistoryLimit: z.number().int().min(CHAT_LIMITS.channelHistoryLimit.min).max(CHAT_LIMITS.channelHistoryLimit.max).default(CHAT_LIMITS.channelHistoryLimit.default),
  reactionReplyWaitMinMinutes: z.number().int().min(CHAT_LIMITS.reactionReplyWaitMinMinutes.min).max(CHAT_LIMITS.reactionReplyWaitMinMinutes.max).default(CHAT_LIMITS.reactionReplyWaitMinMinutes.default),
  reactionReplyWaitMaxMinutes: z.number().int().min(CHAT_LIMITS.reactionReplyWaitMaxMinutes.min).max(CHAT_LIMITS.reactionReplyWaitMaxMinutes.max).default(CHAT_LIMITS.reactionReplyWaitMaxMinutes.default),
  reactionReplyMinReactors: z.number().int().min(CHAT_LIMITS.reactionReplyMinReactors.min).max(CHAT_LIMITS.reactionReplyMinReactors.max).default(CHAT_LIMITS.reactionReplyMinReactors.default),
  // Per-channel memory isolation mode (see src/application/memory/memory-channel-policy.ts).
  // Unlisted channels default to "shared" — today's behavior, unchanged.
  channelMemoryModes: z.record(snowflake, z.enum(["shared", "isolated", "session_only", "disabled"])).default({}),
  sharedMemoryEnabled: z.boolean().default(false),
  // Retired: deleted messages are always forgotten. Still parsed so older profiles load; ignored.
  honourDeletedSources: z.boolean().default(true),
  contextOptOutUserIds: snowflakeList,
  contextOptOutRoleIds: snowflakeList,
  personaDriftEnabled: z.boolean().default(false),
  // Channel-context (Plan 2): contextScanChannelIds get one one-time
  // history scan; contextDailyChannelIds get an ongoing daily summary. A
  // channel can be in both or either — see channel-summary-scheduler.ts.
  contextScanChannelIds: snowflakeList,
  contextDailyChannelIds: snowflakeList,
  contextSeedDays: z.number().int().min(1).max(90).default(7),
}));

const progressBarEmojiBase = {
  id: snowflake,
  name: z.string().trim().min(1).max(32),
  animated: z.boolean(),
};
const progressBarEmojiSchema = z.discriminatedUnion("scope", [
  z.object({ ...progressBarEmojiBase, scope: z.literal("guild"), guildId: snowflake }),
  z.object({
    ...progressBarEmojiBase,
    scope: z.literal("application"),
    applicationId: snowflake,
  }),
]);

const customProgressBarThemeSchema = z.object({
  completed: progressBarEmojiSchema,
  remaining: progressBarEmojiSchema,
  playing: progressBarEmojiSchema,
  paused: progressBarEmojiSchema,
  ending: progressBarEmojiSchema.nullable().default(null),
});

const defaultProgressBar = {
  style: "standard" as const,
  length: 12,
  customTheme: null,
};

export const guildConfigurationFileSchema = z
  .object({
    birthdayMessageTemplate: z.string().trim().min(1).max(1000).nullable().default(null),
    schemaVersion: z.literal(1),
    character: characterSettingsSchema,
    guild: z.object({
      id: snowflake,
      name: z.string().trim().min(1),
    }),
    branding: z
      .object({
        displayName: z.string().trim().min(1),
        embedColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
        idleImageUrl: z
          .string()
          .url()
          .refine((url) => url.startsWith("https://"), "Idle image URL must use HTTPS.")
          .nullable()
          .default(null),
        idleImageAsset: z.string().regex(/^guild-assets\/\d{17,20}\/idle\.(png|jpg|webp|gif)$/).nullable().default(null),
      })
      .default({
        displayName: "FNTU Bot",
        embedColor: "#3B82F6",
        idleImageUrl: null,
        idleImageAsset: null,
      }),
    panel: z
      .object({
        progressBar: z
          .object({
            style: z.enum(["standard", "yohta", "custom", "none"]).default("standard"),
            length: z.number().int().min(PANEL_LIMITS.progressBarLength.min).max(PANEL_LIMITS.progressBarLength.max).default(PANEL_LIMITS.progressBarLength.default),
            customTheme: customProgressBarThemeSchema.nullable().default(null),
          })
          .default(defaultProgressBar),
      })
      .default({ progressBar: defaultProgressBar }),
    features: z
      .object({
        common: z.boolean().default(true),
        diagnostics: z.boolean().default(true),
        music: z.boolean().default(false),
        chatbot: z.boolean().default(false),
        birthdays: z.boolean().default(false),
        reminders: z.boolean().default(false),
        campaign: z.boolean().default(false),
        nsfw: z.boolean().default(false),
        linkFix: z.boolean().default(false),
        retainMemberDataOnLeave: z.boolean().default(true),
        ambientReplies: z.boolean().default(false),
        channelHistory: z.boolean().default(false),
        reactionReplies: z.boolean().default(false),
        historyReactions: z.boolean().default(false),
      })
      .default({
        common: true, diagnostics: true, music: false, chatbot: false, birthdays: false,
        reminders: false, campaign: false, nsfw: false, linkFix: false, retainMemberDataOnLeave: true, ambientReplies: false,
        channelHistory: false, reactionReplies: false, historyReactions: false,
      }),
    roles: z
      .object({
        botAdministrator: snowflakeList,
        musicController: snowflakeList,
        restricted: snowflakeList,
        chatbot: snowflakeList,
      })
      .default({
        botAdministrator: [],
        musicController: [],
        restricted: [],
        chatbot: [],
      }),
    channels: z
      .object({
        musicCommands: snowflakeList,
        controlPanel: snowflake.nullable().default(null),
        auditLog: snowflake.nullable().default(null),
        adminPanel: snowflake.nullable().default(null),
        chatbot: snowflakeList,
        birthdayAnnouncements: snowflake.nullable().default(null),
        linkFix: snowflakeList,
        joinAnnouncements: snowflake.nullable().default(null),
        leaveAnnouncements: snowflake.nullable().default(null),
      })
      .default({
        musicCommands: [],
        controlPanel: null,
        auditLog: null,
        adminPanel: null,
        chatbot: [],
        birthdayAnnouncements: null,
        linkFix: [],
        joinAnnouncements: null,
        leaveAnnouncements: null,
      }),
    timezone: timezoneSchema,
    language: z.enum(languages).default(defaultLanguage),
    linkFixPlatforms: z
      .object({
        twitter: z.boolean().default(true),
        threads: z.boolean().default(true),
        tiktok: z.boolean().default(true),
        instagram: z.boolean().default(true),
        reddit: z.boolean().default(true),
        bilibili: z.boolean().default(true),
      })
      .default({
        twitter: true, threads: true, tiktok: true, instagram: true, reddit: true, bilibili: true,
      }),
    chat: guildChatSchema
      .default({
        personalityFile: null,
        personalityAsset: null,
        examplesFile: null,
        examplesAsset: null,
        cooldownSeconds: 30,
        deniedMessage: "This feature requires a premium subscription. Try looking richer and ask again.",
        webSearchMode: "off",
        imageInputEnabled: false,
        imageGenerationEnabled: false,
        includeSources: true,
        maxImagesPerRequest: 2,
        ambientCooldownSeconds: 20,
        channelHistoryLimit: 8,
        reactionReplyWaitMinMinutes: 2,
        reactionReplyWaitMaxMinutes: 5,
        reactionReplyMinReactors: 1,
      }),
    security: guildSecuritySchema,
    music: z
      .object({
        volume: z
          .object({
            default: z.number().int().min(MUSIC_LIMITS.volumeDefault.min).max(MUSIC_LIMITS.volumeDefault.max).default(MUSIC_LIMITS.volumeDefault.default),
            maximum: z.number().int().min(MUSIC_LIMITS.volumeMaximum.min).max(MUSIC_LIMITS.volumeMaximum.max).default(MUSIC_LIMITS.volumeMaximum.default),
            buttonStep: z.number().int().min(MUSIC_LIMITS.volumeButtonStep.min).max(MUSIC_LIMITS.volumeButtonStep.max).default(MUSIC_LIMITS.volumeButtonStep.default),
          })
          .default({ default: 75, maximum: 150, buttonStep: 10 }),
        emptyQueue: z
          .object({
            action: z.enum(["disconnect", "stay_connected"]).default("disconnect"),
            delayMs: z.number().int().min(MUSIC_LIMITS.emptyQueueDelayMs.min).max(MUSIC_LIMITS.emptyQueueDelayMs.max).default(MUSIC_LIMITS.emptyQueueDelayMs.default),
          })
          .default({ action: "disconnect", delayMs: 120_000 }),
        emptyChannel: z
          .object({
            action: z.enum(["continue", "pause", "disconnect"]).default("pause"),
            gracePeriodMs: z.number().int().min(MUSIC_LIMITS.emptyChannelGracePeriodMs.min).max(MUSIC_LIMITS.emptyChannelGracePeriodMs.max).default(MUSIC_LIMITS.emptyChannelGracePeriodMs.default),
            resumeWhenOccupied: z.boolean().default(true),
          })
          .default({
            action: "pause",
            gracePeriodMs: 30_000,
            resumeWhenOccupied: true,
          }),
        djModeEnabled: z.boolean().default(false),
        openQueueRequestsEnabled: z.boolean().default(false),
        autoQueueVote: z
          .object({
            enabled: z.boolean().default(true),
            barStyle: z.enum(["squares", "thin"]).default("squares"),
            optionCount: z.number().int().min(MUSIC_LIMITS.autoQueueVoteOptionCount.min).max(MUSIC_LIMITS.autoQueueVoteOptionCount.max).default(MUSIC_LIMITS.autoQueueVoteOptionCount.default),
          })
          .default({ enabled: true, barStyle: "squares", optionCount: MUSIC_LIMITS.autoQueueVoteOptionCount.default }),
      })
      .default({
        volume: { default: 75, maximum: 150, buttonStep: 10 },
        emptyQueue: { action: "disconnect", delayMs: 120_000 },
        emptyChannel: {
          action: "pause",
          gracePeriodMs: 30_000,
          resumeWhenOccupied: true,
        },
        djModeEnabled: false,
        openQueueRequestsEnabled: false,
        autoQueueVote: { enabled: true, barStyle: "squares", optionCount: MUSIC_LIMITS.autoQueueVoteOptionCount.default },
      }),
  })
  .superRefine((configuration, context) => {
    if (
      configuration.panel.progressBar.style === "custom" &&
      !configuration.panel.progressBar.customTheme
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Custom progress style requires a custom theme.",
        path: ["panel", "progressBar", "customTheme"],
      });
    }

    if (configuration.music.volume.default > configuration.music.volume.maximum) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Default volume cannot exceed maximum volume.",
        path: ["music", "volume", "default"],
      });
    }

    if (
      configuration.features.music &&
      configuration.roles.musicController.length === 0
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Music requires at least one musicController role.",
        path: ["roles", "musicController"],
      });
    }

    if (
      configuration.features.birthdays &&
      !configuration.channels.birthdayAnnouncements
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Birthdays requires a birthdayAnnouncements channel.",
        path: ["channels", "birthdayAnnouncements"],
      });
    }

    if (configuration.security.trap.enabled && !configuration.security.trap.channelId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "The trap channel needs a channel before it can be turned on.",
        path: ["security", "trap", "channelId"],
      });
    }

    if (
      configuration.features.linkFix &&
      configuration.channels.linkFix.length === 0
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Link fix requires at least one watched channel.",
        path: ["channels", "linkFix"],
      });
    }
  }).transform((configuration) => {
    const policy = configuration.chat.participation;
    if (policy.spontaneousThreshold === undefined) {
      const character = configuration.character;
      // The former active shadow-thought hook vetoed spontaneous replies.
      // Removing that veto must not silently activate existing channels.
      if (character.enabled && character.modules.thoughts.enabled && character.modules.thoughts.shadow && character.modules.addressing.enabled && configuration.features.channelHistory) {
        for (const channelId of policy.spontaneousChannelIds) {
          const scope = character.channelOverrides[channelId]; const override = policy.channelOverrides[channelId];
          if (scope?.enabled !== false && scope?.contextEnabled !== false && scope?.modules.thoughts !== false && scope?.modules.addressing !== false &&
              configuration.chat.channelMemoryModes[channelId] !== "disabled" && (override?.continuationEnabled ?? policy.continuationEnabled))
            policy.channelOverrides[channelId] = { ...override, spontaneousEnabled: false };
        }
      }
      policy.spontaneousThreshold = Math.max(0.75, character.enabled && character.modules.thoughts.enabled && !character.modules.thoughts.shadow ? character.modules.thoughts.threshold : 0);
    }
    policy.continuationThreshold ??= 0.5;
    return configuration;
  });

export type ParsedGuildConfigurationFile = z.infer<typeof guildConfigurationFileSchema>;
