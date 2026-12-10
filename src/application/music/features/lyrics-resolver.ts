import type { TimedLyricLine } from "../../../domain/music/lyric-lines.js";

// What playback and the autoqueue vote need from a lyrics lookup, without
// provider detail. "unavailable" is inconclusive: a provider couldn't be
// asked, so it's neither shown nor cached as "no lyrics".
export type LyricsResolution =
  | { readonly status: "found"; readonly lines: readonly TimedLyricLine[] }
  | { readonly status: "not_found" }
  | { readonly status: "unavailable"; readonly retryable: boolean };

export interface LyricsRequestContext {
  // Correlates the lookup report with cache, candidate and playback logs.
  readonly requestId: string;
  readonly purpose: "playback" | "vote";
  readonly guildId: string;
  // 0 for the first attempt at a playback lookup, then 1, 2… per retry.
  readonly retry: number;
}

export interface LyricsTrack {
  readonly title: string;
  readonly author: string;
  readonly durationMs?: number | undefined;
}

// Finds synced lyrics through the shared cache and the lyrics providers,
// joining an identical lookup already in flight.
export interface LyricsResolver {
  resolve(track: LyricsTrack, context: LyricsRequestContext): Promise<LyricsResolution>;
}
