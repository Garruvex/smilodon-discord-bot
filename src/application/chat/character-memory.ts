import { fadingWeight } from "../memory/fading.js";
import { z } from "zod";
import type { GuildConfiguration } from "../../config/guild-configuration.js";
import { canRecall, type CandidateQuery, type Memory, type MemoryRepository, type RepositoryIngestInput } from "../memory/memory.js";
import { allowsDurableWrites, resolveChannelMemoryMode } from "../memory/memory-channel-policy.js";
import { characterSettings } from "./character-settings.js";
import type { CharacterModuleId } from "./character-settings.js";
import type { PersonalMemoryExtractionQueueStore } from "../context/personal-memory-extraction-queue.js";
import { isGuardedContext, type GuardedConversationContext } from "./guarded-conversation-context.js";
import { memoryClaimPayload, memoryClaimProof } from "../memory/memory-claim-provenance.js";
import type { ProvenanceArtifactShadow } from "../provenance/provenance-shadow.js";
import { SocialOutputSuppressed } from "./message-origin-store.js";
import { isBackgroundContext, type GuardedBackgroundContext } from "../context/guarded-background-context.js";

type CharacterSourceContext = GuardedConversationContext | GuardedBackgroundContext;
export type CharacterCandidateQuery = CandidateQuery & { sourceContext?: CharacterSourceContext };
export type CharacterMemoryWrite = Omit<RepositoryIngestInput, "guildId" | "moduleId"> & { sourceContext?: CharacterSourceContext };

async function checkSource(context: CharacterSourceContext, guildId: string, channelId: string): Promise<void> {
  if (isGuardedContext(context)) { if (!await context.validate()) throw new SocialOutputSuppressed(); }
  else if (isBackgroundContext(context, "summary") || isBackgroundContext(context, "memory_extraction")) await context.check();
  else throw new SocialOutputSuppressed();
  const scope = isGuardedContext(context) ? context.scope : context.messages[0]!;
  if (scope.guildId !== guildId || scope.channelId !== channelId) throw new SocialOutputSuppressed();
}

const dependencySchema = z.object({ id: z.string(), updatedAt: z.number(), subjectId: z.string(), sourceIds: z.array(z.string()).default([]) });
const metadataSchema = z.object({ dependencies: z.array(dependencySchema).default([]), personaHash: z.string().optional() }).passthrough();
export function memoryScopeKey(memory: Pick<Memory, "audience" | "ownerUserId" | "channelId" | "isolationChannelId">): string {
  return JSON.stringify([memory.audience, memory.ownerUserId, memory.channelId, memory.isolationChannelId]);
}
export function partitionMemorySources(memories: readonly Memory[]): readonly Memory[][] {
  const groups = new Map<string, Memory[]>();
  for (const memory of memories) { const key = memoryScopeKey(memory); groups.set(key, [...(groups.get(key) ?? []), memory]); }
  return [...groups.values()];
}

