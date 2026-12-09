import "dotenv/config";

import { z } from "zod";

import { defaultMemoryEngineLimits } from "../application/memory/memory-engine.js";
import { generatedImageLimits } from "../application/chat/generated-image-limits.js";
import { nativeDecisionModel } from "../application/chat/typed-decision.js";
import type { ApplicationConfiguration } from "./configuration.js";
import {
  resolveDefaultInstanceEnvironment,
  resolveSharedPostgresEnvironment,
} from "./instance-environment.js";

const discordSnowflake = /^\d{17,20}$/;
const optionalNonEmptyString = z.preprocess(
  (value) => value === "" ? undefined : value,
  z.string().min(1).optional(),
);
const openAiBaseUrlWithDefault = z.preprocess(
  (value) => value === "" ? undefined : value,
  z.string().url().default("https://api.openai.com/v1"),
);

const requiredSnowflakeList = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  )
  .pipe(z.array(z.string().regex(discordSnowflake)).min(1));

const fallbackModelsList = z
  .string()
  .default("")
  .transform((value) => value.split(",").map((item) => item.trim()).filter((item) => item.length > 0));

const environmentSchema = z.object({
  INSTANCE_NAME: optionalNonEmptyString,
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  DISCORD_TOKEN: z.string().min(1),
  DISCORD_APPLICATION_ID: z.string().regex(discordSnowflake),
  DISCORD_CLIENT_SECRET: optionalNonEmptyString,
  ACTIVITY_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  ACTIVITY_HOST: z.string().min(1).default("127.0.0.1"),
  ACTIVITY_PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  BOT_OWNER_IDS: requiredSnowflakeList,
  GUILD_CONFIG_DIRECTORY: z.string().min(1).default("./config/local/guilds"),
  RUNTIME_DATA_DIRECTORY: z.string().min(1).default("./data/local"),
  PERSISTENCE_DRIVER: z.enum(["file", "postgres"]).default("file"),
  DATABASE_URL: z.string().url().optional(),
  LAVALINK_HOST: z.string().min(1).default("127.0.0.1"),
  LAVALINK_PORT: z.coerce.number().int().min(1).max(65_535).default(2333),
  // Required only while MUSIC_BACKEND=lavalink (checked in loadConfiguration).
  LAVALINK_PASSWORD: optionalNonEmptyString,
  LAVALINK_SECURE: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  // Which music backend plays audio. "lavalink" (default) is the existing
  // Lavalink node; "native" plays through @discordjs/voice with audio from
  // the shared media service (docs/music-backend-replacement-plan.md).
  MUSIC_BACKEND: z.enum(["lavalink", "native"]).default("lavalink"),
  MUSIC_MEDIA_URL: z.string().url().default("http://127.0.0.1:8080"),
  // This bot's token for the media service; required for MUSIC_BACKEND=native.
  MUSIC_MEDIA_TOKEN: optionalNonEmptyString,
  // One API key per supported vendor, shared by both CHATBOT_* and UTILITY_*
  // below — whichever provider a task selects, its credential is looked up
  // here rather than duplicated per task. Both instance-scoped, like
  // CHATBOT_*/UTILITY_* (see instanceOwnedEnvironmentPrefixes).
  OPENAI_API_KEY: optionalNonEmptyString,
  // Override for an OpenAI-compatible third-party endpoint (OpenRouter,
  // self-hosted, etc.) instead of OpenAI's own API. Shared by every task
  // that selects PROVIDER=openai — there's one OpenAI-shaped endpoint per
  // instance, not one per task.
  OPENAI_BASE_URL: openAiBaseUrlWithDefault,
  GOOGLE_API_KEY: optionalNonEmptyString,

  // The main chatbot persona/reply model. Renamed from CHAT_* — see
  // buildChatConfiguration. Sibling namespace UTILITY_* below is the
  // separate, optional, fully-independent task for the standalone
  // structured-output calls (analyzeUserCustomization, summarizeDroppedExchanges).
  CHATBOT_MODEL: optionalNonEmptyString,
  // Ordered fallback models tried (in this order) after the primary when it
  // hits a 429/quota error — see ModelFallbackChain. Optional; primary-only
  // behavior is unchanged when unset.
  CHATBOT_FALLBACK_MODELS: fallbackModelsList,
  // Optional cheaper/smaller model for the two standalone structured-output
  // calls that aren't a chat reply (analyzeUserCustomization,
  // summarizeDroppedExchanges) — low-stakes, low-context extraction tasks
  // that don't need the primary reply model's quality. Unset means those
  // calls keep using the primary CHATBOT_MODEL/CHATBOT_FALLBACK_MODELS chain.
  // Superseded by UTILITY_* when that's configured (see buildUtilityChatConfiguration).
  CHATBOT_SUMMARY_MODEL: optionalNonEmptyString,
  CHATBOT_SUMMARY_FALLBACK_MODELS: fallbackModelsList,
  // Structured summary calls can use a different reasoning/output budget
  // from interactive replies. This matters for the Responses API because
  // max_output_tokens includes both hidden reasoning and visible JSON.
  CHATBOT_SUMMARY_REASONING_EFFORT: z.enum(["minimal", "low", "medium", "high"]).default("low"),
  // Reasoning effort for simple-contract participation decisions on the reply
  // route. Defaults to the summary effort so a decision is not as slow as a reply.
  CHATBOT_DECISION_REASONING_EFFORT: z.enum(["minimal", "low", "medium", "high"]).optional(),
  // Which participation decision contract runs by default; guilds and channels may override it.
  PARTICIPATION_DECISION_CONTRACT: z.enum(["legacy", "simple"]).default("legacy"),
  CHATBOT_SUMMARY_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(1).max(128_000).default(4_096),
  // Which vendor/protocol family to talk to. CHATBOT_MODE only applies (and
  // is only meaningful) when PROVIDER=openai — it picks the OpenAI wire
  // variant (generic Chat Completions vs. OpenAI's own Responses API).
  // Gemini has no such sub-variant, so CHATBOT_MODE is rejected when
  // PROVIDER=gemini rather than silently ignored — see validateProviderConfig.
  CHATBOT_PROVIDER: z.enum(["openai", "gemini"]).default("openai"),
  CHATBOT_MODE: z.enum(["chat_completions", "responses"]).optional(),
  CHATBOT_REASONING_EFFORT: z.enum(["minimal", "low", "medium", "high"]).default("low"),
  CHATBOT_VERBOSITY: z.enum(["low", "medium", "high"]).default("low"),
  CHATBOT_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(1).max(128_000).default(2_048),
  // Legacy OpenAI-only model name. Prefer the provider-independent
  // EMBEDDING_PROVIDER and EMBEDDING_MODEL settings below.
  CHATBOT_EMBEDDING_MODEL: optionalNonEmptyString,
  // Provider-independent replacement for CHATBOT_EMBEDDING_MODEL. The
  // legacy name remains accepted as an OpenAI model for compatibility.
  EMBEDDING_MODEL: optionalNonEmptyString,
  EMBEDDING_PROVIDER: z.enum(["openai", "gemini"]).default("openai"),
  // Gemini-only. 0 = thinking disabled, -1 = automatic; unset leaves the
  // model's own default budget in place — see GeminiChatProvider.
  CHATBOT_GEMINI_THINKING_BUDGET: z.coerce.number().int().min(-1).max(32_768).optional(),

  // Fully independent task for the two standalone structured-output calls
  // (analyzeUserCustomization, summarizeDroppedExchanges) — own model, can be
  // an entirely different provider from CHATBOT_* (credentials still come
  // from the shared OPENAI_API_KEY/GOOGLE_API_KEY above). All optional;
  // leaving every UTILITY_* var unset falls back to CHATBOT_*'s own
  // summary-model routing (CHATBOT_SUMMARY_MODEL), which in turn falls back
  // to the primary CHATBOT_MODEL chain — three-tier, no required config
  // change for anyone not using this.
  UTILITY_MODEL: optionalNonEmptyString,
  DECISION_MODEL: optionalNonEmptyString,
  DECISION_MODE: z.enum(["decisions", "chat_completions"]).default("chat_completions"),
  DECISION_REASONING_EFFORT: z.enum(["minimal", "low", "medium", "high"]).optional(),
  DECISION_API_KEY: optionalNonEmptyString,
  DECISION_BASE_URL: z.string().url().optional(),
  UTILITY_FALLBACK_MODELS: fallbackModelsList,
  UTILITY_PROVIDER: z.enum(["openai", "gemini"]).default("openai"),
  UTILITY_MODE: z.enum(["chat_completions", "responses"]).optional(),
  UTILITY_REASONING_EFFORT: z.enum(["minimal", "low", "medium", "high"]).default("low"),
  UTILITY_VERBOSITY: z.enum(["low", "medium", "high"]).default("low"),
  UTILITY_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(1).max(128_000).default(2_048),
  UTILITY_GEMINI_THINKING_BUDGET: z.coerce.number().int().min(-1).max(32_768).optional(),

  // The AI dungeon master for /dnd campaigns: its own model and credentials
  // (the shared OPENAI_API_KEY/GOOGLE_API_KEY pool). Unset means /dnd cannot
  // start a game. Reasoning effort "none" is the setting that met the
  // milestone 0 latency targets (docs/dnd-milestone-0-report.md).
  CAMPAIGN_MODEL: optionalNonEmptyString,
  CAMPAIGN_FALLBACK_MODELS: fallbackModelsList,
  CAMPAIGN_PROVIDER: z.enum(["openai", "gemini"]).default("openai"),
  CAMPAIGN_MODE: z.enum(["chat_completions", "responses"]).optional(),
  CAMPAIGN_REASONING_EFFORT: z.enum(["none", "low", "medium", "high", "xhigh", "max"]).default("none"),
  // "off" skips the second model call that reads each narration against the adventure (fewer calls, more invention may reach the table).
  CAMPAIGN_NARRATION_AUDIT: z.enum(["on", "off"]).default("on"),
  CAMPAIGN_GEMINI_THINKING_BUDGET: z.coerce.number().int().min(-1).max(32_768).optional(),
  // Campaign pictures: an OpenAI-compatible image model, its own connection
  // (the key and address default to OPENAI_API_KEY / OPENAI_BASE_URL, and are
  // never the chat's), and how many pictures one campaign may have made (default 12).
  CAMPAIGN_IMAGE_MODEL: optionalNonEmptyString,
  CAMPAIGN_IMAGE_API_KEY: optionalNonEmptyString,
  CAMPAIGN_IMAGE_BASE_URL: z.preprocess((value) => (value === "" ? undefined : value), z.string().url().optional()),
  CAMPAIGN_IMAGE_QUALITY: z.preprocess((value) => (value === "" ? undefined : value), z.enum(["low", "medium", "high", "auto"]).optional()),
  CAMPAIGN_PORTRAIT_MAX_PER_WINDOW: z.coerce.number().int().min(1).max(100).default(6),
  CAMPAIGN_PORTRAIT_WINDOW_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),

  // See MemoryEngineLimits in memory-engine.ts for what each of these
  // actually gates and the reasoning behind the defaults — the similarity
  // threshold in particular is model-dependent and should be recalibrated
  // if EMBEDDING_MODEL/EMBEDDING_PROVIDER isn't OpenAI text-embedding-3-small.
  MEMORY_MAX_SELECTED_CHARS: z.coerce.number().int().min(500).max(50_000)
    .default(defaultMemoryEngineLimits.maxSelectedChars),
  MEMORY_MAX_STATEMENT_CHARS: z.coerce.number().int().min(20).max(2_000)
    .default(defaultMemoryEngineLimits.maxStatementChars),
  MEMORY_MAX_SLOT_CHARS: z.coerce.number().int().min(5).max(200)
    .default(defaultMemoryEngineLimits.maxSlotChars),
  MEMORY_MAX_TOPIC_CHARS: z.coerce.number().int().min(5).max(200)
    .default(defaultMemoryEngineLimits.maxTopicChars),
  MEMORY_CONFLICT_SIMILARITY_THRESHOLD: z.coerce.number().min(0).max(1)
    .default(defaultMemoryEngineLimits.conflictSimilarityThreshold),
  MEMORY_IDENTITY_CANONICALIZATION_THRESHOLD: z.coerce.number().min(0).max(1)
    .default(defaultMemoryEngineLimits.identityCanonicalizationThreshold),
  MEMORY_MAX_RELATION_HOPS: z.coerce.number().int().min(0).max(5)
    .default(defaultMemoryEngineLimits.maxRelationHops),
  // Aggregate byte cap for all generated images attached across one Discord
  // delivery (one reply, possibly split into several messages — see
  // planImageDelivery). Discord's real per-request attachment limit varies
  // by server boost tier; this default is conservative enough for every
  // guild regardless of boost level. Raise it for a deployment where every
  // guild is known to be boosted.
  CHATBOT_MAX_GENERATED_IMAGE_BYTES: z.coerce.number().int().min(1).max(100 * 1024 * 1024)
    .default(generatedImageLimits.defaultMaxAggregateBytes),
  // RRF-scale weight (see MemoryEngineLimits.relationBoostWeight). Replaces
  // MEMORY_RELATION_HOP_BOOST_BASE, whose raw additive scale swamped ranking.
  MEMORY_RELATION_BOOST_WEIGHT: z.coerce.number().min(0).max(10)
    .default(defaultMemoryEngineLimits.relationBoostWeight),
  MEMORY_CANDIDATE_TTL_DAYS: z.coerce.number().min(1).max(365)
    .default(defaultMemoryEngineLimits.candidateTtlMs / (24 * 60 * 60 * 1_000)),
  MEMORY_RELEVANCE_EVAL_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0),
  MEMORY_RELEVANCE_EVAL_INCLUDE_PRIVATE: z.enum(["true", "false"]).default("false")
    .transform((value) => value === "true"),
});

