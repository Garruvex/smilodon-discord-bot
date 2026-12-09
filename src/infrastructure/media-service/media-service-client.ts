import { Readable } from "node:stream";

import type { Logger } from "pino";
import { request } from "undici";
import type { z } from "zod";

import type {
  MediaResolveResult,
  MediaService,
  MediaStreamOptions,
  MediaTrack,
} from "../../application/music/media-service.js";
import { MusicServiceUnavailableError, MusicSourceRefusedError } from "../../application/music/music-errors.js";
import {
  RefusalSchema,
  ResolveResponseSchema,
  SearchResponseSchema,
  type TrackRef,
} from "./media-api.gen.js";

export interface MediaServiceClientOptions {
  // e.g. http://media:8080
  readonly baseUrl: string;
  readonly token: string;
  readonly requestTimeoutMs?: number;
}

function toMediaTrack(track: TrackRef): MediaTrack {
  return { ...track, artworkUrl: track.artworkUrl ?? null };
}

// HTTP client for the media service. Every JSON response is validated with
// the schemas generated from media/api/openapi.yaml.
export class MediaServiceClient implements MediaService {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  public constructor(private readonly options: MediaServiceClientOptions, private readonly logger: Logger) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = options.requestTimeoutMs ?? 35_000;
  }

  public async resolve(query: string, signal?: AbortSignal): Promise<MediaResolveResult> {
    const body = await this.postJson("/v1/resolve", { query }, ResolveResponseSchema, signal);
    return { tracks: body.tracks.map(toMediaTrack), playlistName: body.playlistName ?? null };
  }

  public async search(text: string, limit: number, signal?: AbortSignal): Promise<readonly MediaTrack[]> {
    const body = await this.postJson("/v1/search", { text, limit }, SearchResponseSchema, signal);
    return body.candidates.map(toMediaTrack);
  }

  public prefetch(refs: readonly string[]): void {
    void this.send("POST", "/v1/prefetch", { refs: refs.slice(0, 2) }).then(async (response) => {
      await response.body.dump();
    }).catch((error: unknown) => {
      this.logger.debug({ error }, "Media prefetch request failed");
    });
  }

  public async openStream(ref: string, options: MediaStreamOptions, signal: AbortSignal): Promise<Readable> {
    const query = new URLSearchParams({
      ref,
      startMs: String(Math.max(0, Math.round(options.startMs))),
      volume: String(Math.max(0, Math.round(options.volume))),
      filter: options.filter,
    });
    // No overall timeout: a stream lasts as long as the song. The headers
    // must still arrive promptly, and the session's stall watchdog covers
    // a stream that stops sending.
    const response = await this.send("GET", `/v1/stream?${query.toString()}`, undefined, signal, { headersTimeout: 30_000, bodyTimeout: 0 });
    if (response.statusCode === 200) return Readable.from(response.body);
    await this.throwForStatus(response.statusCode, await response.body.text());
    throw new MusicServiceUnavailableError();
  }

  private async postJson<T>(path: string, payload: unknown, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const response = await this.send("POST", path, payload, signal ? AbortSignal.any([signal, timeout]) : timeout);
    const text = await response.body.text();
    if (response.statusCode !== 200) {
      await this.throwForStatus(response.statusCode, text);
    }
    const parsed = schema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      this.logger.error({ path, issues: parsed.error.issues.slice(0, 3) }, "Media service response didn't match the contract");
      throw new MusicServiceUnavailableError();
    }
    return parsed.data;
  }

  private throwForStatus(status: number, text: string): Promise<never> {
    if (status === 422) {
      let refusal: unknown = null;
      try {
        refusal = JSON.parse(text);
      } catch {
        // Not JSON: treated as unavailable below.
      }
      const parsed = RefusalSchema.safeParse(refusal);
      if (parsed.success) return Promise.reject(new MusicSourceRefusedError(parsed.data.error, parsed.data.message));
    }
    this.logger.warn({ status }, "Media service request failed");
    return Promise.reject(new MusicServiceUnavailableError());
  }

  private async send(
    method: "GET" | "POST",
    path: string,
    payload: unknown,
    signal?: AbortSignal,
    timeouts: { headersTimeout?: number; bodyTimeout?: number } = {},
  ): Promise<Awaited<ReturnType<typeof request>>> {
    try {
      return await request(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.options.token}`,
          ...(payload === undefined ? {} : { "content-type": "application/json" }),
        },
        body: payload === undefined ? null : JSON.stringify(payload),
        ...(signal ? { signal } : {}),
        ...timeouts,
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      this.logger.warn({ error: error instanceof Error ? error.message : String(error), path: path.split("?")[0] }, "Media service unreachable");
      throw new MusicServiceUnavailableError();
    }
  }
}