// Dedicated application-only module writes. Model memory proposals never
// receive this capability; bot assertions still cannot create member facts.
export class CharacterMemory {
  public constructor(private readonly repository: MemoryRepository,
    private readonly coordinator: Pick<PersonalMemoryExtractionQueueStore, "runForSubject"> | null = null,
    private readonly resolveProfile: ((guildId: string) => GuildConfiguration | null) | null = null,
    private readonly canWrite: ((guildId: string, channelId: string, moduleId: CharacterModuleId) => boolean) | null = null) {}
  private shadow: ProvenanceArtifactShadow | null = null;
  public bindProvenanceShadow(shadow: ProvenanceArtifactShadow): void { this.shadow = shadow; }
  public async sourceEligible(memory: Memory, profile: GuildConfiguration, query: CharacterCandidateQuery): Promise<boolean> {
    return (await this.eligible([memory], profile, query)).has(memory.id);
  }
  // The IDs of these memories that may be used now. The source context is validated once and every
  // memory is admitted in one batch; per memory remain only the recall and channel-mode rules.
  public async eligible(memories: readonly Memory[], profile: GuildConfiguration, query: CharacterCandidateQuery): Promise<ReadonlySet<string>> {
    const unique = [...new Map(memories.map((memory) => [memory.id, memory])).values()];
    if (!unique.length) return new Set();
    let admitted: ReadonlySet<string> | null = null;
    if (query.sourceContext) {
      const context = query.sourceContext;
      await checkSource(context, query.guildId, query.channelId);
      const rows = isGuardedContext(context)
        ? [...await context.admitStoredClaims(unique.filter((memory) => memory.moduleId), true, query.now),
          ...await context.admitStoredClaims(unique.filter((memory) => !memory.moduleId), false, query.now)]
        : await context.classificationClaims(unique, query.now);
      admitted = new Set(rows.map((memory) => memory.id));
    }
    if (this.resolveProfile) { const current = this.resolveProfile(profile.guildId); if (!current) return new Set(); profile = current; }
    const result = new Set<string>();
    for (const memory of unique) {
      if (admitted && !admitted.has(memory.id) || !canRecall(memory, query, query.now)) continue;
      let allowed = true;
      for (const source of await this.repository.findSources(memory.id)) {
        if (!source.sourceChannelId) continue;
        const mode = resolveChannelMemoryMode(profile.chat.channelMemoryModes, source.sourceChannelId);
        if (!allowsDurableWrites(mode) || mode === "isolated" && (query.channelId !== source.sourceChannelId || memory.isolationChannelId !== source.sourceChannelId)) { allowed = false; break; }
      }
      if (allowed) result.add(memory.id);
    }
    return result;
  }
  public async read(profile: GuildConfiguration, query: CharacterCandidateQuery, moduleId: CharacterModuleId, personaHash?: string, message = ""): Promise<readonly Memory[]> {
    if (moduleId === "relationships") await this.repository.migrateRelationshipExpiries?.(query.guildId);
    const rows = await this.repository.findModuleCandidates?.({ ...query, moduleId });
    const valid: Memory[] = [];
    // Metadata first, which needs no lookups; then every remaining candidate is admitted in one batch,
    // and every dependency of the admitted ones in another.
    const parsedRows = (rows?.memories ?? []).flatMap((memory) => {
      const parsed = metadataSchema.safeParse(memory.structuredValue ?? {});
      if (!parsed.success || (personaHash && parsed.data.personaHash !== personaHash)) return [];
      if (moduleId === "relationships" && (memory.kind !== "impression" || parsed.data.dependencies.length === 0)) return [];
      return [{ memory, parsed: parsed.data }];
    });
    const rowsEligible = await this.eligible(parsedRows.map(({ memory }) => memory), profile, query);
    const candidates: { memory: Memory; parsed: z.infer<typeof metadataSchema>; sources: (Memory | null)[] }[] = [];
    for (const { memory, parsed } of parsedRows) {
      if (!rowsEligible.has(memory.id)) continue;
      const sources: (Memory | null)[] = [];
      for (const dependency of parsed.dependencies) {
        const source = await this.repository.findById(query.guildId, dependency.id);
        const matches = !!source && source.subjectId === dependency.subjectId && !(moduleId === "relationships" && source.subjectId !== memory.subjectId) &&
          source.updatedAt === dependency.updatedAt && memoryScopeKey(source) === memoryScopeKey(memory);
        sources.push(matches ? source : null);
        if (!matches) break;
      }
      candidates.push({ memory, parsed, sources });
    }
    const dependenciesEligible = await this.eligible(candidates.flatMap(({ sources }) => sources.filter((source): source is Memory => !!source)), profile, query);
    for (const { memory, parsed: data, sources } of candidates) {
      const parsed = { data };
      let eligible = true;
      const evidenceTimes: number[] = [];
      let sharedHistory = parsed.data.dependencies.length === 1;
      for (const [index, dependency] of parsed.data.dependencies.entries()) {
        const source = sources[index];
        if (!source || !dependenciesEligible.has(source.id)) { eligible = false; break; }
        const evidence = await this.repository.findSources(source.id);
        const sourceIds = new Set(evidence.map((item) => item.id));
        if (moduleId === "relationships") {
          if (source.moduleId) { eligible = false; break; }
          const humanTimes = evidence.filter((item) => dependency.sourceIds.includes(item.id) && item.assertedByUserId !== null && (item.source !== "consolidation" || item.sourceTimestampMs != null))
            .map((item) => item.sourceTimestampMs ?? item.createdAt).filter((time) => Number.isFinite(time) && time <= query.now);
          if (!humanTimes.length) { eligible = false; break; }
          evidenceTimes.push(Math.max(...humanTimes));
          sharedHistory = sharedHistory && source.kind === "episode";
        }
        if (moduleId === "relationships" && (!dependency.sourceIds.length || dependency.sourceIds.some((id) => !sourceIds.has(id)))) { eligible = false; break; }
      }
      if (eligible) valid.push(moduleId === "relationships" ? { ...memory, structuredValue: { ...parsed.data,
        relationshipEvidence: { supportedAt: Math.min(...evidenceTimes), type: sharedHistory ? "historical-event" : "transient" },
      } } : memory);
    }
    const words = new Set([...new Intl.Segmenter("zh", { granularity: "word" }).segment(message.toLowerCase())].filter((part) => part.isWordLike).map((part) => part.segment));
    const settings = characterSettings(profile);
    const fading = settings.enabled && settings.modules.fading.enabled && settings.channelOverrides[query.channelId]?.enabled !== false && settings.channelOverrides[query.channelId]?.modules.fading !== false;
    const score = (memory: Memory): number => {
      const relevance = 1 + [...words].filter((word) => memory.statement.toLowerCase().includes(word)).length;
      if (moduleId !== "relationships" || !fading) return relevance;
      const evidence = (memory.structuredValue as { relationshipEvidence: { supportedAt: number; type: string } }).relationshipEvidence;
      return relevance * (evidence.type === "historical-event" ? 1 : fadingWeight(query.now, evidence.supportedAt, settings.modules.fading.halfLifeDays));
    };
    return valid.sort((left, right) => score(right) - score(left) || (moduleId === "relationships" ? left.id.localeCompare(right.id) : right.updatedAt - left.updatedAt));
  }
  public async write(profile: GuildConfiguration, channelId: string, moduleId: CharacterModuleId, input: CharacterMemoryWrite, dependencies: readonly Memory[] = []): Promise<Memory | null> {
    const write = (): Promise<Memory | null> => this.writeChecked(profile, channelId, moduleId, input, dependencies);
    return this.coordinator ? this.coordinator.runForSubject(profile.guildId, input.subjectId, write) : write();
  }
  private async writeChecked(profile: GuildConfiguration, channelId: string, moduleId: CharacterModuleId, input: CharacterMemoryWrite, dependencies: readonly Memory[]): Promise<Memory | null> {
    const { sourceContext, ...record } = input;
    if (sourceContext) await checkSource(sourceContext, profile.guildId, channelId);
    input = { ...input, topic: `character.${moduleId}` };
    if (this.resolveProfile) { const current = this.resolveProfile(profile.guildId); if (!current) return null; profile = current; }
    if (this.canWrite && !this.canWrite(profile.guildId, channelId, moduleId)) return null;
    const scopeFingerprint = JSON.stringify(profile.chat.channelMemoryModes);
    if (!allowsDurableWrites(resolveChannelMemoryMode(profile.chat.channelMemoryModes, channelId))) return null;
    if (moduleId === "canon" && input.subjectType !== "persona") throw new Error("Canon can only describe the character");
    if (moduleId !== "relationships" && input.subjectType === "member") throw new Error("Only relationship impressions may describe members");
    if (input.subjectType === "member" && (input.kind !== "impression" || !dependencies.length)) throw new Error("Relationship impressions require source-backed dependencies");
    if (input.subjectType === "member" && dependencies.some((source) => source.subjectType !== "member" || source.subjectId !== input.subjectId)) throw new Error("Relationship evidence must describe the same member");
    const query = { guildId: profile.guildId, channelId, userId: input.subjectId, now: input.now, ...(sourceContext ? { sourceContext } : {}) };
    const dependenciesEligible = await this.eligible(dependencies, profile, query);
    for (const source of dependencies) {
      const current = await this.repository.findById(profile.guildId, source.id);
      if (!current || current.updatedAt !== source.updatedAt || current.status !== "active") return null;
      if (memoryScopeKey(source) !== memoryScopeKey(input) || !dependenciesEligible.has(source.id) ||
          await this.repository.isSourceForgotten({ guildId: profile.guildId, subjectId: source.subjectId,
            topic: input.topic, slot: input.slot, channelId, sourceTimestampMs: source.updatedAt })) return null;
    }
    if (await this.repository.isSourceForgotten({ guildId: profile.guildId, subjectId: input.subjectId,
      topic: input.topic, slot: input.slot, channelId, sourceTimestampMs: dependencies[0]?.updatedAt ?? input.now })) return null;
    const metadata = input.structuredValue && typeof input.structuredValue === "object" ? input.structuredValue : {};
    const sourceLists = await Promise.all(dependencies.map((source) => this.repository.findSources(source.id))); const sources = sourceLists.flat();
    if (moduleId === "relationships" && (dependencies.some((source) => source.moduleId) || sourceLists.some((evidence) => !evidence.some((item) => item.assertedByUserId !== null && (item.source !== "consolidation" || item.sourceTimestampMs != null))))) return null;
    if (this.canWrite && !this.canWrite(profile.guildId, channelId, moduleId) || this.resolveProfile && JSON.stringify(this.resolveProfile(profile.guildId)?.chat.channelMemoryModes) !== scopeFingerprint) return null;
    const structuredValue = { ...metadata, dependencies: dependencies.map((source, index) => ({ id: source.id, updatedAt: source.updatedAt, subjectId: source.subjectId, sourceIds: sourceLists[index]!.map((evidence) => evidence.id) })),
        supportingSubjects: [...new Set([...dependencies.map((source) => source.subjectId), ...sources.flatMap((evidence) => evidence.assertedByUserId ? [evidence.assertedByUserId] : [])])],
        supportingSourceMessageIds: [...new Set(sources.flatMap((source) => source.sourceMessageId ? [source.sourceMessageId] : []))] };
    if (sourceContext) await checkSource(sourceContext, profile.guildId, channelId);
    const claim = { ...record, topic: `character.${moduleId}`, guildId: profile.guildId, moduleId, structuredValue };
    const contextProvenance = sourceContext?.provenance(memoryClaimPayload(claim), "memory_claim") ?? null;
    if (sourceContext && !contextProvenance) throw new SocialOutputSuppressed();
    const written = await this.repository.ingest({ ...claim, assertedByUserId: null, contextProvenance });
    // Stored claims are recalled only through the graph, so a sourced character claim is published there
    // as it is committed. A failed publication leaves the claim unrecalled, never admitted without it.
    const proof = written && sourceContext ? memoryClaimProof(written.contextProvenance, written, "graph") : null;
    if (written && proof && sourceContext && this.shadow) {
      await this.shadow({ kind: "claim", artifactId: written.id, proof, inputs: isGuardedContext(sourceContext) ? sourceContext.graphInputs() : "background",
        at: written.updatedAt }).catch(() => "refused");
    }
    return written;
  }
}
