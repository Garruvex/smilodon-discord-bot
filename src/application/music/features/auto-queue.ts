import { randomUUID } from "node:crypto";

import type { Logger } from "pino";

import type { QueueRepeatMode } from "../../../domain/music/music-queue.js";
import { cleanArtistName } from "../../../domain/music/artist-name.js";
import type { MediaService, MediaTrack } from "../media-service.js";
import {
  MusicAutoQueueRerollEmptyError,
  MusicAutoQueueRerollLimitError,
  MusicAutoQueueVoteClosedError,
  MusicAutoQueueVoteUnavailableError,
} from "../music-errors.js";
import type { AutoQueueVoteRerollMode, AutoQueueVoteSnapshot } from "../music-player-gateway.js";
import type { QueueItem } from "../player/guild-player.js";
import type { LyricsResolver } from "./lyrics-resolver.js";

// Voting locks this long before the track ends, so the winner is settled
// (and shown) before it plays, and a last-second click can't race the end.
export const autoQueueVoteLockMs = 10_000;
// A vote that would be open for less than this isn't worth a message;
// autoqueue just picks on its own for that track.
export const autoQueueVoteMinimumMs = 30_000;
export const autoQueueVoteRerollLimit = 3;
// A one-option vote isn't a choice, so rerolls need at least this many.
const minimumRerollOptions = 2;
const recentTrackLimit = 50;
export const autoQueueRequesterId = "autoqueue";

// The parts of a GuildPlayer autoqueue reads.
export interface AutoQueuePlayerView {
  readonly guildId: string;
  readonly current: QueueItem | null;
  readonly upcoming: readonly QueueItem[];
  readonly previous: readonly QueueItem[];
  readonly repeatMode: QueueRepeatMode;
  readonly positionMs: number;
}

export interface AutoQueueSettings {
  voteEnabled(guildId: string): boolean;
  voteOptionCount(guildId: string): number;
}

// One "what plays after this track" vote, keyed to the play of the track it
// follows, so a track change invalidates it instead of carrying stale
// options or votes over.
interface VoteState {
  readonly source: QueueItem;
  // "skipped": too little of the track was left to be worth a vote.
  status: "loading" | "ready" | "unavailable" | "skipped";
  candidates: MediaTrack[];
  readonly votesByUserId: Map<string, number>;
  readonly lyricsAvailableByRef: Map<string, boolean>;
  rerollsUsed: number;
  lastRerolledByUserId: string | null;
}

interface GuildState {
  enabled: boolean;
  issue: boolean;
  vote: VoteState | null;
  recent: string[];
}

type Candidates = { status: "found"; tracks: MediaTrack[] } | { status: "empty" } | { status: "failed"; error: unknown };

// Most votes wins; ties, including nobody voting, go to the earlier option.
function leadingIndex(vote: VoteState): number {
  const tallies = vote.candidates.map(() => 0);
  for (const index of vote.votesByUserId.values()) tallies[index] = (tallies[index] ?? 0) + 1;
  let leading = 0;
  tallies.forEach((votes, index) => {
    if (votes > tallies[leading]!) leading = index;
  });
  return leading;
}

// Autoqueue and its "what plays next" vote (plan §3.4), moved from
// LavalinkPlayerGateway and LavalinkAutoQueue onto the media service's
// resolve and search.
export class AutoQueueService {
  private readonly guilds = new Map<string, GuildState>();

  public constructor(
    private readonly media: MediaService,
    private readonly lyrics: LyricsResolver,
    private readonly settings: AutoQueueSettings,
    private readonly logger: Logger,
    private readonly onChange: (guildId: string) => void,
  ) {}

  public isEnabled(guildId: string): boolean {
    return this.guilds.get(guildId)?.enabled ?? false;
  }

  public hasIssue(guildId: string): boolean {
    return this.guilds.get(guildId)?.issue ?? false;
  }

