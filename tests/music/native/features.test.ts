import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AutoQueueService, autoQueueVoteRerollLimit, type AutoQueuePlayerView } from "../../../src/application/music/features/auto-queue.js";
import type { LyricsResolution } from "../../../src/application/music/features/lyrics-resolver.js";
import { PlaybackLyricsService } from "../../../src/application/music/features/playback-lyrics.js";
import { VoiceLifecycleService, type LifecyclePlayer } from "../../../src/application/music/features/voice-lifecycle.js";
import type { MediaTrack } from "../../../src/application/music/media-service.js";
import {
  MusicAutoQueueRerollEmptyError,
  MusicAutoQueueRerollLimitError,
  MusicAutoQueueVoteClosedError,
} from "../../../src/application/music/music-errors.js";
import type { QueueItem } from "../../../src/application/music/player/guild-player.js";
import type { GuildConfigurationProvider } from "../../../src/config/guild-configuration-provider.js";
import { FakeMedia, flush, silentLogger, track } from "./fakes.js";

const item = (ref: string, overrides: Partial<MediaTrack> = {}): QueueItem => ({ track: track(ref, overrides), requestedByUserId: "u" });

function view(overrides: Partial<AutoQueuePlayerView> = {}): AutoQueuePlayerView {
  return { guildId: "g", current: item("youtube:src000000aa", { author: "Rick Astley - Topic", title: "Song" }), upcoming: [], previous: [], repeatMode: "off", positionMs: 0, ...overrides };
}

describe("AutoQueueService", () => {
  function setup(): { service: AutoQueueService; media: FakeMedia; changes: string[] } {
    const media = new FakeMedia();
    const changes: string[] = [];
    const service = new AutoQueueService(media, { resolve: (): Promise<LyricsResolution> => Promise.resolve({ status: "found", lines: [] }) },
      { voteEnabled: (): boolean => true, voteOptionCount: (): number => 3 }, silentLogger, (guildId) => changes.push(guildId));
    return { service, media, changes };
  }

  it("opens a vote from the YouTube mix, excluding played tracks, and queues the winner", async () => {
    const { service, media } = setup();
    const player = view({ previous: [item("youtube:played00000")] });
    const resolveSpy = vi.spyOn(media, "resolve").mockResolvedValue({ playlistName: "Mix", tracks: [track("youtube:src000000aa"), track("youtube:played00000"), track("youtube:a"), track("youtube:b")] });
    vi.spyOn(media, "search").mockResolvedValue([track("youtube:c"), track("youtube:d")]);
    service.toggle(player);
    expect(service.snapshot(player)).toEqual({ status: "loading" });
    await flush();
    const snapshot = service.snapshot(player);
    expect(snapshot?.status === "ready" && snapshot.options.map((o) => o.uri)).toEqual([
      "https://www.youtube.com/watch?v=youtube:a", "https://www.youtube.com/watch?v=youtube:b", "https://www.youtube.com/watch?v=youtube:c",
    ]);
    expect(resolveSpy).toHaveBeenCalledWith("https://www.youtube.com/playlist?list=RDsrc000000aa");
    expect(service.vote(player, "u1", 2)).toBe(2);
    expect(service.vote(player, "u2", 2)).toBe(2);
    expect(service.vote(player, "u2", 2)).toBeNull();
    const next = await service.next(player, player.current!);
    expect(next.map((i) => [i.track.ref, i.requestedByUserId])).toEqual([["youtube:c", "autoqueue"]]);
  });

  it("locks near the end, caps rerolls and keeps options when a reroll finds too few", async () => {
    const { service, media } = setup();
    const many = [track("youtube:a"), track("youtube:b"), track("youtube:c"), track("youtube:d"), track("youtube:e"), track("youtube:f"), track("youtube:g"), track("youtube:h"), track("youtube:i"), track("youtube:j"), track("youtube:k"), track("youtube:l")];
    vi.spyOn(media, "resolve").mockRejectedValue(new Error("mix failed"));
    vi.spyOn(media, "search").mockResolvedValue(many);
    const player = view();
    service.toggle(player);
    await flush();
    for (let i = 0; i < autoQueueVoteRerollLimit; i += 1) await service.reroll(player, "u", "similar");
    await expect(service.reroll(player, "u", "similar")).rejects.toBeInstanceOf(MusicAutoQueueRerollLimitError);
    const near = { ...player, positionMs: 195_000 };
    expect(service.snapshot(near)).toMatchObject({ status: "ready", locked: true });
    expect(() => service.vote(near, "u", 0)).toThrow(MusicAutoQueueVoteClosedError);

    const fresh = setup();
    vi.spyOn(fresh.media, "resolve").mockRejectedValue(new Error("x"));
    vi.spyOn(fresh.media, "search").mockResolvedValueOnce([track("youtube:a"), track("youtube:b")]).mockResolvedValue([track("youtube:other", { author: "Someone Else" })]);
    const p2 = view();
    fresh.service.toggle(p2);
    await flush();
    await expect(fresh.service.reroll(p2, "u", "artist")).rejects.toBeInstanceOf(MusicAutoQueueRerollEmptyError);
    expect(fresh.service.snapshot(p2)).toMatchObject({ status: "ready", rerollsLeft: autoQueueVoteRerollLimit });
  });

  it("falls back to a fresh pick and reports an issue when nothing is found", async () => {
    const { service, media } = setup();
    vi.spyOn(media, "resolve").mockRejectedValue(new Error("x"));
    vi.spyOn(media, "search").mockResolvedValue([]);
    const player = view({ upcoming: [item("youtube:queued")] });
    service.toggle(player);
    expect(await service.next(player, player.current!)).toEqual([]);
    expect(service.hasIssue("g")).toBe(true);
    service.toggle(player);
    expect(await service.next(player, player.current!)).toEqual([]);
  });
});

