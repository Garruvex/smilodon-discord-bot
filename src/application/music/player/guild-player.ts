import type { Logger } from "pino";

import { MusicQueue, type QueueRepeatMode } from "../../../domain/music/music-queue.js";
import type { MediaService, MediaTrack } from "../media-service.js";
import { MusicServiceUnavailableError, MusicSourceRefusedError } from "../music-errors.js";
import type { MusicFilterPreset } from "../music-player-gateway.js";
import type { PlaybackEndReason, PlaybackSession } from "./playback-session.js";

export interface QueueItem {
  readonly track: MediaTrack;
  readonly requestedByUserId: string;
}

export type GuildPlayerEvent =
  | { type: "trackStarted"; item: QueueItem }
  | { type: "queueChanged" }
  // The last queued item started; autoqueue picks what follows.
  | { type: "queueRunningOut"; item: QueueItem }
  | { type: "queueEnded" }
  | { type: "paused" }
  | { type: "resumed" }
  | { type: "volumeChanged" }
  | { type: "trackFailed"; item: QueueItem; error: unknown }
  | { type: "mediaUnavailable" }
  | { type: "destroyed"; reason: string };

// How much faster than real time each filter plays the source, so the
// position clock stays right (plan §4.5).
export const filterSpeed: Readonly<Record<MusicFilterPreset, number>> = {
  off: 1, nightcore: 1.25, vaporwave: 0.8, bassboost: 1, pop: 1, eightD: 1, karaoke: 1, vibrato: 1, tremolo: 1,
};

const maxReopenAttempts = 3;
// A stream that played this long before dropping was healthy: the next
// drop starts a fresh count. Otherwise a 24/7 livestream (its links expire
// every few hours) or a long mix would be skipped after its fourth drop.
const healthyPlaybackMs = 30_000;
// A non-live stream that ends this far before the track's length ended
// early (a dropped connection), not because the song finished.
const earlyEndToleranceMs = 5_000;

export interface GuildPlayerOptions {
  readonly guildId: string;
  readonly voiceChannelId: string;
  readonly textChannelId: string;
  readonly session: PlaybackSession;
  readonly media: MediaService;
  readonly logger: Logger;
  readonly volume: number;
  readonly onEvent: (event: GuildPlayerEvent) => void;
  readonly random?: () => number;
  // Asked for more items when the queue runs out after `last` (autoqueue);
  // an empty answer ends playback.
  readonly whenQueueRunsOut?: (last: QueueItem) => Promise<readonly QueueItem[]>;
  readonly sleep?: (ms: number) => Promise<void>;
}

// The orchestrator for one server (plan §3.4): it asks the queue what plays,
// opens that item's stream from the media service and hands it to the voice
// session. Seek, volume and filter changes reopen the stream at the current
// position; a failed stream is reopened up to three times before skipping.
export class GuildPlayer {
  public readonly guildId: string;
  public readonly voiceChannelId: string;
  public readonly textChannelId: string;
  public volume: number;
  public filter: MusicFilterPreset = "off";
  private readonly queue = new MusicQueue<QueueItem>();
  // Where the current stream started, in track time.
  private startMs = 0;
  private generation = 0;
  private opening: AbortController | null = null;
  private failures = 0;
  private destroyed = false;
  private readonly sleep: (ms: number) => Promise<void>;