  public toggle(player: AutoQueuePlayerView): boolean {
    const state = this.state(player.guildId);
    state.enabled = !state.enabled;
    if (!state.enabled) {
      state.recent = [];
      state.vote = null;
    }
    this.sync(player);
    return state.enabled;
  }

  public clear(guildId: string): void {
    this.guilds.delete(guildId);
  }

  // Keeps the vote in step with the player: opens one (fetching options in
  // the background) once a track plays with autoqueue and voting on and
  // nothing queued behind it, and drops it when its track is gone. Run on
  // every state change. A vote survives someone queueing a track by hand
  // (it's only hidden), so removing that track brings the same vote back.
  public sync(player: AutoQueuePlayerView): void {
    const state = this.guilds.get(player.guildId);
    const current = player.current;
    if (!state?.enabled || !current || !this.settings.voteEnabled(player.guildId)) {
      if (state) state.vote = null;
      return;
    }
    if (state.vote?.source === current) return;
    state.vote = null;
    if (player.upcoming.length > 0) return;
    const remainingMs = this.remainingMs(player);
    const vote: VoteState = {
      source: current,
      status: remainingMs !== null && remainingMs < autoQueueVoteMinimumMs ? "skipped" : "loading",
      candidates: [],
      votesByUserId: new Map(),
      lyricsAvailableByRef: new Map(),
      rerollsUsed: 0,
      lastRerolledByUserId: null,
    };
    state.vote = vote;
    if (vote.status === "skipped") return;
    void this.findCandidates(player, current, this.settings.voteOptionCount(player.guildId)).then((outcome) => {
      if (state.vote !== vote) return;
      if (outcome.status === "found") {
        vote.status = "ready";
        vote.candidates = outcome.tracks;
        this.checkCandidateLyrics(player.guildId, state, vote);
      } else {
        vote.status = "unavailable";
        this.logger.warn({ guildId: player.guildId, error: outcome.status === "failed" ? outcome.error : undefined }, "Unable to find autoqueue vote options");
      }
      this.onChange(player.guildId);
    });
  }

  // What to play when the queue runs out after `last`: the vote's winner
  // when a ready vote exists for it, otherwise a fresh lookup's first pick.
  public async next(player: AutoQueuePlayerView, last: QueueItem): Promise<QueueItem[]> {
    const state = this.guilds.get(player.guildId);
    if (!state?.enabled) return [];
    const vote = state.vote;
    state.vote = null;
    let pick: MediaTrack | null = null;
    if (vote?.status === "ready" && vote.source === last && this.settings.voteEnabled(player.guildId)) {
      pick = vote.candidates[leadingIndex(vote)] ?? null;
    }
    if (!pick) {
      const outcome = await this.findCandidates(player, last, 1);
      if (outcome.status !== "found") {
        state.issue = true;
        this.logger.warn({ guildId: player.guildId, error: outcome.status === "failed" ? outcome.error : undefined },
          outcome.status === "failed" ? "Autoqueue recommendation lookup failed" : "Autoqueue found no unplayed recommendation");
        return [];
      }
      pick = outcome.tracks[0]!;
    }
    state.issue = false;
    this.remember(state, pick.ref);
    return [{ track: pick, requestedByUserId: autoQueueRequesterId }];
  }

