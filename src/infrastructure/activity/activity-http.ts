import type { IncomingMessage, ServerResponse } from "node:http";

// Request bodies and JSON replies for the Activity API.
const maxRequestBodyBytes = 16 * 1024;

export async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  return JSON.parse((await readBody(request, maxRequestBodyBytes)).toString("utf8")) as unknown;
}

export async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk as Uint8Array;
    size += bytes.byteLength;
    if (size > limit) throw new Error("Request body too large");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export function writeJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, {
    ...headers,
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(body));
}
