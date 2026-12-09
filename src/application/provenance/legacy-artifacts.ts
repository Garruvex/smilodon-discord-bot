import { hashContent } from "../assets/content-hash.js";
import { callbackProofPayload, callbackState } from "../chat/character-callbacks.js";
import { parseContextProvenance, type ContextProvenance } from "../chat/context-provenance.js";
import type { Memory, StoredRelationProof } from "../memory/memory.js";
import { memoryAliasProof } from "../memory/memory-alias-provenance.js";
import { memoryClaimProof } from "../memory/memory-claim-provenance.js";
import { observedSubjectNames } from "../memory/observed-subject-names.js";
import type { ProvenanceArtifactKind } from "./provenance-graph.js";

// One artifact written before the graph existed, named exactly as its live writer names it, with the
// complete v1 proof it carries now. current() reads that proof again from storage: the backfill checks it
// before and after publication, so a row corrected or forgotten meanwhile is never imported stale.
export interface LegacyArtifact {
  kind: ProvenanceArtifactKind;
  artifactId: string;
  proof: ContextProvenance;
  at: number;
  current: () => Promise<ContextProvenance | null>;
}

const complete = (proof: ContextProvenance | null): proof is ContextProvenance => proof?.coverage === "complete";

function claimOf(memory: Memory | null): ContextProvenance | null {
  return memory ? memoryClaimProof(memory.contextProvenance, memory) : null;
}
function aliasOf(memory: Memory | null, value: string): ContextProvenance | null {
  const name = memory && observedSubjectNames(memory).find((item) => item.value === value);
  return name ? memoryAliasProof(name.contextProvenance, memory, value) : null;
}
function callbackOf(memory: Memory | null): ContextProvenance | null {
  const state = memory && callbackState(memory);
  const proof = state?.contextProvenance ? parseContextProvenance(state.contextProvenance) : null;
  return memory && state && proof?.purpose === "character_state" && proof.outputHash === hashContent(callbackProofPayload(memory, state)) ? proof : null;
}

// A memory row's claim, each alias nested in it, and its planned callback: the same artifacts the memory
// engine and the callback planner shadow to the graph.
export function legacyMemoryArtifacts(memory: Memory, reread: () => Promise<Memory | null>): LegacyArtifact[] {
  const items: LegacyArtifact[] = [];
  const claim = claimOf(memory);
  if (complete(claim)) items.push({ kind: "claim", artifactId: memory.id, proof: claim, at: memory.updatedAt, current: async () => claimOf(await reread()) });
  for (const name of observedSubjectNames(memory)) {
    const alias = aliasOf(memory, name.value);
    if (complete(alias)) items.push({ kind: "alias", artifactId: `${memory.id}/${name.value}`, proof: alias, at: name.observedAt,
      current: async () => aliasOf(await reread(), name.value) });
  }
  const callback = callbackOf(memory);
  if (complete(callback)) items.push({ kind: "callback", artifactId: memory.id, proof: callback, at: memory.updatedAt, current: async () => callbackOf(await reread()) });
  return items;
}

function relationOf(row: StoredRelationProof | null): ContextProvenance | null {
  const proof = row?.payload ? parseContextProvenance(row.contextProvenance) : null;
  return proof?.purpose === "relation" && proof.outputHash === hashContent(row!.payload!) ? proof : null;
}

// A relation has no ID in the graph before it is stored; its payload hash names it, as at ingest.
export function legacyRelationArtifact(row: StoredRelationProof, reread: () => Promise<StoredRelationProof | null>): LegacyArtifact | null {
  const proof = relationOf(row);
  return complete(proof) ? { kind: "relation", artifactId: hashContent(row.payload!), proof, at: row.createdAt, current: async () => relationOf(await reread()) } : null;
}