export function loadConfiguration(
  source: NodeJS.ProcessEnv = process.env,
): ApplicationConfiguration {
  const parsed = environmentSchema.safeParse(
    resolveSharedPostgresEnvironment(resolveDefaultInstanceEnvironment(source)),
  );

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");

    throw new Error(`Invalid application configuration: ${details}`);
  }

  if (parsed.data.DECISION_MODE === "decisions") {
    if (parsed.data.DECISION_MODEL && parsed.data.DECISION_MODEL !== nativeDecisionModel) throw new Error(`DECISION_MODE=decisions requires DECISION_MODEL=${nativeDecisionModel}`);
    if (!parsed.data.DECISION_API_KEY && !parsed.data.OPENAI_API_KEY) throw new Error("Native Decisions requires DECISION_API_KEY or OPENAI_API_KEY");
  }

  if (parsed.data.MUSIC_BACKEND === "lavalink" && !parsed.data.LAVALINK_PASSWORD) {
    throw new Error(
      "Invalid application configuration: LAVALINK_PASSWORD is required when MUSIC_BACKEND=lavalink",
    );
  }
  if (parsed.data.MUSIC_BACKEND === "native" && !parsed.data.MUSIC_MEDIA_TOKEN) {
    throw new Error(
      "Invalid application configuration: MUSIC_MEDIA_TOKEN is required when MUSIC_BACKEND=native",
    );
  }

  if (parsed.data.PERSISTENCE_DRIVER === "postgres" && !parsed.data.DATABASE_URL) {
    throw new Error(
      "Invalid application configuration: DATABASE_URL is required when PERSISTENCE_DRIVER=postgres",
    );
  }
  if (parsed.data.PERSISTENCE_DRIVER === "postgres" && !parsed.data.INSTANCE_NAME) {
    throw new Error(
      "Invalid application configuration: INSTANCE_NAME is required when PERSISTENCE_DRIVER=postgres",
    );
  }

  validateProviderConfig(
    "CHATBOT",
    parsed.data.CHATBOT_MODEL,
    parsed.data.CHATBOT_PROVIDER,
    parsed.data.CHATBOT_MODE,
    parsed.data.CHATBOT_GEMINI_THINKING_BUDGET,
    parsed.data.OPENAI_API_KEY,
    parsed.data.GOOGLE_API_KEY,
  );

  const embeddingModel = parsed.data.EMBEDDING_MODEL ?? parsed.data.CHATBOT_EMBEDDING_MODEL;
  const embeddingProvider = parsed.data.CHATBOT_EMBEDDING_MODEL && !parsed.data.EMBEDDING_MODEL
    ? "openai"
    : parsed.data.EMBEDDING_PROVIDER;
  if (embeddingModel && embeddingProvider === "openai" && !parsed.data.OPENAI_API_KEY) {
    throw new Error(
      "Invalid application configuration: OPENAI_API_KEY is required when EMBEDDING_PROVIDER=openai and EMBEDDING_MODEL is set",
    );
  }
  if (embeddingModel && embeddingProvider === "gemini" && !parsed.data.GOOGLE_API_KEY) {
    throw new Error(
      "Invalid application configuration: GOOGLE_API_KEY is required when EMBEDDING_PROVIDER=gemini and EMBEDDING_MODEL is set",
    );
  }
  validateProviderConfig(
    "UTILITY",
    parsed.data.UTILITY_MODEL,
    parsed.data.UTILITY_PROVIDER,
    parsed.data.UTILITY_MODE,
    parsed.data.UTILITY_GEMINI_THINKING_BUDGET,
    parsed.data.OPENAI_API_KEY,
    parsed.data.GOOGLE_API_KEY,
  );
  validateProviderConfig(
    "CAMPAIGN",
    parsed.data.CAMPAIGN_MODEL,
    parsed.data.CAMPAIGN_PROVIDER,
    parsed.data.CAMPAIGN_MODE,
    parsed.data.CAMPAIGN_GEMINI_THINKING_BUDGET,
    parsed.data.OPENAI_API_KEY,
    parsed.data.GOOGLE_API_KEY,
  );

  return {
    instanceName: parsed.data.INSTANCE_NAME ?? null,
    environment: parsed.data.NODE_ENV,
    logLevel: parsed.data.LOG_LEVEL,
    discord: {
      token: parsed.data.DISCORD_TOKEN,
      applicationId: parsed.data.DISCORD_APPLICATION_ID,
      clientSecret: parsed.data.DISCORD_CLIENT_SECRET ?? null,
    },
    activity: {
      enabled: parsed.data.ACTIVITY_ENABLED,
      host: parsed.data.ACTIVITY_HOST,
      port: parsed.data.ACTIVITY_PORT,
    },
    ownerUserIds: new Set(parsed.data.BOT_OWNER_IDS),
    guildConfigurationDirectory: parsed.data.GUILD_CONFIG_DIRECTORY,
    runtimeDataDirectory: parsed.data.RUNTIME_DATA_DIRECTORY,
    persistence: {
      driver: parsed.data.PERSISTENCE_DRIVER,
      databaseUrl: parsed.data.DATABASE_URL ?? null,
    },
    lavalink: {
      host: parsed.data.LAVALINK_HOST,
      port: parsed.data.LAVALINK_PORT,
      password: parsed.data.LAVALINK_PASSWORD ?? "",
      secure: parsed.data.LAVALINK_SECURE,
    },
    music: {
      backend: parsed.data.MUSIC_BACKEND,
      mediaUrl: parsed.data.MUSIC_MEDIA_URL,
      mediaToken: parsed.data.MUSIC_MEDIA_TOKEN ?? "",
    },
    participationDecisionContract: parsed.data.PARTICIPATION_DECISION_CONTRACT,
    chat: buildChatConfiguration(parsed.data),
    utilityChat: buildUtilityChatConfiguration(parsed.data),
    decision: parsed.data.DECISION_MODEL || parsed.data.DECISION_MODE === "decisions" ? { model: parsed.data.DECISION_MODEL ?? nativeDecisionModel, mode: parsed.data.DECISION_MODE,
      ...(parsed.data.DECISION_REASONING_EFFORT ? { reasoningEffort: parsed.data.DECISION_REASONING_EFFORT } : {}),
      apiKey: parsed.data.DECISION_API_KEY ?? parsed.data.OPENAI_API_KEY ?? "",
      baseUrl: parsed.data.DECISION_BASE_URL ?? parsed.data.OPENAI_BASE_URL } : null,
    campaign: buildCampaignConfiguration(parsed.data),
    campaignNarrationAudit: parsed.data.CAMPAIGN_NARRATION_AUDIT === "on",
    campaignImages: buildCampaignImages(parsed.data),
    portraitGenerationLimit: { maxPerWindow: parsed.data.CAMPAIGN_PORTRAIT_MAX_PER_WINDOW, windowMinutes: parsed.data.CAMPAIGN_PORTRAIT_WINDOW_MINUTES },
    chatDelivery: {
      maxGeneratedImageAggregateBytes: parsed.data.CHATBOT_MAX_GENERATED_IMAGE_BYTES,
    },
    embeddings: embeddingModel
      ? embeddingProvider === "gemini"
        ? { provider: "gemini", apiKey: parsed.data.GOOGLE_API_KEY as string, model: embeddingModel }
        : {
            provider: "openai",
            apiKey: parsed.data.OPENAI_API_KEY as string,
            baseUrl: parsed.data.OPENAI_BASE_URL.replace(/\/$/, ""),
            model: embeddingModel,
          }
      : null,
    memory: {
      maxSelectedChars: parsed.data.MEMORY_MAX_SELECTED_CHARS,
      maxStatementChars: parsed.data.MEMORY_MAX_STATEMENT_CHARS,
      maxSlotChars: parsed.data.MEMORY_MAX_SLOT_CHARS,
      maxTopicChars: parsed.data.MEMORY_MAX_TOPIC_CHARS,
      conflictSimilarityThreshold: parsed.data.MEMORY_CONFLICT_SIMILARITY_THRESHOLD,
      identityCanonicalizationThreshold: parsed.data.MEMORY_IDENTITY_CANONICALIZATION_THRESHOLD,
      maxRelationHops: parsed.data.MEMORY_MAX_RELATION_HOPS,
      relationBoostWeight: parsed.data.MEMORY_RELATION_BOOST_WEIGHT,
      candidateTtlMs: parsed.data.MEMORY_CANDIDATE_TTL_DAYS * 24 * 60 * 60 * 1_000,
      relevanceEvalSampleRate: parsed.data.MEMORY_RELEVANCE_EVAL_SAMPLE_RATE,
      relevanceEvalIncludePrivate: parsed.data.MEMORY_RELEVANCE_EVAL_INCLUDE_PRIVATE,
    },
  };
}