  public snapshot(player: AutoQueuePlayerView): AutoQueueVoteSnapshot | null {
    const state = this.guilds.get(player.guildId);
    const vote = state?.vote;
    if (!state?.enabled || !vote || vote.source !== player.current || player.upcoming.length > 0
      || player.repeatMode !== "off" || !this.settings.voteEnabled(player.guildId)) return null;
    if (vote.status === "loading") return { status: "loading" };
    if (vote.status !== "ready") return null;
    const tallies = vote.candidates.map(() => 0);
    for (const index of vote.votesByUserId.values()) tallies[index] = (tallies[index] ?? 0) + 1;
    // Derived from the position, so pausing freezes the cutoff and seeking
    // moves it. Streams never lock; a skip closes them.
    const remainingMs = this.remainingMs(player);
    return {
      status: "ready",
      locked: remainingMs !== null && remainingMs <= autoQueueVoteLockMs,
      closesInMs: remainingMs === null ? null : Math.max(0, remainingMs - autoQueueVoteLockMs),
      rerollsLeft: Math.max(0, autoQueueVoteRerollLimit - vote.rerollsUsed),
      lastRerolledByUserId: vote.lastRerolledByUserId,
      leadingIndex: leadingIndex(vote),
      options: vote.candidates.map((track, index) => ({
        title: track.title,
        author: track.author,
        uri: track.pageUrl,
        votes: tallies[index] ?? 0,
        lyricsAvailable: vote.lyricsAvailableByRef.get(track.ref) ?? null,
      })),
    };
  }

  // Toggles a user's vote; returns the option voted for, or null when the
  // click withdrew their vote.
  public vote(player: AutoQueuePlayerView, userId: string, optionIndex: number): number | null {
    const vote = this.requireOpenVote(player);
    if (!vote.candidates[optionIndex]) throw new MusicAutoQueueVoteUnavailableError();
    const withdrawn = vote.votesByUserId.get(userId) === optionIndex;
    if (withdrawn) vote.votesByUserId.delete(userId);
    else vote.votesByUserId.set(userId, optionIndex);
    return withdrawn ? null : optionIndex;
  }

  // Swaps in fresh options (more like the track, or more by its artist),
  // never repeating the ones replaced. The old options and votes stay when
  // the lookup can't produce a real choice. Capped per vote.
  public async reroll(player: AutoQueuePlayerView, userId: string, mode: AutoQueueVoteRerollMode): Promise<void> {
    const vote = this.requireOpenVote(player);
    if (vote.rerollsUsed >= autoQueueVoteRerollLimit) throw new MusicAutoQueueRerollLimitError(autoQueueVoteRerollLimit);
    const state = this.guilds.get(player.guildId)!;
    const replacing = vote.candidates.map((track) => track.ref);
    const limit = this.settings.voteOptionCount(player.guildId);
    const outcome = mode === "artist"
      ? await this.findArtistCandidates(player, vote.source, limit, replacing)
      : await this.findCandidates(player, vote.source, limit, replacing);
    if (state.vote !== vote) throw new MusicAutoQueueVoteUnavailableError();
    if (outcome.status !== "found" || outcome.tracks.length < minimumRerollOptions) {
      throw new MusicAutoQueueRerollEmptyError(mode === "artist" ? cleanArtistName(vote.source.track.author) : null);
    }
    vote.candidates = outcome.tracks;
    vote.votesByUserId.clear();
    vote.rerollsUsed += 1;
    vote.lastRerolledByUserId = userId;
    this.checkCandidateLyrics(player.guildId, state, vote);
  }

  private requireOpenVote(player: AutoQueuePlayerView): VoteState {
    const vote = this.guilds.get(player.guildId)?.vote;
    const snapshot = this.snapshot(player);
    if (!vote || snapshot?.status !== "ready") throw new MusicAutoQueueVoteUnavailableError();
    if (snapshot.locked) throw new MusicAutoQueueVoteClosedError();
    return vote;
  }

  private remainingMs(player: AutoQueuePlayerView): number | null {
    const track = player.current?.track;
    if (!track || track.isLive || track.durationMs <= 0) return null;
    return Math.max(0, track.durationMs - player.positionMs);
  }

  private state(guildId: string): GuildState {
    let state = this.guilds.get(guildId);
    if (!state) {
      state = { enabled: false, issue: false, vote: null, recent: [] };
      this.guilds.set(guildId, state);
    }
    return state;
  }

  private remember(state: GuildState, ref: string): void {
    state.recent = [...state.recent.filter((entry) => entry !== ref), ref].slice(-recentTrackLimit);
  }

