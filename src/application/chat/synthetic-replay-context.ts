import type { ContextualReplayCase } from "./contextual-replay.js";
import { GuardedConversationContext, type GuardedContextPort, type GuardedContextSource } from "./guarded-conversation-context.js";
import { registerConversationSource } from "../context/conversation-source-registry.js";
import { GuardedConfigurationContext } from "../context/guarded-configuration-context.js";
import type { ChannelHistoryMessage } from "./chat-provider.js";
import type { ContextProvenance } from "./context-provenance.js";
import { ProvenanceAdmissionGate } from "../provenance/provenance-admission.js";
import type { ProvenanceAdmission, ProvenanceAncestryCheck, ProvenanceGraphReader, ProvenanceMessageSource, ProvenanceRevisionKind } from "../provenance/provenance-graph.js";

// The provenance graph of an offline synthetic replay: exactly the bot replies the replay seeded, each
// with the inputs its proof lists. Nothing in a synthetic premise is revoked or forgotten, so every
// seeded reply is admitted, and it reaches every message its inputs reach.
export class SyntheticProvenanceGraph implements ProvenanceGraphReader {
  private readonly replies = new Map<string, { outputHash: string; inputs: readonly ProvenanceMessageSource[] }>();
  public add(messageId: string, proof: ContextProvenance): void {
    this.replies.set(messageId, { outputHash: proof.outputHash, inputs: proof.dependencies.map(({ messageId: id, authorId, timestampMs }) => ({ messageId: id, authorId, timestampMs })) });
  }
  public currentOutputs(_guildId: string, _channelId: string, kind: ProvenanceRevisionKind, artifactIds: readonly string[]): Promise<ReadonlyMap<string, { revisionId: string; outputHash: string | null }>> {
    const found = new Map<string, { revisionId: string; outputHash: string | null }>();
    if (kind === "reply_part") for (const id of artifactIds) { const reply = this.replies.get(id); if (reply) found.set(id, { revisionId: id, outputHash: reply.outputHash }); }
    return Promise.resolve(found);
  }
  public checkAncestry(input: ProvenanceAncestryCheck): Promise<ReadonlyMap<string, ProvenanceAdmission>> {
    return Promise.resolve(new Map(input.revisionIds.map((id): [string, ProvenanceAdmission] => [id, this.replies.has(id) ? { admitted: true } : { admitted: false, reasons: ["missing"] }])));
  }
  public ancestorMessages(_guildId: string, _channelId: string, revisionIds: readonly string[]): Promise<ReadonlyMap<string, readonly ProvenanceMessageSource[]>> {
    const reach = (id: string, seen: Set<string>, into: Map<string, ProvenanceMessageSource>): void => {
      for (const input of this.replies.get(id)?.inputs ?? []) {
        if (seen.has(input.messageId)) continue;
        seen.add(input.messageId);
        if (this.replies.has(input.messageId)) reach(input.messageId, seen, into); else into.set(input.messageId, input);
      }
    };
    return Promise.resolve(new Map(revisionIds.map((id) => { const into = new Map<string, ProvenanceMessageSource>(); reach(id, new Set([id]), into); return [id, [...into.values()]]; })));
  }
}

// The citation hooks of a synthetic replay: the graph above, and nobody forgot anything or opted out.
export function syntheticReplayPolicy(graph: SyntheticProvenanceGraph, scope: Pick<GuardedContextPort, "guildId" | "channelId">): Pick<GuardedContextPort, "sourcesAllowed" | "revoked" | "graph"> {
  const gate = new ProvenanceAdmissionGate(graph);
  return { sourcesAllowed: (cited) => Promise.resolve(cited.map(() => true)), revoked: (ids) => Promise.resolve(ids.map(() => false)),
    graph: { decide: (kind, candidates, audienceUserId) => gate.decideDetailed(kind, { ...scope, audienceUserId }, candidates) } };
}

