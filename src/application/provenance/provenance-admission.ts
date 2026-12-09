import {
  defaultProvenanceTraversalBudget,
  type ProvenanceAdmission, type ProvenanceGraphReader, type ProvenanceMessageSource, type ProvenanceRejection, type ProvenanceRevisionKind,
} from "./provenance-graph.js";

// The readers that admit stored artifacts. Each decides through the provenance graph alone: an artifact
// with no current, unexpired graph revision is not admitted, whatever proof its own row carries.
export const provenanceReaderKinds = ["reply_part", "session", "claim", "alias", "relation", "character_state"] as const;
export type ProvenanceReaderKind = typeof provenanceReaderKinds[number];

export interface ProvenanceCandidate {
  // The graph artifact this candidate is: its kind and ID there.
  graphKind: ProvenanceRevisionKind;
  artifactId: string;
  // The candidate's output. When given, only a current graph revision bound to this output admits it.
  outputHash?: string;
  // A revision this reader admitted earlier in the same turn, checked again as it is: a newer version of
  // the artifact does not undo a use already made, while a revocation or an audience change reaching it does.
  revisionId?: string;
}

// Counts only: never IDs or text. missing: no current, unexpired revision. rejected: the graph has one and
// refused it, for the reasons listed.
export interface ProvenanceReport {
  kind: ProvenanceReaderKind;
  candidates: number;
  admitted: number;
  missing: number;
  rejected: number;
  reasons: readonly ProvenanceRejection[];
}

export interface ProvenanceAdmissionScope { guildId: string; channelId: string; audienceUserId: string | null }

// messages: the Discord messages an admitted candidate reaches, for the forget and opt-out checks.
// revisionId: the revision admitted, for checking that same revision again later in the turn.
export interface ProvenanceDecision { admitted: boolean; messages: readonly ProvenanceMessageSource[]; revisionId?: string }

export class ProvenanceAdmissionGate {
  public constructor(
    private readonly graph: ProvenanceGraphReader,
    private readonly report: (report: ProvenanceReport) => void = () => undefined,
    private readonly budget = defaultProvenanceTraversalBudget,
  ) {}

  // The admission decision for each candidate, in input order.
  public async decide(kind: ProvenanceReaderKind, scope: ProvenanceAdmissionScope, candidates: readonly ProvenanceCandidate[]): Promise<boolean[]> {
    return (await this.decideDetailed(kind, scope, candidates)).map((decision) => decision.admitted);
  }

  // A failed graph read refuses every candidate.
  public async decideDetailed(kind: ProvenanceReaderKind, scope: ProvenanceAdmissionScope, candidates: readonly ProvenanceCandidate[]): Promise<ProvenanceDecision[]> {
    if (!candidates.length) return [];
    const refused = (): ProvenanceDecision[] => candidates.map(() => ({ admitted: false, messages: [] }));
    const reasons = new Set<ProvenanceRejection>(); let missing = 0;
    let decided: { admitted: boolean; revisionId: string | undefined }[];
    let ancestors: ReadonlyMap<string, readonly ProvenanceMessageSource[]> = new Map();
    try {
      const revisions = new Map<string, string>(); const outputs = new Map<string, string | null>();
      // Pinned candidates are looked up too: an artifact with no unexpired current revision has expired or
      // been purged, and a pinned copy of it is no longer admitted either.
      for (const graphKind of new Set(candidates.map((candidate) => candidate.graphKind))) {
        const found = await this.graph.currentOutputs(scope.guildId, scope.channelId, graphKind,
          [...new Set(candidates.filter((candidate) => candidate.graphKind === graphKind).map((candidate) => candidate.artifactId))]);
        for (const [artifactId, current] of found) { revisions.set(`${graphKind}:${artifactId}`, current.revisionId); outputs.set(current.revisionId, current.outputHash); }
      }
      const roots = new Set(candidates.flatMap((candidate) => {
        const revisionId = candidate.revisionId ?? revisions.get(`${candidate.graphKind}:${candidate.artifactId}`);
        return revisionId ? [revisionId] : [];
      }));
      const admissions = roots.size ? await this.graph.checkAncestry({ ...scope, revisionIds: [...roots], budget: this.budget }) : new Map<string, ProvenanceAdmission>();
      decided = candidates.map((candidate) => {
        const current = revisions.get(`${candidate.graphKind}:${candidate.artifactId}`);
        const revisionId = candidate.revisionId ?? current;
        if (!revisionId || !current) { missing++; return { admitted: false, revisionId }; }
        // A newer version superseded this output: the graph knows the artifact, and this copy is stale.
        if (candidate.revisionId === undefined && candidate.outputHash !== undefined && outputs.get(revisionId) !== candidate.outputHash) {
          reasons.add("stale"); return { admitted: false, revisionId };
        }
        const admission = admissions.get(revisionId);
        if (!admission?.admitted) for (const reason of admission?.reasons ?? ["missing"] as const) reasons.add(reason);
        return { admitted: admission?.admitted === true, revisionId };
      });
      const admitted = decided.flatMap((decision) => decision.admitted ? [decision.revisionId!] : []);
      if (admitted.length) ancestors = await this.graph.ancestorMessages(scope.guildId, scope.channelId, admitted);
    } catch {
      return refused();
    }
    const admittedCount = decided.filter((decision) => decision.admitted).length;
    this.report({ kind, candidates: candidates.length, admitted: admittedCount, missing, rejected: candidates.length - admittedCount - missing, reasons: [...reasons].sort() });
    return decided.map((decision) => decision.admitted ? { admitted: true, messages: ancestors.get(decision.revisionId!) ?? [], revisionId: decision.revisionId! }
      : { admitted: false, messages: [] });
  }
}
