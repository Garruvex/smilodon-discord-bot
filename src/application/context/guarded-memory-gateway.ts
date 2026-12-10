import { DefaultMemoryEngine, type ObservedMemoryArtifact } from "../memory/memory-engine.js";
import type { MemoryEngine, MemoryRecallInput } from "../memory/memory.js";
import { isGuardedContext } from "../chat/guarded-conversation-context.js";
import { isBackgroundContext } from "./guarded-background-context.js";
import { requireApprovedMemoryIngest, requireApprovedRelationIngest } from "./approved-memory-ingest.js";
import { SocialOutputSuppressed } from "../chat/message-origin-store.js";
import { immutableSnapshot } from "./immutable-snapshot.js";

// The core retains context-free domain behavior for repository/algorithm tests.
// Composition exposes only this facade: no live read/write can select it.
const cores = new WeakMap<MemoryEngine, DefaultMemoryEngine>();
// Lets the provenance graph shadow what the engine commits, without exposing the core.
export function observeMemoryArtifacts(engine: MemoryEngine, observer: (artifact: ObservedMemoryArtifact) => Promise<void>): void {
  cores.get(engine)?.observeArtifacts(observer);
}

export function createGuardedMemoryEngine(...dependencies: ConstructorParameters<typeof DefaultMemoryEngine>): MemoryEngine {
  // The gateway admits only guarded contexts, and its core never reads without one.
  const [repository, embeddings, logger, limits, classifier, traces, isBotAsserter, sharedMemoryEnabled, fadingHalfLifeDays, clock] = dependencies;
  const core = new DefaultMemoryEngine(repository, embeddings, logger, limits, classifier, traces, isBotAsserter, sharedMemoryEnabled, fadingHalfLifeDays, clock, {});
  const now = clock ?? ((): number => Date.now());
  // Both recall paths take the same scope and durable-write checks before reaching the core.
  const admit = async (input: MemoryRecallInput): Promise<MemoryRecallInput | null> => {
    if (!isGuardedContext(input.context)) throw new SocialOutputSuppressed();
    if (input.guildId !== input.context.scope.guildId || input.channelId !== input.context.scope.channelId ||
      input.userId !== (input.context.scope.actorId ?? input.context.current.authorId)) throw new SocialOutputSuppressed();
    if (!input.context.durableWritesAllowed) {
      if (!await input.context.validate()) throw new SocialOutputSuppressed();
      return null;
    }
    const { context, query, ...material } = input;
    return { ...immutableSnapshot(material), context, ...(query ? { query } : {}), now: now() };
  };
  const gateway: MemoryEngine = {
    recall: async (input) => {
      const request = await admit(input);
      return request ? await core.recall(request) : { memories: [], causalChains: [] };
    },
    recallAliases: async (input) => {
      const request = await admit(input);
      return request ? await core.recallAliases(request) : {};
    },
    ingest: async (input) => {
      if (!isGuardedContext(input.context) && !isBackgroundContext(input.context, "summary") && !isBackgroundContext(input.context, "memory_extraction")) throw new SocialOutputSuppressed();
      if (isGuardedContext(input.context) && !input.context.durableWritesAllowed) throw new SocialOutputSuppressed();
      requireApprovedMemoryIngest(input); return await core.ingest(input);
    },
    ingestRelations: async (input) => {
      if (!isGuardedContext(input.context) && !isBackgroundContext(input.context, "summary") && !isBackgroundContext(input.context, "memory_extraction")) throw new SocialOutputSuppressed();
      if (isGuardedContext(input.context) && !input.context.durableWritesAllowed) throw new SocialOutputSuppressed();
      requireApprovedRelationIngest(input); return await core.ingestRelations(input);
    },
    // Human data management has separate command/action authorization and
    // never supplies model context through this surface.
    listUserMemories: core.listUserMemories.bind(core), forget: core.forget.bind(core),
    listSources: core.listSources.bind(core), listPromptSources: core.listPromptSources.bind(core),
  };
  const frozen = Object.freeze(gateway); cores.set(frozen, core);
  return frozen;
}