// Explicit consented/anonymized replay premises only. The source map retains
// actual generated-reply proofs; this helper never fabricates bot evidence.
// policy: the production citation hooks (forget and opt-out checks, revocations, the provenance graph) so
// a replay reads earlier replies the way a live channel with a citation policy does, and optionally the
// snapshot validation a live Discord port uses.
export function syntheticReplaySource(scope: Pick<GuardedContextPort, "guildId" | "channelId" | "sourceMessageId" | "actorId">,
  sources: ReadonlyMap<string, GuardedContextSource>, mode: "shared" | "isolated" | "session_only" | "disabled" = "shared",
  policy: Pick<GuardedContextPort, "sourcesAllowed" | "revoked" | "graph" | "coverage" | "snapshotCurrent"> = {}): GuardedContextPort {
  const events = (): ChannelHistoryMessage[] => [...sources.values()].map((source) => source.event).filter((event) => event.channelId === scope.channelId);
  return registerConversationSource({ ...scope, ...policy, persist: mode === "shared" || mode === "isolated", shareMemory: mode === "shared",
    retention: mode === "disabled" ? "none" : mode === "session_only" ? "session" : "durable",
    read: (id) => Promise.resolve(structuredClone(sources.get(id)?.event.channelId === scope.channelId ? sources.get(id)! : null)),
    page: (before) => Promise.resolve(events().filter((event) => event.timestampMs < (before ? sources.get(before)?.event.timestampMs ?? Infinity : Infinity))
      .sort((a, b) => b.timestampMs - a.timestampMs).map((event) => event.messageId)),
    actor: (id) => Promise.resolve(structuredClone(events().find((event) => event.authorId === id)?.author ?? null)), policyCurrent: () => true,
  });
}

export function syntheticReplayConfiguration(guildId: string, text: string, current: () => boolean | Promise<boolean> = () => true): Promise<GuardedConfigurationContext> {
  return GuardedConfigurationContext.open({ kind: "persona", guildId, ownerUserId: null }, { text }, current);
}

// Offline synthetic authorization premise only. Never use this port for live
// Discord data. Bot text gets real registered provenance from its seed source.
export async function syntheticReplayContext(fixture: ContextualReplayCase, guildId = "synthetic-guild", channelId = "synthetic-channel"): Promise<{
  port: GuardedContextPort; sources: Map<string, GuardedContextSource>; botId: string;
}> {
  const botId = "1000000000000000200"; const sources = new Map<string, GuardedContextSource>();
  const graph = new SyntheticProvenanceGraph();
  const port: GuardedContextPort = { guildId, channelId, sourceMessageId: fixture.current.messageId, actorId: fixture.current.authorId,
    ...syntheticReplayPolicy(graph, { guildId, channelId }),
    read: (id) => Promise.resolve(structuredClone(sources.get(id) ?? null)),
    page: (before) => Promise.resolve([...sources.values()].map((source) => source.event)
      .filter((event) => event.timestampMs < (before ? sources.get(before)?.event.timestampMs ?? Infinity : Infinity))
      .sort((a, b) => b.timestampMs - a.timestampMs).map((event) => event.messageId)),
    actor: () => Promise.resolve(null), policyCurrent: () => true };
  for (const original of [...fixture.events, fixture.current]) {
    const event = { ...original, channelId };
    if (event.authorId === botId) {
      const human = event.replyToMessageId ? sources.get(event.replyToMessageId)?.event : null;
      if (!human) throw new Error("Synthetic bot exchange requires an earlier human source");
      const prior = await GuardedConversationContext.open(registerConversationSource({ ...port, sourceMessageId: human.messageId, actorId: human.authorId }), { count: 40, budget: 12000, burstIds: [] });
      const proof = prior.provenance(event.content);
      if (proof) graph.add(event.messageId, proof);
      sources.set(event.messageId, { event, origin: "chat", provenance: proof });
    } else sources.set(event.messageId, { event, origin: "human", provenance: null });
  }
  return { port: registerConversationSource(port), sources, botId };
}