// A task (CHATBOT_*/UTILITY_*) is "enabled" only when its MODEL is set — the
// vendor credential is resolved separately from the shared OPENAI_API_KEY/
// GOOGLE_API_KEY pool, so it's never itself the enable/disable switch. Fields
// that only apply to the *other* provider (CHATBOT_MODE for gemini,
// CHATBOT_GEMINI_THINKING_BUDGET for openai) are rejected outright rather
// than silently ignored, so a mismatched config fails at startup instead of
// quietly doing something other than what was configured.
function validateProviderConfig(
  namespace: "CHATBOT" | "UTILITY" | "CAMPAIGN",
  model: string | undefined,
  provider: "openai" | "gemini",
  mode: "chat_completions" | "responses" | undefined,
  geminiThinkingBudget: number | undefined,
  openaiApiKey: string | undefined,
  googleApiKey: string | undefined,
): void {
  if (provider === "gemini" && mode !== undefined) {
    throw new Error(
      `Invalid application configuration: ${namespace}_MODE is not applicable when ${namespace}_PROVIDER=gemini`,
    );
  }
  if (provider === "openai" && geminiThinkingBudget !== undefined) {
    throw new Error(
      `Invalid application configuration: ${namespace}_GEMINI_THINKING_BUDGET is only applicable when ${namespace}_PROVIDER=gemini`,
    );
  }
  if (!model) return;
  if (provider === "gemini" && !googleApiKey) {
    throw new Error(
      `Invalid application configuration: GOOGLE_API_KEY is required when ${namespace}_PROVIDER=gemini and ${namespace}_MODEL is set`,
    );
  }
  if (provider === "openai" && !openaiApiKey) {
    throw new Error(
      `Invalid application configuration: OPENAI_API_KEY is required when ${namespace}_PROVIDER=openai and ${namespace}_MODEL is set`,
    );
  }
}

