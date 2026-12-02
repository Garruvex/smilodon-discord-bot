import type { ProvenanceInput } from "../provenance/provenance-graph.js";
import type { ContextProvenance } from "./context-provenance.js";

export type MessageOrigin = "chat" | "link_fix" | "tool" | "system" | "game";

export interface MessageOriginRecord {
  messageId: string;
  guildId: string;
  channelId: string;
  origin: MessageOrigin;
  sourceMessageId: string | null;
  createdAt: number;
  contextProvenance?: ContextProvenance | null;
}

export interface MessageOriginStore {
  invalidateContextSubject?(guildId: string, userId: string): Promise<void>;
  /**
   * Cleanup for revoked (deleted) messages: removes their own origin rows and clears the proof of any
   * reply that cites one of them as conversation. Summary-only citations are kept. Returns rows changed.
   */
  forgetCitingMessages?(input: { guildId: string; channelId: string; messageIds: readonly string[] }): Promise<number>;
  // provenanceInputs: how each message in a durable reply proof reached the turn, for the provenance
  // graph's dual-write. Stores that do not shadow the graph ignore it.
  record(input: MessageOriginRecord, provenanceInputs?: readonly ProvenanceInput[]): Promise<void>;
  // A session-only reply: nothing is stored durably. Stores that write the provenance graph publish its
  // revision there with this expiry, so later turns can admit it until the session ends.
  recordSessionGraph?(input: MessageOriginRecord, provenanceInputs: readonly ProvenanceInput[], expiresAt: number): Promise<void>;
  find(guildId: string, channelId: string, messageId: string): Promise<MessageOriginRecord | null>;
}

export class SocialOutputSuppressed extends Error {
  public constructor() { super("Social output is no longer eligible"); }
}