  // Ranked, unplayed recommendations for what follows `source`: its YouTube
  // mix first (when it is a YouTube video), then a text search. The first
  // entry is what plain autoqueue would pick, so a vote nobody joins
  // behaves exactly like autoqueue without one.
  private findCandidates(player: AutoQueuePlayerView, source: QueueItem, limit: number, alsoExclude: readonly string[] = []): Promise<Candidates> {
    const state = this.state(player.guildId);
    this.remember(state, source.track.ref);
    const lookups: (() => Promise<readonly MediaTrack[]>)[] = [];
    const youtubeId = source.track.ref.startsWith("youtube:") ? source.track.ref.slice("youtube:".length) : null;
    if (youtubeId) {
      lookups.push(async () => (await this.media.resolve(`https://www.youtube.com/playlist?list=RD${youtubeId}`)).tracks);
    }
    const text = `${cleanArtistName(source.track.author)} ${source.track.title}`.trim();
    lookups.push(() => this.media.search(text, 10));
    return this.collect(player, lookups, limit, alsoExclude, () => true);
  }

  // Other unplayed songs by the source's artist. Results whose artist
  // doesn't match are dropped: an artist search also finds covers,
  // reactions and soundalikes.
  private findArtistCandidates(player: AutoQueuePlayerView, source: QueueItem, limit: number, alsoExclude: readonly string[]): Promise<Candidates> {
    const artist = cleanArtistName(source.track.author);
    if (!artist) return Promise.resolve({ status: "empty" });
    const wanted = artist.toLocaleLowerCase();
    return this.collect(player, [(): Promise<readonly MediaTrack[]> => this.media.search(artist, 10)], limit, alsoExclude,
      (track) => cleanArtistName(track.author).toLocaleLowerCase().includes(wanted));
  }

  private async collect(
    player: AutoQueuePlayerView,
    lookups: readonly (() => Promise<readonly MediaTrack[]>)[],
    limit: number,
    alsoExclude: readonly string[],
    accept: (track: MediaTrack) => boolean,
  ): Promise<Candidates> {
    const excluded = new Set([
      ...(this.guilds.get(player.guildId)?.recent ?? []),
      ...player.previous.map((item) => item.track.ref),
      ...player.upcoming.map((item) => item.track.ref),
      ...alsoExclude,
    ]);
    if (player.current) excluded.add(player.current.track.ref);
    const candidates: MediaTrack[] = [];
    let completed = false;
    let lastError: unknown;
    for (const lookup of lookups) {
      if (candidates.length >= limit) break;
      try {
        const tracks = await lookup();
        completed = true;
        for (const track of tracks) {
          if (candidates.length >= limit) break;
          if (track.isLive || excluded.has(track.ref) || !accept(track)) continue;
          excluded.add(track.ref);
          candidates.push(track);
        }
      } catch (error) {
        lastError = error;
      }
    }
    if (candidates.length > 0) return { status: "found", tracks: candidates };
    return completed ? { status: "empty" } : { status: "failed", error: lastError };
  }

  // Marks which options have synced lyrics, through the shared cache — which
  // also means the winner's lyrics are usually ready when it starts.
  private checkCandidateLyrics(guildId: string, state: GuildState, vote: VoteState): void {
    for (const candidate of vote.candidates) {
      if (vote.lyricsAvailableByRef.has(candidate.ref)) continue;
      this.lyrics.resolve(
        { title: candidate.title, author: candidate.author, durationMs: candidate.durationMs },
        { requestId: randomUUID().slice(0, 8), purpose: "vote", guildId, retry: 0 },
      ).then((resolution) => {
        if (state.vote !== vote || resolution.status === "unavailable") return;
        vote.lyricsAvailableByRef.set(candidate.ref, resolution.status === "found");
        this.onChange(guildId);
      }).catch((error: unknown) => {
        this.logger.warn({ error, guildId }, "Unable to check lyrics for an autoqueue vote option");
      });
    }
  }
}