function buildChatConfiguration(
  data: z.infer<typeof environmentSchema>,
): ApplicationConfiguration["chat"] {
  if (!data.CHATBOT_MODEL) return null;
  const models = [data.CHATBOT_MODEL, ...data.CHATBOT_FALLBACK_MODELS];
  // Falls back to the primary chain when unset, so leaving
  // CHATBOT_SUMMARY_MODEL unconfigured is byte-for-byte today's behavior.
  const summaryModels = data.CHATBOT_SUMMARY_MODEL
    ? [data.CHATBOT_SUMMARY_MODEL, ...data.CHATBOT_SUMMARY_FALLBACK_MODELS]
    : models;
  const maxOutputTokens = data.CHATBOT_MAX_OUTPUT_TOKENS;
  const summaryMaxOutputTokens = data.CHATBOT_SUMMARY_MAX_OUTPUT_TOKENS;

  if (data.CHATBOT_PROVIDER === "gemini") {
    return {
      provider: "gemini",
      // validateProviderConfig already guarantees this is set.
      apiKey: data.GOOGLE_API_KEY as string,
      models,
      summaryModels,
      summaryMaxOutputTokens,
      maxOutputTokens,
      thinkingBudget: data.CHATBOT_GEMINI_THINKING_BUDGET ?? null,
    };
  }
  const apiKey = data.OPENAI_API_KEY as string;
  const baseUrl = data.OPENAI_BASE_URL.replace(/\/$/, "");
  if ((data.CHATBOT_MODE ?? "chat_completions") === "responses") {
    return {
      provider: "openai-responses",
      apiKey,
      baseUrl,
      models,
      summaryModels,
      summaryMaxOutputTokens,
      summaryReasoningEffort: data.CHATBOT_SUMMARY_REASONING_EFFORT,
      decisionReasoningEffort: data.CHATBOT_DECISION_REASONING_EFFORT ?? data.CHATBOT_SUMMARY_REASONING_EFFORT,
      reasoningEffort: data.CHATBOT_REASONING_EFFORT,
      verbosity: data.CHATBOT_VERBOSITY,
      maxOutputTokens,
    };
  }
  return {
    provider: "openai-compatible",
    apiKey,
    baseUrl,
    models,
    summaryModels,
    summaryMaxOutputTokens,
    maxOutputTokens,
  };
}

