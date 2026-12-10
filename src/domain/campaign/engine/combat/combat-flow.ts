// The combat engine's entry points: the command dispatch and roll routing. The checks every hero action shares (whose turn it is, who
// may act for whom) live in encounter-queries, the fight's end in encounter-lifecycle. The rest is split by what it does: encounter-start,
// turn-flow, movement, combat-actions, death-saves, resolution, reactions. Other engine modules import from here; combat modules do not.
import { passivePerception } from "../../character/character-sheet.js";
import type { CombatCommand } from "../../commands/campaign-command.js";
import { assertNever } from "../../core/assert-never.js";
import type { RollId } from "../../core/ids.js";
import { isPresent, type EncounterState } from "../../combat/combat-state.js";
import { costProblem, engageProblem, moveProblem, withdrawProblem } from "../../combat/turn-rules.js";
import { engageCost, withdrawCost } from "../../combat/positioning.js";
import { resultMatchesSpec, type RollResult } from "../../dice/roll-spec.js";
import type { Decision } from "../decision.js";
import type { Rejection } from "../rejection.js";
import { maxNarrationLength } from "../narration-limits.js";
import { changeShieldInCombat, useItemInCombat } from "./combat-gear.js";
import { recordTriggerRoll } from "./effect-triggers.js";
import { answerReaction, reactionTimerExpired } from "./reactions.js";
import { answerSmite, smiteTimerExpired } from "./smite.js";
import { recordResolutionRoll } from "./resolution.js";
import { initiativeOrder, startEncounter } from "./encounter-start.js";
import { weaponTargets } from "../../combat/legal-targets.js";
import { castSpell, declareWeaponAttack, useFeature } from "./combat-actions.js";
import { answerOpportunityAttack, opportunityAttackTimerExpired, startMove } from "./movement.js";
import { resolveDeathSave } from "./death-saves.js";
import { beginTurn, endTurn, resumeAfterTriggers, turnTimerExpired } from "./turn-flow.js";
import { wildShape } from "./wild-shape.js";
export { beginEncounter, encounterProblems } from "./encounter-start.js";
export { afterResolution } from "./movement.js";
export { awayRestriction, isProtected, onMemberAway } from "./death-saves.js";
export { rearmedTurnDeadline, resumeCombat } from "./turn-flow.js";
export { activeEncounter, currentOf, isPlayerControlled, mayActFor, turnTimerId, withHeroTurn } from "./encounter-queries.js";
export { endIfDecided, experienceShares, goldShares } from "./encounter-lifecycle.js";
import { activeEncounter, withHeroTurn } from "./encounter-queries.js";