describe("PlaybackLyricsService", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("retries an outage, ignores stale results and windows lines", async () => {
    const answers: LyricsResolution[] = [
      { status: "unavailable", retryable: true },
      { status: "found", lines: [{ timestampMs: 0, line: "one" }, { timestampMs: 5_000, line: "two" }] },
    ];
    const resolve = vi.fn(() => Promise.resolve(answers.shift()!));
    const changes: string[] = [];
    const lyrics = new PlaybackLyricsService({ resolve }, silentLogger, (g) => changes.push(g));
    expect(lyrics.toggle("g")).toBe(true);
    lyrics.trackStarted("g", { title: "Song", author: "A", durationMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(lyrics.snapshot("g", 0, false).lyricsOutage).toBe("retrying");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(lyrics.snapshot("g", 1_000, true)).toMatchObject({ lyricsEnabled: true, currentLyricLine: "one", upcomingLyricLines: ["two"], nextLyricLineInMs: 4_000 });

    let release: (value: LyricsResolution) => void = () => undefined;
    resolve.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    lyrics.trackStarted("g", { title: "Slow", author: "A" });
    resolve.mockResolvedValueOnce({ status: "not_found" });
    lyrics.trackStarted("g", { title: "Next", author: "A" });
    await vi.advanceTimersByTimeAsync(0);
    release({ status: "found", lines: [{ timestampMs: 0, line: "stale" }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(lyrics.snapshot("g", 0, false)).toMatchObject({ lyricsUnavailable: true, currentLyricLine: null });
  });
});

describe("VoiceLifecycleService", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const music = { emptyQueueAction: "disconnect", emptyQueueDelayMs: 60_000, emptyChannelAction: "pause", emptyChannelGracePeriodMs: 30_000, resumeWhenOccupied: true };
  function player(): LifecyclePlayer & { destroyed: string | null } {
    const p = {
      guildId: "g", current: null, upcoming: [], paused: false, destroyed: null as string | null,
      pause: (): void => { p.paused = true; },
      resume: (): void => { p.paused = false; },
      destroy: (reason: string): void => { p.destroyed = reason; },
    };
    return p;
  }

  it("leaves after the empty-queue delay unless 24/7 or a new track", () => {
    const lifecycle = new VoiceLifecycleService({ find: () => ({ music }) } as unknown as GuildConfigurationProvider);
    const p = player();
    lifecycle.queueEnded(p);
    lifecycle.trackStarted("g");
    vi.advanceTimersByTime(60_000);
    expect(p.destroyed).toBeNull();
    lifecycle.queueEnded(p);
    expect(lifecycle.toggleTwentyFourSeven(p)).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(p.destroyed).toBeNull();
    expect(lifecycle.toggleTwentyFourSeven(p)).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(p.destroyed).toBe("Queue remained empty");
  });

  it("auto-pauses an empty channel and resumes when someone returns", () => {
    const lifecycle = new VoiceLifecycleService({ find: () => ({ music }) } as unknown as GuildConfigurationProvider);
    const p = player();
    lifecycle.channelOccupancy(p, 0);
    vi.advanceTimersByTime(30_000);
    expect(p.paused).toBe(true);
    lifecycle.channelOccupancy(p, 1);
    expect(p.paused).toBe(false);
  });
});
