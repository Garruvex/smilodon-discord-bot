import type { PlannedEffect } from "../commands/campaign-command.js";
import type { CampaignState, RoundState } from "../state/campaign-state.js";

// Which of a round's planned effects fire, given the checks it made. Kept apart from round-plan.ts
// so rounds.ts can read it without importing the planner (which imports rounds.ts).
export function firedEffects(state: CampaignState, round: RoundState): readonly PlannedEffect[] {
  return round.effects.filter(({ when }) => {
    if (when.kind === "always") return true;
    if (when.kind === "groupCheck") {
      const made = Object.values(state.checks).filter((candidate) => candidate.roundNumber === round.number && candidate.result != null);
      const passed = made.filter((candidate) => candidate.result?.success === true).length;
      return made.length > 0 && (passed * 2 >= made.length) === when.success;
    }
    if (when.kind === "anyCheck") {
      const results = when.characterIds.flatMap((characterId) => {
        const result = Object.values(state.checks).find((candidate) => candidate.roundNumber === round.number && candidate.characterId === characterId)?.result;
        return result == null ? [] : [result];
      });
      if (results.length === 0) return false;
      if (!when.success) return results.every((result) => !result.success);
      return results.some((result) => result.success && (when.atLeast === undefined || result.roll.total >= when.atLeast));
    }
    const check = Object.values(state.checks).find((candidate) => candidate.roundNumber === round.number && candidate.characterId === when.characterId);
    return check?.result != null && check.result.success === when.success;
  });
}