  public constructor(private readonly options: GuildPlayerOptions) {
    this.guildId = options.guildId;
    this.voiceChannelId = options.voiceChannelId;
    this.textChannelId = options.textChannelId;
    this.volume = options.volume;
    this.sleep = options.sleep ?? ((ms): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)));
    options.session.onEnded((reason): void => void this.handleEnded(reason));
    options.session.onDisconnected((): void => this.destroy("Voice connection lost"));
  }

  public get current(): QueueItem | null {
    return this.queue.current;
  }

  public get upcoming(): readonly QueueItem[] {
    return this.queue.upcoming;
  }

  public get previous(): readonly QueueItem[] {
    return this.queue.previous;
  }

  public get previousCount(): number {
    return this.queue.previous.length;
  }

  public get repeatMode(): QueueRepeatMode {
    return this.queue.repeatMode;
  }

  public get isDestroyed(): boolean {
    return this.destroyed;
  }

  public get paused(): boolean {
    return this.options.session.status === "paused";
  }

  public get positionMs(): number {
    const current = this.queue.current;
    if (!current) return 0;
    const position = this.startMs + this.options.session.playedMs * filterSpeed[this.filter];
    return current.track.isLive ? position : Math.min(position, current.track.durationMs);
  }

  // Adds items; starts playing when nothing was. Returns the 1-based
  // position of the first added item, or null when it started playing.
  public async add(items: readonly QueueItem[]): Promise<number | null> {
    const wasIdle = this.queue.current === null;
    const position = this.queue.add(...items);
    if (wasIdle) {
      await this.startCurrent(0, true);
    } else {
      this.afterQueueChange();
    }
    return position;
  }

  public async skip(): Promise<QueueItem | null> {
    const last = this.queue.current;
    await this.playOrEnd(this.queue.next("skipped"), last);
    return this.queue.current;
  }

  public async skipTo(position: number): Promise<QueueItem | null> {
    const next = this.queue.skipTo(position);
    if (next) await this.startCurrent(0, true);
    return next;
  }

  public async back(): Promise<QueueItem | null> {
    const previous = this.queue.back();
    if (previous) await this.startCurrent(0, true);
    return previous;
  }

  public async seek(positionMs: number): Promise<QueueItem | null> {
    const current = this.queue.current;
    if (!current || current.track.isLive) return current;
    await this.startCurrent(Math.max(0, Math.min(positionMs, current.track.durationMs)), false);
    return current;
  }

  public async setVolume(volume: number): Promise<void> {
    this.volume = volume;
    await this.reopenAtPosition();
    this.emit({ type: "volumeChanged" });
  }

  public async setFilter(filter: MusicFilterPreset): Promise<void> {
    // Read the position at the old filter's speed before switching.
    const position = this.positionMs;
    this.filter = filter;
    if (this.queue.current) await this.startCurrent(position, false);
  }

  public setRepeat(mode: QueueRepeatMode): void {
    this.queue.setRepeat(mode);
    this.afterQueueChange();
  }

  public shuffle(): void {
    this.queue.shuffle(this.options.random);
    this.afterQueueChange();
  }

  public remove(position: number): QueueItem | null {
    const removed = this.queue.remove(position);
    if (removed) this.afterQueueChange();
    return removed;
  }

  public move(from: number, to: number): QueueItem | null {
    const moved = this.queue.move(from, to);
    if (moved) this.afterQueueChange();
    return moved;
  }

  public clear(): number {
    const count = this.queue.clear();
    this.afterQueueChange();
    return count;
  }

  public pause(): void {
    this.options.session.pause();
    this.emit({ type: "paused" });
  }

  public resume(): void {
    this.options.session.resume();
    this.emit({ type: "resumed" });
  }

  public destroy(reason: string): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.generation += 1;
    this.opening?.abort();
    this.queue.reset();
    this.options.session.destroy();
    this.emit({ type: "destroyed", reason });
  }

  private async reopenAtPosition(): Promise<void> {
    if (this.queue.current) await this.startCurrent(this.positionMs, false);
  }

  private async playOrEnd(next: QueueItem | null, last: QueueItem | null): Promise<void> {
    if (!next && last && this.options.whenQueueRunsOut && !this.destroyed) {
      const generation = this.generation;
      let more: readonly QueueItem[] = [];
      try {
        more = await this.options.whenQueueRunsOut(last);
      } catch (error) {
        this.options.logger.warn({ error }, "Finding more to play failed");
      }
      // Something else (a /play, a stop) changed the player meanwhile.
      if (generation !== this.generation || this.destroyed) return;
      if (more.length > 0 && this.queue.current === null) {
        this.queue.add(...more);
        next = this.queue.current;
      }
    }
    if (next) {
      await this.startCurrent(0, true);
      return;
    }
    this.generation += 1;
    this.opening?.abort();
    this.options.session.stop();
    this.startMs = 0;
    this.afterQueueChange();
    this.emit({ type: "queueEnded" });
  }

  // Opens the current item's stream at `startMs`. A newer call (another
  // skip, seek or volume change) supersedes an older one still opening.
  private async startCurrent(startMs: number, isNewItem: boolean): Promise<void> {
    const item = this.queue.current;
    if (!item || this.destroyed) return;
    const generation = ++this.generation;
    this.opening?.abort();
    const controller = new AbortController();
    this.opening = controller;
    if (isNewItem) this.failures = 0;
    try {
      const audio = await this.options.media.openStream(item.track.ref, {
        startMs: item.track.isLive ? 0 : startMs,
        volume: this.volume,
        filter: this.filter,
      }, controller.signal);
      if (generation !== this.generation) {
        audio.destroy();
        return;
      }
      this.startMs = item.track.isLive ? 0 : startMs;
      this.options.session.play(audio);
    } catch (error) {
      if (generation !== this.generation || controller.signal.aborted) return;
      await this.handleOpenFailure(item, startMs, error);
      return;
    } finally {
      if (this.opening === controller) this.opening = null;
    }
    if (isNewItem) {
      this.emit({ type: "trackStarted", item });
      if (this.queue.upcoming.length === 0) this.emit({ type: "queueRunningOut", item });
      this.afterQueueChange();
    }
  }

  private async handleOpenFailure(item: QueueItem, startMs: number, error: unknown): Promise<void> {
    // The service refused this item (removed video, bot check): retrying
    // won't help, so move on.
    if (error instanceof MusicSourceRefusedError) {
      this.options.logger.warn({ ref: item.track.ref, code: error.code }, "Media service refused a queued track; skipping");
      this.emit({ type: "trackFailed", item, error });
      await this.playOrEnd(this.queue.next("skipped"), item);
      return;
    }
    await this.retryOrSkip(item, startMs, error);
  }

  private async retryOrSkip(item: QueueItem, startMs: number, error: unknown): Promise<void> {
    this.failures += 1;
    if (this.failures > maxReopenAttempts) {
      this.options.logger.warn({ ref: item.track.ref, error: error instanceof Error ? error.message : String(error) }, "Track kept failing; skipping");
      if (error instanceof MusicServiceUnavailableError) this.emit({ type: "mediaUnavailable" });
      this.emit({ type: "trackFailed", item, error });
      await this.playOrEnd(this.queue.next("skipped"), item);
      return;
    }
    const generation = this.generation;
    await this.sleep(1_000 * 2 ** (this.failures - 1));
    if (generation !== this.generation || this.queue.current !== item || this.destroyed) return;
    await this.startCurrent(startMs, false);
  }

  private async handleEnded(reason: PlaybackEndReason): Promise<void> {
    const item = this.queue.current;
    if (!item || this.destroyed) return;
    const position = this.positionMs;
    const endedEarly = item.track.isLive || position < item.track.durationMs - earlyEndToleranceMs;
    if (reason === "error" || endedEarly) {
      if (this.options.session.playedMs >= healthyPlaybackMs) this.failures = 0;
      // Reopen where it stopped (a livestream at its live edge).
      await this.retryOrSkip(item, item.track.isLive ? 0 : position, new Error(`stream ended (${reason})`));
      return;
    }
    await this.playOrEnd(this.queue.next("finished"), item);
  }

  private afterQueueChange(): void {
    const refs = this.queue.upcoming.slice(0, 2).filter((item) => !item.track.isLive).map((item) => item.track.ref);
    this.options.media.prefetch(refs);
    this.emit({ type: "queueChanged" });
  }

  private emit(event: GuildPlayerEvent): void {
    try {
      this.options.onEvent(event);
    } catch (error) {
      this.options.logger.error({ error, event: event.type }, "Music player event listener failed");
    }
  }
}
