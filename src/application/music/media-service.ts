import type { Readable } from "node:stream";

import type { MusicFilterPreset } from "./music-player-gateway.js";

// A playable item as the media service describes it. `ref` is a canonical
// source reference ("youtube:dQw4w9WgXcQ"), never a URL a user pasted; the
// media service re-validates it on every request.
export interface MediaTrack {
  readonly ref: string;
  readonly title: string;
  readonly author: string;
  readonly durationMs: number;
  readonly isLive: boolean;
  readonly artworkUrl: string | null;
  readonly pageUrl: string;
  readonly source: string;
}

export interface MediaResolveResult {
  readonly tracks: readonly MediaTrack[];
  readonly playlistName: string | null;
}

export interface MediaStreamOptions {
  readonly startMs: number;
  // 100 = unchanged.
  readonly volume: number;
  readonly filter: MusicFilterPreset;
}

// The shared media service (docs/music-backend-replacement-plan.md §3.3).
// Failures surface as MusicSourceRefusedError (the service won't play it)
// or MusicServiceUnavailableError (it couldn't be reached).
export interface MediaService {
  resolve(query: string, signal?: AbortSignal): Promise<MediaResolveResult>;
  search(text: string, limit: number, signal?: AbortSignal): Promise<readonly MediaTrack[]>;
  // Fire and forget: downloads these refs into the shared song cache ahead
  // of playing them. Add-only; nothing is ever un-asked.
  prefetch(refs: readonly string[]): void;
  openStream(ref: string, options: MediaStreamOptions, signal: AbortSignal): Promise<Readable>;
}
