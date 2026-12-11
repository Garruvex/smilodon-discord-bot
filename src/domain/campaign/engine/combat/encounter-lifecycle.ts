import { levelForXp } from "../../character/leveling.js";
import { isActive, isPresent, type Combatant, type EncounterState } from "../../combat/combat-state.js";
import { levelingMode, lootGold } from "../../rules/house-rules.js";
import type { Decision } from "../decision.js";
import { levelHeroTo, raiseHeroesTo } from "../level-up.js";
import { activeEncounter, turnTimerId } from "./encounter-queries.js";
import { fireTriggers } from "./triggers.js";

// How a fight ends: who won, and the loot, experience and story effects that follow.

// An even share of the gold for each hero still standing, in party order; the
// remainder goes to the first. Nobody standing: it stays in the party purse.
export function goldShares(combatants: Readonly<Record<string, Combatant>>, gold: number): Readonly<Record<string, number>> | undefined {
  if (gold <= 0) return undefined;
  const standing = Object.values(combatants)
    .filter((combatant) => combatant.side === "party" && combatant.condition !== "dead" && combatant.condition !== "fled")
    .flatMap((combatant) => (combatant.source.kind === "hero" ? [combatant.source.characterId] : []));
  if (standing.length === 0) return undefined;
  const each = Math.floor(gold / standing.length);
  const shares: Record<string, number> = {};
  standing.forEach((characterId, index) => {
    shares[characterId] = each + (index === 0 ? gold - each * standing.length : 0);
  });
  return shares;
}

// An even share of a defeated foe's XP for each hero still standing, same
// split as goldShares. Fled foes give none; only what was actually beaten.
export function experienceShares(decision: Decision, encounter: EncounterState): Readonly<Record<string, number>> | undefined {
  const combatants = Object.values(encounter.combatants);
  const defeatedXp = combatants
    .filter((combatant) => combatant.side === "foes" && (combatant.condition === "dead" || combatant.condition === "stable") && combatant.source.kind === "monster")
    .reduce((sum, combatant) => sum + decision.ctx.rules.content.get((combatant.source as Extract<Combatant["source"], { kind: "monster" }>).monsterId).xp, 0);
  if (defeatedXp <= 0) return undefined;
  const standing = combatants
    .filter((combatant) => combatant.side === "party" && combatant.condition !== "dead" && combatant.condition !== "fled")
    .flatMap((combatant) => (combatant.source.kind === "hero" ? [combatant.source.characterId] : []));
  if (standing.length === 0) return undefined;
  const each = Math.floor(defeatedXp / standing.length);
  const shares: Record<string, number> = {};
  standing.forEach((characterId, index) => {
    shares[characterId] = each + (index === 0 ? defeatedXp - each * standing.length : 0);
  });
  return shares;
}

// Applies a victory's XP, then levels up every hero it carries across a
// threshold (engine/level-up.ts emits one characterLeveledUp per level, so a
// big award still lands as a readable sequence).
function grantExperience(decision: Decision, encounterId: string, shares: Readonly<Record<string, number>>): void {
  decision.emit({ kind: "experienceAwarded", encounterId, xp: shares });
  for (const characterId of Object.keys(shares)) {
    const sheet = decision.state.characters[characterId];
    if (sheet !== undefined) levelHeroTo(decision, characterId, levelForXp(sheet.xp ?? 0));
  }
}

export function endIfDecided(decision: Decision): boolean {
  const started = activeEncounter(decision);
  if (started === null || started.status !== "active") return false;
  // The fight's authored beats come first: foes may arrive, or the rest may stand down (a truce, which is a win).
  const truce = fireTriggers(decision, started);
  const encounter = activeEncounter(decision);
  if (encounter === null) return false;
  const combatants = Object.values(encounter.combatants);
  // A foe knocked out (stable at 0) is out of the fight, though alive.
  const foesLeft = !truce && combatants.some((combatant) => combatant.side === "foes" && isPresent(combatant) && combatant.condition !== "stable");
  const heroesStanding = combatants.some((combatant) => combatant.side === "party" && combatant.source.kind === "hero" && isActive(combatant));
  if (foesLeft && heroesStanding) return false;
  if (encounter.turnEndsAt !== null) decision.request({ kind: "cancelTimer", timerId: turnTimerId(encounter.id, encounter.turnNumber) });
  decision.emit({ kind: "encounterEnded", outcome: foesLeft ? "defeat" : "victory" });
  if (!foesLeft && (encounter.loot.length > 0 || encounter.gold > 0)) {
    const split = decision.ctx.rules.houseRules.option(lootGold) === "split" ? goldShares(encounter.combatants, encounter.gold) : undefined;
    decision.emit({ kind: "lootFound", encounterId: encounter.id, items: encounter.loot, gold: encounter.gold, ...(split === undefined ? {} : { split }) });
  }
  if (!foesLeft) {
    if (decision.ctx.rules.houseRules.option(levelingMode) === "milestone") {
      // No XP at a milestone table: the fight's authored milestone, if it has one, levels the party.
      const milestone = encounter.spec.milestoneLevel;
      if (milestone !== undefined) raiseHeroesTo(decision, milestone);
    } else {
      const xpShares = experienceShares(decision, encounter);
      if (xpShares !== undefined) grantExperience(decision, encounter.id, xpShares);
    }
    for (const effect of encounter.spec.onVictory ?? []) decision.applyStory(decision.state.lastRoundNumber, effect);
  }
  // A lost fight still leaves the story a way on, when the adventure wrote one.
  if (foesLeft) for (const effect of encounter.spec.onDefeat ?? []) decision.applyStory(decision.state.lastRoundNumber, effect);
  decision.request({ kind: "deliver", delivery: { kind: "encounterEnded", encounterId: encounter.id } });
  // The closing narration covers the last round; exploration resumes after it.
  decision.request({ kind: "narrateCombat", encounterId: encounter.id, round: encounter.round, final: true });
  return true;
}
