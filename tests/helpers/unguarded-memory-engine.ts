import { DefaultMemoryEngine } from "../../src/application/memory/memory-engine.js";

// A memory engine that may recall without a guarded context, as tests of ranking, ingest and
// repository mechanics need. Production builds the engine through createGuardedMemoryEngine instead.
export function unguardedMemoryEngine(...args: ConstructorParameters<typeof DefaultMemoryEngine>): DefaultMemoryEngine {
  const [repository, embeddings, logger, limits, classifier, traces, isBotAsserter, sharedMemoryEnabled, fadingHalfLifeDays, now] = args;
  return new DefaultMemoryEngine(repository, embeddings, logger, limits, classifier, traces, isBotAsserter, sharedMemoryEnabled, fadingHalfLifeDays, now,
    { allowUnguardedRecall: true });
}
