import type { ChatTool, ChatToolContext } from "./chat-tool.js";

// Tools implemented outside the application (Discord adapters) that passed source review and may enter
// the guarded tool boundary. Each reviewed class registers its own instances from its constructor, so
// a tool name, a copy, or a model-supplied flag can never make an unknown tool look reviewed.

export interface ReviewedMusicResource {
  readQueue(context: ChatToolContext, eligible: (userId: string) => Promise<boolean>): Promise<string | null>;
}

export interface ReviewedServerLookupResource {
  readResource(scope: "server" | "events", context: ChatToolContext): Promise<string | null>;
}

type ReviewedKind = "music" | "server_lookup";
const reviewed = new WeakMap<object, ReviewedKind>();

export function markReviewedMusicTool(tool: ChatTool & ReviewedMusicResource): void { reviewed.set(tool, "music"); }
export function markReviewedServerLookupTool(tool: ChatTool & ReviewedServerLookupResource): void { reviewed.set(tool, "server_lookup"); }

export function isReviewedTool(tool: unknown): boolean {
  return typeof tool === "object" && tool !== null && reviewed.has(tool);
}

export function isReviewedMusicTool(tool: unknown): tool is ChatTool & ReviewedMusicResource {
  return typeof tool === "object" && tool !== null && reviewed.get(tool) === "music";
}

export function isReviewedServerLookupTool(tool: unknown): tool is ChatTool & ReviewedServerLookupResource {
  return typeof tool === "object" && tool !== null && reviewed.get(tool) === "server_lookup";
}
