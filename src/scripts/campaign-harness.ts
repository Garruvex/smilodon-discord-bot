import "dotenv/config";

import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { createDmExtras } from "../application/campaign/dm/dm-extras.js";
import { chroniclerPromptVersion } from "../application/campaign/dm/llm-chronicler.js";
import {
  dialoguePromptVersion, flourishPromptVersion, hazardPromptVersion, LlmCampaignNarrator, LlmCampaignPlanner, narratorPromptVersion,
  plannerPromptVersion, tradePromptVersion, utilityCastPromptVersion,
} from "../application/campaign/dm/llm-dm.js";
import { narrationAuditorPromptVersion } from "../application/campaign/dm/llm-narration-auditor.js";
import { sceneNoteJudgePromptVersion } from "../application/campaign/dm/llm-scene-note-judge.js";
import { parseAdventureDocument, type AdventureDocument } from "../application/campaign/adventures/adventure-document.js";
import { adventureLimits } from "../application/campaign/adventures/adventure-validator.js";
import { runHarness, type HarnessOptions } from "../application/campaign/harness/campaign-harness.js";
import { adversarialHarnessPlayers, defaultHarnessPlayers } from "../application/campaign/harness/harness-personas.js";
import { LlmHarnessPlayer, simulatedCast } from "../application/campaign/harness/llm-player.js";
import { renderReport, summarizeRun, type TokenPricing } from "../application/campaign/harness/harness-report.js";
import { RuleBasedPlanner, TemplateNarrator } from "../application/campaign/harness/rule-based-dm.js";
import type { StructuredModelClient } from "../application/campaign/ports/structured-model-client.js";
import { SeededRandomSource } from "../application/campaign/random/seeded-random-source.js";
import { RulesetCatalog } from "../application/campaign/rules/ruleset-catalog.js";
import { enSrd51Glossary } from "../application/i18n/campaign/glossary/en/srd-5.1.js";
import { zhTwSrd51Glossary } from "../application/i18n/campaign/glossary/zh-TW/srd-5.1.js";
import type { CampaignLanguage } from "../domain/campaign/adventure/adventure-bible.js";
import { buildSrd51 } from "../domain/campaign/content/srd-5.1/index.js";
import { milestone0Capabilities } from "../domain/campaign/rules/capabilities.js";
import { GeminiStructuredClient } from "../infrastructure/campaign/llm/gemini-structured-client.js";
import { OpenAiCompatibleStructuredClient } from "../infrastructure/campaign/llm/openai-compatible-structured-client.js";
import { OpenAiResponsesStructuredClient } from "../infrastructure/campaign/llm/openai-responses-structured-client.js";
import { RecordingStructuredClient, ReplayStructuredClient, type RecordedCall } from "../infrastructure/campaign/llm/recorded-structured-client.js";
import { loadStarterAdventure } from "../infrastructure/campaign/starter-adventures.js";
import Database from "better-sqlite3";

import { SqliteCampaignStore } from "../infrastructure/persistence/campaign/sqlite-campaign-store.js";
import { InMemoryCampaignStore } from "../infrastructure/persistence/campaign/in-memory-campaign-store.js";

// Plays the starter adventure (or --adventure) headlessly and prints a report (plan §12).
// With a model it runs the same DM helpers production does (chronicler, scene-note judge, narration
// auditor). Image and delivery workers are left out on purpose: they post to Discord and have their own tests.
//
// Offline, deterministic (the default):
//   npm run campaign:harness -- --language both --rounds 8 --seed 1
// With a real model (keys from OPENAI_API_KEY / OPENAI_BASE_URL / GOOGLE_API_KEY):
//   npm run campaign:harness -- --dm openai-responses --model gpt-5-mini --narrator-model gpt-5-nano \
//     --input-price 0.25 --cached-price 0.025 --output-price 2 --out harness.md
const usage =
  "Usage: campaign-harness [--language en|zh-TW|both] [--rounds N] [--seed N] [--out file.md]\n" +
  "  [--dm offline|openai-responses|openai-compatible|gemini] [--model a,b] [--narrator-model a,b]\n" +
  "  [--reasoning-effort none|minimal|low|medium|high|xhigh|max] [--thinking-budget N]\n" +
  "  [--cast scripted|adversarial|simulated]  (simulated needs --dm openai-responses|openai-compatible|gemini)\n" +
  "  [--cache-key name]  (send a provider prompt-cache key)\n" +
  "  [--record calls.json] [--replay calls.json]  (save or replay every model call; a replay costs nothing)\n" +
  "  [--adventure file.yaml]  (play one language edition of an adventure file instead of the starter adventure)\n" +
  "  [--no-audit]  (leave the narration auditor out, as a server that turned it off would)\n" +
  "  [--db file.sqlite]  (store the game in a SQLite file; one file per language run, the language is added to the name)\n" +
  "  [--input-price USD/M] [--cached-price USD/M] [--output-price USD/M]\n";