export function handleCombatCommand(decision: Decision, command: CombatCommand): Rejection | null {
  switch (command.kind) {
    case "startEncounter":
      return startEncounter(decision, command.spec);
    case "combatMove":
      return withHeroTurn(decision, command.combatantId, (hero, encounter) => {
        const checked = moveProblem(encounter, hero, command.zoneId, decision.ctx.rules.content);
        if ("problem" in checked) return checked.problem;
        startMove(decision, hero, "move", command.zoneId, checked.value.feet, null);
        return null;
      });
    case "combatEngage":
      return withHeroTurn(decision, command.combatantId, (hero, encounter) => {
        const problem = engageProblem(encounter, hero, command.targetId, decision.ctx.rules.content);
        if (problem !== null) return problem;
        decision.emit({ kind: "combatantEngaged", combatantId: hero.id, targetId: command.targetId, feet: engageCost });
        return null;
      });
    case "combatWithdraw":
      return withHeroTurn(decision, command.combatantId, (hero, encounter) => {
        const problem = withdrawProblem(encounter, hero, decision.ctx.rules.content);
        if (problem !== null) return problem;
        startMove(decision, hero, "withdraw", null, withdrawCost, null);
        return null;
      });
    case "combatAttack":
      return withHeroTurn(decision, command.combatantId, (hero) => {
        const option = hero.attacks.find((attack) => attack.weapon === command.weapon);
        if (option === undefined) return { code: "unknownWeapon" };
        // Whirlwind Attack: a melee swing also strikes every other foe the hero is in melee with.
        const encounter = activeEncounter(decision);
        const sweep = encounter !== null && option.range.kind === "melee" && hero.traits.some((trait) => trait.kind === "whirlwind") ? weaponTargets(encounter, hero, option, decision.ctx.rules.content).map((foe) => foe.id).filter((id) => id !== command.targetId) : [];
        return declareWeaponAttack(decision, hero, command.targetId, option, "action", command.smiteSlot, undefined, command.offHand === true ? [] : sweep, command.offHand === true, command.nonlethal === true);
      });
    case "combatCast":
      return withHeroTurn(decision, command.combatantId, (hero, encounter) =>
        castSpell(decision, encounter, hero, command.spellId, command.slotLevel, command.targetIds, command.zoneId),
      );
    case "combatUseItem":
      return useItemInCombat(decision, command.combatantId, command.itemId);
    case "combatShield":
      return changeShieldInCombat(decision, command.combatantId, command.itemId, command.on);
    case "combatUseFeature":
      return withHeroTurn(decision, command.combatantId, (hero) => useFeature(decision, hero, command.featureId));
    case "combatDash":
    case "combatDodge":
    case "combatDisengage":
      return withHeroTurn(decision, command.combatantId, (hero, encounter) => {
        const action = command.kind === "combatDash" ? "dash" : command.kind === "combatDodge" ? "dodge" : "disengage";
        // Cunning Action (Dodge is not one of its options): free as a bonus
        // action when that is still available, otherwise the ordinary action.
        const cunning = action !== "dodge" && hero.traits.some((trait) => trait.kind === "cunningAction") && hero.budget.bonusAction;
        const cost = costProblem(hero, cunning ? "bonusAction" : "action", decision.ctx.rules.content);
        if (cost !== null) return cost;
        decision.emit({ kind: "actionTaken", combatantId: hero.id, action, bonus: cunning });
        decision.request({ kind: "deliver", delivery: { kind: "combatBeat", encounterId: encounter.id, combatantId: hero.id, beat: action } });
        return null;
      });
    case "combatWildShape":
      return withHeroTurn(decision, command.combatantId, (hero) => wildShape(decision, hero, command.monsterId));
    case "endTurn":
      return withHeroTurn(
        decision,
        command.combatantId,
        () => {
          endTurn(decision);
          return null;
        },
        true,
      );
    case "combatReact":
      return answerReaction(decision, command.combatantId, command.spellId, "player");
    case "combatOpportunityAttack":
      return answerOpportunityAttack(decision, command.combatantId, command.take, "player");
    case "combatSmite":
      return answerSmite(decision, command.combatantId, command.slotLevel, "player");
    case "reactionTimerExpired":
      return reactionTimerExpired(decision, command.encounterId, command.resolutionId);
    case "smiteTimerExpired":
      return smiteTimerExpired(decision, command.encounterId, command.resolutionId);
    case "opportunityAttackTimerExpired":
      return opportunityAttackTimerExpired(decision, command.encounterId, command.combatantId);
    case "turnTimerExpired":
      return turnTimerExpired(decision, command.encounterId, command.turnNumber);
    default:
      return assertNever(command);
  }
}

// Routes a saved roll to the combat stage waiting for it.
export function recordCombatRoll(decision: Decision, rollId: RollId, result: RollResult): Rejection | null {
  const encounter = activeEncounter(decision);
  const pending = encounter?.pendingRolls[rollId];
  if (encounter === null || pending === undefined) return { code: "unknownRoll" };
  switch (pending.purpose) {
    case "initiative": {
      if (result.kind !== "d20Test" || !resultMatchesSpec(result, { kind: "d20Test", spec: pending.spec })) return { code: "rollMismatch" };
      decision.emit({ kind: "initiativeRolled", combatantId: pending.combatantId, rollId, roll: result.roll });
      beginWhenReady(decision);
      return null;
    }
    case "dread": {
      if (result.kind !== "d20Test" || !resultMatchesSpec(result, { kind: "d20Test", spec: pending.spec })) return { code: "rollMismatch" };
      decision.emit({ kind: "dreadRolled", combatantId: pending.combatantId, rollId, roll: result.roll, saved: result.roll.total >= pending.dc });
      beginWhenReady(decision);
      return null;
    }
    case "deathSave":
      return resolveDeathSave(decision, encounter, pending, rollId, result);
    case "check":
    case "effect":
    case "concentration":
      return recordResolutionRoll(decision, pending, rollId, result);
    case "trigger":
      return recordTriggerRoll(decision, pending, rollId, result, (boundary, creatureId) => resumeAfterTriggers(decision, boundary, creatureId));
    default:
      return assertNever(pending);
  }
}

