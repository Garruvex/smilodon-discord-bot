import { actsForOwner } from "../../character/ownership.js";
import { currentCombatant, isActive, type Combatant, type EncounterState } from "../../combat/combat-state.js";
import { combatMode } from "../../rules/house-rules.js";
import type { Decision } from "../decision.js";
import type { Rejection } from "../rejection.js";

// Read-only questions about the fight in progress, and the guard every hero action passes. Every
// combat module may import this file; it imports none of them, which keeps the combat modules
// from importing each other in a ring through combat-flow.ts.

export function activeEncounter(decision: Decision): EncounterState | null {
  const encounter = decision.state.encounter;
  return encounter === null || encounter.status === "ended" ? null : encounter;
}

export function currentOf(decision: Decision, combatant: Combatant): Combatant {
  return activeEncounter(decision)?.combatants[combatant.id] ?? combatant;
}

export function withHeroTurn(
  decision: Decision,
  combatantId: string,
  act: (hero: Combatant, encounter: EncounterState) => Rejection | null,
  // A hero who went down on their own turn has nothing left to do but end it.
  allowDowned = false,
): Rejection | null {
  const { state, ctx } = decision;
  const encounter = activeEncounter(decision);
  if (encounter === null || encounter.status !== "active") return { code: "notInCombat" };
  if (state.status !== "active") return { code: "campaignWaiting" };
  const hero = encounter.combatants[combatantId];
  if (hero?.source.kind !== "hero") return { code: "notYourCharacter" };
  const owner = state.characters[hero.source.characterId]?.ownerUserId;
  if (ctx.actor.kind !== "user" || owner === undefined || !actsForOwner(state, ctx.actor.userId, owner)) {
    return { code: "notYourCharacter" };
  }
  if (currentCombatant(encounter)?.id !== hero.id || !(isActive(hero) || (allowDowned && !awaitingDeathSave(encounter, hero.id)))) return { code: "notYourTurn" };
  if (encounter.resolution !== null || encounter.pendingMove !== null || encounter.pendingTriggers !== null) return { code: "attackInProgress" };
  return act(hero, encounter);
}

// A hero whose death save is still to be rolled keeps their turn until it is.
function awaitingDeathSave(encounter: EncounterState, combatantId: string): boolean {
  return Object.values(encounter.pendingRolls).some((pending) => pending.purpose === "deathSave" && pending.combatantId === combatantId);
}

// Whether the actor of this command may act for this hero: its owner, or the player
// the owner named while away.
export function mayActFor(decision: Decision, hero: Combatant): boolean {
  const { state, ctx } = decision;
  if (hero.source.kind !== "hero") return false;
  const owner = state.characters[hero.source.characterId]?.ownerUserId;
  return ctx.actor.kind === "user" && owner !== undefined && actsForOwner(state, ctx.actor.userId, owner);
}

// A present player drives their hero; everything else is engine-played.
export function isPlayerControlled(decision: Decision, combatant: Combatant): boolean {
  if (combatant.source.kind !== "hero") return false;
  if (decision.ctx.rules.houseRules.option(combatMode) === "autopilot") return false;
  const ownerId = decision.state.characters[combatant.source.characterId]?.ownerUserId;
  if (ownerId === undefined) return false;
  if (decision.state.members[ownerId]?.availability === "present") return true;
  // An away owner's hero is driven by the proxy they named, when that player is at the table.
  const proxy = decision.state.proxies?.[ownerId];
  return proxy !== undefined && decision.state.members[proxy]?.availability === "present";
}

export function turnTimerId(encounterId: string, turnNumber: number): string {
  return `turn:${encounterId}:${turnNumber}`;
}
