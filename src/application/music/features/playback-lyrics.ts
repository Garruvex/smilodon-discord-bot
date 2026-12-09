import { randomUUID } from "node:crypto";

import type { Logger } from "pino";

import { selectLyricLines, type TimedLyricLine } from "../../../domain/music/lyric-lines.js";
import type { LyricsResolver, LyricsTrack } from "./lyrics-resolver.js";

// Waits before each retry of a playback lookup that came back unavailable
// with a retryable error. Bounded, so an outage settles on "unavailable"
// about a minute into the track instead of retrying all song long.
const retryDelaysMs: readonly number[] = [15_000, 45_000];

type GuildLyrics = readonly TimedLyricLine[] | "loading" | "not-found" | "retrying" | "unavailable";

interface GuildState {
  enabled: boolean;
  // A fresh object per track start: a lookup only lands while its request
  // is still the current one, so a slow lookup from an earlier play of the
  // same track (A → B → A) can't overwrite a newer result.
  request: object | null;
  lyrics: GuildLyrics;
  retryTimer: NodeJS.Timeout | null;
}

export interface LyricsSnapshot {
  readonly lyricsEnabled: boolean;
  readonly currentLyricLine: string | null;
  readonly upcomingLyricLines: readonly string[];
  readonly nextLyricLineInMs: number | null;
  readonly lyricsUnavailable: boolean;
  readonly lyricsOutage: "retrying" | "gave_up" | null;
}

// Synced lyrics for what each server is playing (plan §3.4): lookup with
// bounded retries, the per-server state, and line windowing for the panel.
// Moved from the old Lavalink gateway; the YouTube-plugin fallback has no
// counterpart, so LRCLIB/NetEase is the only source.
export class PlaybackLyricsService {
  private readonly guilds = new Map<string, GuildState>();

  public constructor(
    private readonly resolver: LyricsResolver,
    private readonly logger: Logger,
    // Tells the panel to repaint.
    private readonly onChange: (guildId: string) => void,
  ) {}

  public toggle(guildId: string): boolean {
    const state = this.state(guildId);
    state.enabled = !state.enabled;
    return state.enabled;
  }

  public trackStarted(guildId: string, track: LyricsTrack): void {
    const state = this.state(guildId);
    this.clearRetry(state);
    const request = {};
    state.request = request;
    state.lyrics = "loading";
    this.load(guildId, track, request, 0);
  }

  public clear(guildId: string): void {
    const state = this.guilds.get(guildId);
    if (state) this.clearRetry(state);
    this.guilds.delete(guildId);
  }

  public snapshot(guildId: string, positionMs: number, paused: boolean): LyricsSnapshot {
    const state = this.guilds.get(guildId);
    const lyrics = state?.lyrics;
    const selected = Array.isArray(lyrics)
      ? selectLyricLines(lyrics, positionMs, paused)
      : { current: null, upcoming: [], nextLyricLineInMs: null };
    return {
      lyricsEnabled: state?.enabled ?? false,
      currentLyricLine: selected.current,
      upcomingLyricLines: selected.upcoming,
      nextLyricLineInMs: selected.nextLyricLineInMs,
      lyricsUnavailable: lyrics === "not-found",
      lyricsOutage: lyrics === "retrying" ? "retrying" : lyrics === "unavailable" ? "gave_up" : null,
    };
  }

  private state(guildId: string): GuildState {
    let state = this.guilds.get(guildId);
    if (!state) {
      state = { enabled: false, request: null, lyrics: "loading", retryTimer: null };
      this.guilds.set(guildId, state);
    }
    return state;
  }

  private isCurrent(guildId: string, request: object): boolean {
    return this.guilds.get(guildId)?.request === request;
  }

  private load(guildId: string, track: LyricsTrack, request: object, retry: number): void {
    const requestId = randomUUID().slice(0, 8);
    this.resolver.resolve(track, { requestId, purpose: "playback", guildId, retry })
      .then((resolution) => {
        if (!this.isCurrent(guildId, request)) return;
        const state = this.guilds.get(guildId)!;
        if (resolution.status === "unavailable") {
          const retryInMs = resolution.retryable ? retryDelaysMs[retry] : undefined;
          state.lyrics = retryInMs === undefined ? "unavailable" : "retrying";
          if (retryInMs !== undefined) {
            this.logger.info({ requestId, guildId, retry: retry + 1, retryInMs }, "Scheduled a lyrics lookup retry");
            state.retryTimer = setTimeout(() => {
              state.retryTimer = null;
              if (this.isCurrent(guildId, request)) this.load(guildId, track, request, retry + 1);
            }, retryInMs);
            state.retryTimer.unref();
          }
        } else {
          state.lyrics = resolution.status === "found" ? resolution.lines : "not-found";
        }
        this.onChange(guildId);
      })
      .catch((error: unknown) => {
        // Provider failures come back as "unavailable", so this is a bug;
        // still settle the state so the panel isn't stuck on "Looking…".
        this.logger.error({ error, requestId, guildId }, "Lyrics lookup failed unexpectedly");
        if (!this.isCurrent(guildId, request)) return;
        this.guilds.get(guildId)!.lyrics = "unavailable";
        this.onChange(guildId);
      });
  }

  private clearRetry(state: GuildState): void {
    if (state.retryTimer) clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
}