// Turns begin when the last opening roll (initiative, and the dread save where the fight has one) has landed.
function beginWhenReady(decision: Decision): void {
  const after = activeEncounter(decision);
  if (after === null || !Object.values(after.pendingRolls).every((roll) => roll.purpose !== "initiative" && roll.purpose !== "dread")) return;
  decision.emit({ kind: "turnOrderSet", order: initiativeOrder(after) });
  surprise(decision, after);
  frighten(decision, after);
  beginTurn(decision, 0, 1);
}

// Saves a flourish (plan §6, Combat presentation). Flourishes never hold up
// turns; one that arrives after a later round was described is dropped. The
// closing narration opens the next exploration round (decide.ts does that).
export function recordCombatNarration(decision: Decision, encounterId: string, round: number, text: string): Rejection | null {
  const { state, ctx } = decision;
  if (ctx.actor.kind !== "system") return { code: "systemOnly" };
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > maxNarrationLength) return { code: "emptyNarration" };
  const encounter = state.encounter;
  if (encounter?.id !== encounterId || round <= encounter.narratedRound || round > encounter.round) return { code: "staleNarration" };
  const final = encounter.status === "ended" && round === encounter.round;
  // The current round of a fight still in progress is not over yet.
  if (!final && round === encounter.round) return { code: "staleNarration" };
  decision.emit({ kind: "combatNarrationRecorded", round, text: trimmed, final });
  decision.request({ kind: "deliver", delivery: { kind: "combatNarration", encounterId, round } });
  return null;
}

// The side taken by surprise: the one the story names, or the party when foes lie in ambush and no hero's passive Perception sees them.
function surprisedSide(decision: Decision, encounter: EncounterState): "party" | "foes" | undefined {
  const { surprised, ambush } = encounter.spec;
  if (surprised !== undefined || ambush === undefined) return surprised;
  const noticed = Object.values(encounter.combatants).some((combatant) => {
    const sheet = combatant.source.kind === "hero" ? decision.state.characters[combatant.source.characterId] : undefined;
    return sheet !== undefined && isPresent(combatant) && passivePerception(sheet) >= ambush.dc;
  });
  return noticed ? undefined : "party";
}

// A hero who failed the dread save is frightened until their first turn is over.
function frighten(decision: Decision, encounter: EncounterState): void {
  for (const combatantId of encounter.dreadFailed ?? []) {
    decision.emit({
      kind: "effectApplied",
      combatantId,
      effect: { id: `${encounter.id}:dread:${combatantId}`, definition: "condition:frightened", sourceId: combatantId, conditions: ["condition:frightened"], modifiers: [], triggers: [], clock: { follows: "target", boundary: "end", untilRound: 1 }, concentrationId: null, stacking: "ignore" },
    });
  }
}

// A side taken by surprise (the encounter says which) cannot act or react until its first turn is over: each of its
// creatures takes the Surprised condition, which lapses when that creature's turn comes round again.
function surprise(decision: Decision, encounter: EncounterState): void {
  const side = surprisedSide(decision, encounter);
  if (side === undefined) return;
  for (const combatant of Object.values(encounter.combatants)) {
    if (combatant.side !== (side === "party" ? "party" : "foes") || !isPresent(combatant)) continue;
    decision.emit({
      kind: "effectApplied",
      combatantId: combatant.id,
      effect: { id: `${encounter.id}:surprised:${combatant.id}`, definition: "condition:surprised", sourceId: combatant.id, conditions: ["condition:surprised"], modifiers: [], triggers: [], clock: { follows: "target", boundary: "start", untilRound: 2 }, concentrationId: null, stacking: "ignore" },
    });
  }
}
