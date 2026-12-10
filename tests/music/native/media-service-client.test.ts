import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { MusicServiceUnavailableError, MusicSourceRefusedError } from "../../../src/application/music/music-errors.js";
import { MediaServiceClient } from "../../../src/infrastructure/media-service/media-service-client.js";
import { silentLogger } from "./fakes.js";

let server: Server | null = null;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
});

async function serve(handler: (request: IncomingMessage, body: string, response: ServerResponse) => void): Promise<MediaServiceClient> {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => handler(request, body, response));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return new MediaServiceClient({ baseUrl: `http://127.0.0.1:${port}/`, token: "secret" }, silentLogger);
}

const trackJson = { ref: "youtube:aaaaaaaaaaa", title: "T", author: "A", durationMs: 1000, isLive: false, artworkUrl: null, pageUrl: "https://www.youtube.com/watch?v=aaaaaaaaaaa", source: "youtube" };

describe("MediaServiceClient", () => {
  it("resolves with the bearer token and validates the response", async () => {
    let seen: { auth?: string | undefined; body?: string; url?: string | undefined } = {};
    const client = await serve((request, body, response) => {
      seen = { auth: request.headers.authorization, body, url: request.url };
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ tracks: [trackJson], playlistName: null }));
    });
    const result = await client.resolve("never gonna");
    expect(seen).toEqual({ auth: "Bearer secret", body: JSON.stringify({ query: "never gonna" }), url: "/v1/resolve" });
    expect(result.tracks[0]?.ref).toBe("youtube:aaaaaaaaaaa");
  });

  it("turns a typed refusal into MusicSourceRefusedError", async () => {
    const client = await serve((_request, _body, response) => {
      response.writeHead(422).end(JSON.stringify({ error: "refused_site", message: "Links from that site can't be played." }));
    });
    await expect(client.resolve("https://evil.example")).rejects.toMatchObject({ code: "refused_site", message: "Links from that site can't be played." });
    await expect(client.resolve("x")).rejects.toBeInstanceOf(MusicSourceRefusedError);
  });

  it("treats contract violations, errors and an unreachable service as unavailable", async () => {
    const client = await serve((request, _body, response) => {
      if (request.url === "/v1/search") response.writeHead(200).end(JSON.stringify({ candidates: [{ ref: 1 }] }));
      else response.writeHead(500).end("boom");
    });
    await expect(client.search("x", 3)).rejects.toBeInstanceOf(MusicServiceUnavailableError);
    await expect(client.resolve("x")).rejects.toBeInstanceOf(MusicServiceUnavailableError);
    const offline = new MediaServiceClient({ baseUrl: "http://127.0.0.1:9", token: "t" }, silentLogger);
    await expect(offline.resolve("x")).rejects.toBeInstanceOf(MusicServiceUnavailableError);
  });

  it("opens a stream with its options", async () => {
    let url = "";
    const client = await serve((request, _body, response) => {
      url = request.url ?? "";
      response.writeHead(200, { "content-type": "audio/ogg" }).end("OggS-data");
    });
    const stream = await client.openStream("youtube:aaaaaaaaaaa", { startMs: 1500.4, volume: 80, filter: "nightcore" }, new AbortController().signal);
    let data = "";
    for await (const chunk of stream) data += String(chunk);
    expect(data).toBe("OggS-data");
    expect(url).toBe("/v1/stream?ref=youtube%3Aaaaaaaaaaaa&startMs=1500&volume=80&filter=nightcore");
  });
});