// The AI dungeon master's model (CAMPAIGN_*): the same provider families as
// the chat tasks, but campaign calls are structured JSON with a reasoning
// effort that includes "none", so it has its own small shape.
function buildCampaignConfiguration(data: z.infer<typeof environmentSchema>): ApplicationConfiguration["campaign"] {
  if (!data.CAMPAIGN_MODEL) return null;
  const models = [data.CAMPAIGN_MODEL, ...data.CAMPAIGN_FALLBACK_MODELS];
  if (data.CAMPAIGN_PROVIDER === "gemini") {
    return { provider: "gemini", apiKey: data.GOOGLE_API_KEY as string, models, thinkingBudget: data.CAMPAIGN_GEMINI_THINKING_BUDGET ?? null };
  }
  const apiKey = data.OPENAI_API_KEY as string;
  const baseUrl = data.OPENAI_BASE_URL.replace(/\/$/, "");
  if ((data.CAMPAIGN_MODE ?? "responses") === "responses") {
    return { provider: "openai-responses", apiKey, baseUrl, models, reasoningEffort: data.CAMPAIGN_REASONING_EFFORT };
  }
  return { provider: "openai-compatible", apiKey, baseUrl, models };
}

function buildCampaignImages(data: z.infer<typeof environmentSchema>): NonNullable<ApplicationConfiguration["campaignImages"]> | null {
  // The campaign has its own connection; the shared OpenAI key and address are only its default.
  const apiKey = data.CAMPAIGN_IMAGE_API_KEY ?? data.OPENAI_API_KEY;
  if (!data.CAMPAIGN_IMAGE_MODEL || !apiKey) return null;
  return {
    apiKey,
    baseUrl: (data.CAMPAIGN_IMAGE_BASE_URL ?? data.OPENAI_BASE_URL).replace(/\/$/, ""),
    model: data.CAMPAIGN_IMAGE_MODEL,
    ...(data.CAMPAIGN_IMAGE_QUALITY === undefined ? {} : { quality: data.CAMPAIGN_IMAGE_QUALITY }),
  };
}

