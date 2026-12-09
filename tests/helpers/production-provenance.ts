import type { MessageOriginStore } from "../../src/application/chat/message-origin-store.js";
import { ProvenanceAdmissionGate } from "../../src/application/provenance/provenance-admission.js";
import { ProvenanceShadowWriter, withProvenanceShadow } from "../../src/application/provenance/provenance-shadow.js";
import type { SqliteDatabaseConnection } from "../../src/infrastructure/database/sqlite-database.js";
import type { SocialChatEligibility } from "../../src/infrastructure/discord/behaviors/social-chat-eligibility.js";
import { SqliteProvenanceGraphStore } from "../../src/infrastructure/persistence/sqlite-provenance-graph-store.js";

export interface ProductionProvenance {
  graph: SqliteProvenanceGraphStore;
  writer: ProvenanceShadowWriter;
  gate: ProvenanceAdmissionGate;
  // The origin store as production wires it: each delivered reply recorded with its inputs is also
  // published to the graph.
  origins: MessageOriginStore;
  // Binds the admission gate and a citation forget policy (nobody forgotten unless `forgotten` says so),
  // which together let the turn's context port admit stored artifacts.
  bind(eligibility: SocialChatEligibility, forgotten?: (authorId: string, messageId: string) => boolean): void;
}

// Production's provenance wiring (src/bootstrap/dependencies.ts) around a test's SQLite database.
export function productionProvenance(database: SqliteDatabaseConnection["database"], origins: MessageOriginStore): ProductionProvenance {
  const graph = new SqliteProvenanceGraphStore(database);
  const writer = new ProvenanceShadowWriter(graph);
  const gate = new ProvenanceAdmissionGate(graph);
  return {
    graph, writer, gate,
    origins: withProvenanceShadow(origins, writer, (error) => { throw error; }),
    bind: (eligibility, forgotten = (): boolean => false): void => {
      eligibility.bindProvenanceGate(gate);
      eligibility.bindGuardedForgetPolicy((message) => Promise.resolve(forgotten(message.author.id, message.id)),
        (messages) => Promise.resolve(messages.map((message) => forgotten(message.author.id, message.id))),
        (_guildId, _channelId, sources) => Promise.resolve(sources.map((source) => forgotten(source.authorId, source.messageId))));
    },
  };
}