const { values } = parseArgs({
  options: {
    language: { type: "string", default: "both" },
    rounds: { type: "string", default: "8" },
    seed: { type: "string", default: "1" },
    out: { type: "string" },
    db: { type: "string" },
    adventure: { type: "string" },
    "no-audit": { type: "boolean", default: false },
    cast: { type: "string", default: "scripted" },
    record: { type: "string" },
    "cache-key": { type: "string" },
    replay: { type: "string" },
    dm: { type: "string", default: "offline" },
    model: { type: "string" },
    "narrator-model": { type: "string" },
    "reasoning-effort": { type: "string" },
    "thinking-budget": { type: "string" },
    "input-price": { type: "string" },
    "cached-price": { type: "string" },
    "output-price": { type: "string" },
  },
});

function fail(message: string): never {
  process.stderr.write(`${message}\n${usage}`);
  process.exit(1);
}

const languages: readonly CampaignLanguage[] =
  values.language === "both" ? ["en", "zh-TW"] : values.language === "en" || values.language === "zh-TW" ? [values.language] : [];
const rounds = Number(values.rounds);
const seed = Number(values.seed);
if (languages.length === 0 || !Number.isInteger(rounds) || rounds < 1 || !Number.isInteger(seed)) fail("Invalid arguments.");

function models(list: string | undefined): readonly string[] {
  return (list ?? "").split(",").map((model) => model.trim()).filter(Boolean);
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") fail(`${name} is required for --dm ${values.dm}.`);
  return value;
}

const recorders: RecordingStructuredClient[] = [];
let replayClient: ReplayStructuredClient | null = null;

function createClient(modelList: readonly string[]): StructuredModelClient {
  if (values.replay !== undefined) {
    replayClient ??= new ReplayStructuredClient(readRecording(values.replay));
    return replayClient;
  }
  const client = createLiveClient(modelList);
  if (values.record === undefined) return client;
  const recorder = new RecordingStructuredClient(client);
  recorders.push(recorder);
  return recorder;
}

