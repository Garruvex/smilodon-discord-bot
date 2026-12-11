import type { CampaignChronicler, CampaignNarrationAuditor, CampaignSceneNoteJudge } from "../ports/dm-ports.js";
import type { StructuredModelClient } from "../ports/structured-model-client.js";
import { LlmCampaignChronicler } from "./llm-chronicler.js";
import { LlmNarrationAuditor } from "./llm-narration-auditor.js";
import { LlmSceneNoteJudge } from "./llm-scene-note-judge.js";

// The model-backed helpers a DM job worker runs beside the planner and narrator. Production and the
// harness both build them here, so a harness run pays for and exercises what a live game does.
export interface DmExtras {
  readonly chronicler: CampaignChronicler;
  readonly noteJudge: CampaignSceneNoteJudge;
  readonly auditor?: CampaignNarrationAuditor;
}

export interface DmExtrasOptions {
  readonly client: StructuredModelClient;
  readonly cacheKey?: string;
  // Off only when a server turned the narration audit off.
  readonly narrationAudit: boolean;
}

export function createDmExtras(options: DmExtrasOptions): DmExtras {
  const shared = { client: options.client, ...(options.cacheKey === undefined ? {} : { cacheKey: options.cacheKey }) };
  return {
    chronicler: new LlmCampaignChronicler(shared),
    noteJudge: new LlmSceneNoteJudge(shared),
    ...(options.narrationAudit ? { auditor: new LlmNarrationAuditor(shared) } : {}),
  };
}
