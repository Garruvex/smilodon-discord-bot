import { Readable } from "node:stream";

import pino from "pino";

import type { MediaService, MediaStreamOptions, MediaTrack } from "../../../src/application/music/media-service.js";
import type { PlaybackEndReason, PlaybackSession } from "../../../src/application/music/player/playback-session.js";

export const silentLogger = pino({ level: "silent" });

export function track(ref: string, overrides: Partial<MediaTrack> = {}): MediaTrack {
  return {
    ref, title: ref, author: "Artist", durationMs: 200_000, isLive: false,
    artworkUrl: null, pageUrl: `https://www.youtube.com/watch?v=${ref}`, source: "youtube", ...overrides,
  };
}

export class FakeSession implements PlaybackSession {
  public played: Readable[] = [];
  public playedMs = 0;
  public status: "idle" | "playing" | "paused" = "idle";
  public destroyed = false;
  private ended: ((reason: PlaybackEndReason) => void)[] = [];
  private disconnected: (() => void)[] = [];

  public play(audio: Readable): void {
    this.played.push(audio);
    this.playedMs = 0;
    this.status = "playing";
  }
  public pause(): void { this.status = "paused"; }
  public resume(): void { this.status = "playing"; }
  public stop(): void { this.status = "idle"; this.playedMs = 0; }
  public destroy(): void { this.destroyed = true; this.status = "idle"; }
  public onEnded(listener: (reason: PlaybackEndReason) => void): void { this.ended.push(listener); }
  public onDisconnected(listener: () => void): void { this.disconnected.push(listener); }
  public end(reason: PlaybackEndReason, playedMs?: number): void {
    if (playedMs !== undefined) this.playedMs = playedMs;
    this.status = "idle";
    for (const listener of this.ended) listener(reason);
  }
  public disconnect(): void { for (const listener of this.disconnected) listener(); }
}

export interface StreamCall { ref: string; options: MediaStreamOptions; signal: AbortSignal }

export class FakeMedia implements MediaService {
  public streams: StreamCall[] = [];
  public prefetched: (readonly string[])[] = [];
  public resolveResult: MediaTrack[] = [];
  // Per-call behaviour for openStream; default: succeed at once.
  public openBehaviour: ((call: StreamCall) => Promise<Readable>) | null = null;

  public resolve(): Promise<{ tracks: readonly MediaTrack[]; playlistName: string | null }> {
    return Promise.resolve({ tracks: this.resolveResult, playlistName: null });
  }
  public search(): Promise<readonly MediaTrack[]> { return Promise.resolve([]); }
  public prefetch(refs: readonly string[]): void { this.prefetched.push(refs); }
  public openStream(ref: string, options: MediaStreamOptions, signal: AbortSignal): Promise<Readable> {
    const call = { ref, options, signal };
    this.streams.push(call);
    return this.openBehaviour ? this.openBehaviour(call) : Promise.resolve(Readable.from([Buffer.from("OggS")]));
  }
}

export const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