function createLiveClient(modelList: readonly string[]): StructuredModelClient {
  const effort = values["reasoning-effort"];
  if (effort !== undefined && !["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(effort)) fail("Invalid --reasoning-effort.");
  const baseUrl = (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, "");
  switch (values.dm) {
    case "openai-responses":
      return new OpenAiResponsesStructuredClient({
        baseUrl,
        apiKey: requireEnv("OPENAI_API_KEY"),
        models: modelList,
        ...(effort === undefined ? {} : { reasoningEffort: effort as "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" }),
      });
    case "openai-compatible":
      return new OpenAiCompatibleStructuredClient({ baseUrl, apiKey: requireEnv("OPENAI_API_KEY"), models: modelList });
    case "gemini": {
      const budget = values["thinking-budget"];
      return new GeminiStructuredClient({
        apiKey: requireEnv("GOOGLE_API_KEY"),
        models: modelList,
        ...(budget === undefined ? {} : { thinkingBudget: Number(budget) }),
      });
    }
    default:
      return fail(`Unknown --dm ${values.dm}.`);
  }
}

if (values.dm === "offline" && (values.replay !== undefined || values.record !== undefined || values.cast === "simulated")) {
  fail("--record, --replay, and --cast simulated need a model: pass --dm and --model.");
}
if (!["scripted", "adversarial", "simulated"].includes(values.cast ?? "")) fail("Invalid --cast.");
const plannerModels = models(values.model);
if (values.dm !== "offline" && plannerModels.length === 0) fail(`--model is required for --dm ${values.dm}.`);
const plannerClient = values.dm === "offline" ? null : createClient(plannerModels);

const cacheOption = values["cache-key"] === undefined ? {} : { cacheKey: values["cache-key"] };

function createDm(): HarnessOptions["dm"] {
  if (plannerClient === null) return () => ({ planner: new RuleBasedPlanner(), narrator: new TemplateNarrator() });
  const narratorModels = models(values["narrator-model"]);
  const narratorClient = narratorModels.length > 0 ? createClient(narratorModels) : plannerClient;
  return (observe, observeClient) => ({
    planner: new LlmCampaignPlanner({ client: plannerClient, onCall: observe, ...cacheOption }),
    narrator: new LlmCampaignNarrator({ client: narratorClient, onCall: observe, ...cacheOption }),
    // Production runs these on its one campaign model; the planner's model stands in for it here.
    extras: createDmExtras({ client: observeClient(plannerClient), narrationAudit: values["no-audit"] !== true, ...cacheOption }),
  });
}

// Every prompt a run can send, so a recording says which prompts it answers.
const promptVersions = [plannerPromptVersion, narratorPromptVersion, flourishPromptVersion, tradePromptVersion, dialoguePromptVersion,
  utilityCastPromptVersion, hazardPromptVersion, chroniclerPromptVersion, sceneNoteJudgePromptVersion, narrationAuditorPromptVersion];

interface RecordingFile {
  readonly meta: { readonly model: readonly string[]; readonly narratorModel: readonly string[]; readonly promptVersions: readonly string[];
    readonly recordedAt: string; readonly gitSha: string | null };
  readonly calls: readonly RecordedCall[];
}

// Reads a recording: the current { meta, calls } form, or the older bare array of calls.
function readRecording(path: string): RecordedCall[] {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as RecordedCall[] | RecordingFile;
  if (Array.isArray(parsed)) {
    process.stderr.write(`${path} has no metadata (an older recording); it may answer prompts that have since changed.\n`);
    return parsed;
  }
  const missing = promptVersions.filter((version) => !parsed.meta.promptVersions.includes(version));
  if (missing.length > 0) process.stderr.write(`${path} was recorded with other prompt versions; changed: ${missing.join(", ")}. Re-record if replay fails.\n`);
  return [...parsed.calls];
}

function gitSha(): string | null {
  try { return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch { return null; }
}

function loadAdventure(): Readonly<Record<CampaignLanguage, AdventureDocument>> {
  if (values.adventure === undefined) return loadStarterAdventure();
  if (statSync(values.adventure).size > adventureLimits.maxBytes) fail(`${values.adventure} is larger than ${adventureLimits.maxBytes} bytes, the upload limit.`);
  const document = parseAdventureDocument(readFileSync(values.adventure, "utf8"));
  return { [document.bible.language]: document } as Record<CampaignLanguage, AdventureDocument>;
}

function pricing(): TokenPricing | undefined {
  const input = values["input-price"];
  const output = values["output-price"];
  if (input === undefined || output === undefined) return undefined;
  const parsed = { input: Number(input), cachedInput: Number(values["cached-price"] ?? input), output: Number(output) };
  if (Object.values(parsed).some((price) => !Number.isFinite(price) || price < 0)) fail("Invalid prices.");
  return parsed;
}

function store(language: string): InMemoryCampaignStore | SqliteCampaignStore {
  if (values.db === undefined) return new InMemoryCampaignStore();
  return new SqliteCampaignStore(new Database(values.db.replace(/(\.sqlite)?$/, `-${language}$1`)));
}

const glossaries = { en: enSrd51Glossary, "zh-TW": zhTwSrd51Glossary } as const;
const content = buildSrd51({ capabilities: milestone0Capabilities, glossaries: [enSrd51Glossary, zhTwSrd51Glossary] });
const adventure: Partial<Record<CampaignLanguage, AdventureDocument>> = loadAdventure();
// An adventure file holds one edition: only that language is played.
const playedLanguages = languages.filter((language) => adventure[language] !== undefined);
if (playedLanguages.length === 0) fail("The adventure has no edition in the requested --language.");
const dm = createDm();

function cast(): HarnessOptions["players"] {
  if (values.cast === "adversarial") return adversarialHarnessPlayers;
  if (values.cast === "simulated" && plannerClient !== null) return simulatedCast.map((persona) => new LlmHarnessPlayer(persona, plannerClient));
  return defaultHarnessPlayers;
}
const prices = pricing();
const reports: string[] = [];
let problems = 0;

for (const language of playedLanguages) {
  const edition = adventure[language];
  if (edition === undefined) continue;
  const run = await runHarness({
    adventure: edition,
    players: cast(),
    dm,
    random: new SeededRandomSource(seed),
    rulesets: new RulesetCatalog([content]),
    rulesetPin: { rulesetId: content.rulesetId, rulesetVersion: content.version, houseRules: {} },
    glossary: glossaries[language],
    unitOfWork: store(language),
    rounds,
  });
  const report = summarizeRun(run, prices);
  problems += report.leaks.length + report.simplifiedCharacters.length;
  reports.push(renderReport(run, report));
}

const output = `${reports.join("\n\n---\n\n")}\n`;
if (values.out === undefined) process.stdout.write(output);
else {
  writeFileSync(values.out, output, "utf8");
  process.stdout.write(`Wrote ${values.out}\n`);
}
if (values.record !== undefined) {
  const recording: RecordingFile = {
    meta: { model: plannerModels, narratorModel: models(values["narrator-model"]), promptVersions, recordedAt: new Date().toISOString(), gitSha: gitSha() },
    calls: recorders.flatMap((recorder) => recorder.calls),
  };
  writeFileSync(values.record, JSON.stringify(recording), "utf8");
  process.stdout.write(`Recorded ${recorders.flatMap((recorder) => recorder.calls).length} model calls to ${values.record}\n`);
}
if (problems > 0) process.exitCode = 1;
