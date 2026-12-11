import { describe, expect, it } from "vitest";

import { createCallRecorder, runHarness } from "../../../src/application/campaign/harness/campaign-harness.js";
import { defaultHarnessPlayers } from "../../../src/application/campaign/harness/harness-personas.js";
import { summarizeRun } from "../../../src/application/campaign/harness/harness-report.js";
import { RuleBasedPlanner, TemplateNarrator } from "../../../src/application/campaign/harness/rule-based-dm.js";
import type { DmExtras } from "../../../src/application/campaign/dm/dm-extras.js";
import type { StructuredModelClient } from "../../../src/application/campaign/ports/structured-model-client.js";
import { SeededRandomSource } from "../../../src/application/campaign/random/seeded-random-source.js";
import { RulesetCatalog } from "../../../src/application/campaign/rules/ruleset-catalog.js";
import { enSrd51Glossary } from "../../../src/application/i18n/campaign/glossary/en/srd-5.1.js";
import { loadStarterAdventure } from "../../../src/infrastructure/campaign/starter-adventures.js";
import { InMemoryCampaignStore } from "../../../src/infrastructure/persistence/campaign/in-memory-campaign-store.js";
import { ruleset } from "../../domain/campaign/campaign-fixtures.js";

const usage = (input: number): { inputTokens: number; outputTokens: number; cachedInputTokens: number } => ({ inputTokens: input, outputTokens: 1, cachedInputTokens: 0 });
const tick = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("harness call recording", () => {
  it("attributes overlapping calls to the call that made them", async () => {
    const recorder = createCallRecorder(() => 0);
    const slow = recorder.time("planner", 1, 0, async () => {
      await tick(20);
      recorder.observe({ call: "planner", model: "slow-model", promptVersion: "p", usage: usage(100) });
    });
    const fast = recorder.time("narrator", 1, 0, async () => {
      await tick(1);
      recorder.observe({ call: "narrator", model: "fast-model", promptVersion: "n", usage: usage(7) });
    });
    await Promise.all([slow, fast]);
    expect(recorder.calls.map((call) => [call.call, call.model, call.usage?.inputTokens])).toEqual([
      ["narrator", "fast-model", 7],
      ["planner", "slow-model", 100],
    ]);
  });

  it("sums a helper's model calls through the observed client and names its prompt version", async () => {
    const recorder = createCallRecorder(() => 0);
    const client: StructuredModelClient = { name: "fake", generate: () => Promise.resolve({ text: "{}", model: "helper-model", usage: usage(10) }) };
    const observed = recorder.observeClient(client);
    await recorder.time("auditor", 2, 0, async () => {
      await observed.generate({ system: "", user: "", schemaName: "s", jsonSchema: {}, maxOutputTokens: 1, timeoutMs: 1 });
      await observed.generate({ system: "", user: "", schemaName: "s", jsonSchema: {}, maxOutputTokens: 1, timeoutMs: 1 });
    }, "narration-auditor-2");
    expect(recorder.calls).toEqual([expect.objectContaining({ call: "auditor", model: "helper-model", promptVersion: "narration-auditor-2",
      usage: { inputTokens: 20, outputTokens: 2, cachedInputTokens: 0 } })]);
  });

  it("runs the DM extras a model-backed run returns and reports their calls", async () => {
    const content = ruleset().content;
    const client: StructuredModelClient = { name: "fake", generate: () => Promise.resolve({ text: "{}", model: "extras-model", usage: usage(5) }) };
    const asked = { chronicle: 0, judge: 0, audit: 0 };
    const run = await runHarness({
      adventure: loadStarterAdventure().en,
      players: defaultHarnessPlayers,
      dm: (_observe, observeClient) => {
        const observed = observeClient(client);
        const generate = (): Promise<unknown> => observed.generate({ system: "", user: "", schemaName: "s", jsonSchema: {}, maxOutputTokens: 1, timeoutMs: 1 });
        const extras: DmExtras = {
          chronicler: { chronicle: async () => { asked.chronicle += 1; await generate(); return { summary: "So far.", facts: [] }; } },
          noteJudge: { judge: async () => { asked.judge += 1; await generate(); return []; } },
          auditor: { audit: async () => { asked.audit += 1; await generate(); return []; } },
        };
        return { planner: new RuleBasedPlanner(), narrator: new TemplateNarrator(), extras };
      },
      random: new SeededRandomSource(3),
      rulesets: new RulesetCatalog([content]),
      rulesetPin: { rulesetId: content.rulesetId, rulesetVersion: content.version, houseRules: {} },
      glossary: enSrd51Glossary,
      unitOfWork: new InMemoryCampaignStore(),
      rounds: 6,
      measure: () => 0,
    });
    const extrasCalls = run.calls.filter((call) => call.call === "chronicler" || call.call === "noteJudge" || call.call === "auditor");
    expect(asked.chronicle + asked.judge + asked.audit).toBeGreaterThan(0);
    expect(extrasCalls).toHaveLength(asked.chronicle + asked.judge + asked.audit);
    expect(extrasCalls.every((call) => call.model === "extras-model" && call.usage?.inputTokens === 5)).toBe(true);
    const report = summarizeRun(run);
    expect(report.usage.auditor.inputTokens + report.usage.chronicler.inputTokens + report.usage.noteJudge.inputTokens).toBe(5 * extrasCalls.length);
  });
});