// Mirrors buildChatConfiguration's shape/branching but for the fully
// independent UTILITY_* task — no summaryModels/embedding configuration here, since
// this config block IS the summary/utility model; it doesn't need further
// sub-routing, and embeddings stay tied to the main chatbot config.
function buildUtilityChatConfiguration(
  data: z.infer<typeof environmentSchema>,
): ApplicationConfiguration["utilityChat"] {
  if (!data.UTILITY_MODEL) return null;
  const models = [data.UTILITY_MODEL, ...data.UTILITY_FALLBACK_MODELS];
  const maxOutputTokens = data.UTILITY_MAX_OUTPUT_TOKENS;

  if (data.UTILITY_PROVIDER === "gemini") {
    return {
      provider: "gemini",
      apiKey: data.GOOGLE_API_KEY as string,
      models,
      maxOutputTokens,
      thinkingBudget: data.UTILITY_GEMINI_THINKING_BUDGET ?? null,
    };
  }
  const apiKey = data.OPENAI_API_KEY as string;
  const baseUrl = data.OPENAI_BASE_URL.replace(/\/$/, "");
  if ((data.UTILITY_MODE ?? "chat_completions") === "responses") {
    return {
      provider: "openai-responses",
      apiKey,
      baseUrl,
      models,
      reasoningEffort: data.UTILITY_REASONING_EFFORT,
      verbosity: data.UTILITY_VERBOSITY,
      maxOutputTokens,
    };
  }
  return {
    provider: "openai-compatible",
    apiKey,
    baseUrl,
    models,
    maxOutputTokens,
  };
}
