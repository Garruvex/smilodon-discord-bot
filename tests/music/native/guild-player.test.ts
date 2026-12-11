import { Readable } from "node:stream";

import { describe, expect, it } from "vitest";

import { MusicServiceUnavailableError, MusicSourceRefusedError } from "../../../src/application/music/music-errors.js";
import { GuildPlayer, type GuildPlayerEvent } from "../../../src/application/music/player/guild-player.js";
import { FakeMedia, FakeSession, flush, silentLogger, track } from "./fakes.js";

function setup(): { player: GuildPlayer; session: FakeSession; media: FakeMedia; events: GuildPlayerEvent[]; sleeps: number[] } {
  const session = new FakeSession();
  const media = new FakeMedia();
  const events: GuildPlayerEvent[] = [];
  const sleeps: number[] = [];
  const player = new GuildPlayer({
    guildId: "g", voiceChannelId: "v", textChannelId: "t", session, media, logger: silentLogger, volume: 100,
    onEvent: (event): void => {
      events.push(event);
    },
    random: (): number => 0,
    sleep: (ms): Promise<void> => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });
  return { player, session, media, events, sleeps };
}

const item = (ref: string, overrides = {}): { track: ReturnType<typeof track>; requestedByUserId: string } => ({ track: track(ref, overrides), requestedByUserId: "u" });
const types = (events: GuildPlayerEvent[]): string[] => events.map((event) => event.type);

describe("GuildPlayer", () => {
  it("plays the first item, queues the rest and prefetches the next two", async () => {
    const { player, session, media, events } = setup();
    expect(await player.add([item("a"), item("b"), item("c"), item("d")])).toBeNull();
    expect(session.played).toHaveLength(1);
    expect(media.streams[0]).toMatchObject({ ref: "a", options: { startMs: 0, volume: 100, filter: "off" } });
    expect(media.prefetched.at(-1)).toEqual(["b", "c"]);
    expect(types(events)).toContain("trackStarted");
    expect(await player.add([item("e")])).toBe(4);
  });

  it("moves on when a track finishes and reports the end of the queue", async () => {
    const { player, session, media, events } = setup();
    await player.add([item("a"), item("b")]);
    session.end("finished", 200_000);
    await flush();
    expect(media.streams.map((call) => call.ref)).toEqual(["a", "b"]);
    expect(types(events)).toContain("queueRunningOut");
    session.end("finished", 200_000);
    await flush();
    expect(player.current).toBeNull();
    expect(types(events).at(-1)).toBe("queueEnded");
  });

  it("reopens at the current position for seek, volume and filters", async () => {
    const { player, session, media, events } = setup();
    await player.add([item("a")]);
    await player.seek(60_000);
    expect(media.streams.at(-1)?.options.startMs).toBe(60_000);
    session.playedMs = 10_000;
    await player.setFilter("nightcore");
    expect(media.streams.at(-1)?.options).toEqual({ startMs: 70_000, volume: 100, filter: "nightcore" });
    session.playedMs = 8_000;
    expect(player.positionMs).toBe(80_000);
    await player.setVolume(50);
    expect(media.streams.at(-1)?.options.volume).toBe(50);
    expect(types(events).filter((type) => type === "trackStarted")).toHaveLength(1);
  });

  it("reopens a stream cut short where it stopped", async () => {
    const { player, session, media } = setup();
    await player.add([item("a"), item("b")]);
    session.end("finished", 50_000);
    await flush();
    expect(media.streams.at(-1)).toMatchObject({ ref: "a", options: { startMs: 50_000 } });
  });

  it("reopens a livestream at the live edge", async () => {
    const { player, session, media } = setup();
    await player.add([item("live", { isLive: true, durationMs: 0 }), item("b")]);
    await player.seek(30_000);
    expect(media.streams).toHaveLength(1);
    session.end("finished", 3_600_000);
    await flush();
    expect(media.streams.at(-1)).toMatchObject({ ref: "live", options: { startMs: 0 } });
  });

  it("retries a failing stream three times with backoff, then skips", async () => {
    const { player, media, events, sleeps } = setup();
    media.openBehaviour = (call): Promise<Readable> => call.ref === "a" ? Promise.reject(new MusicServiceUnavailableError()) : Promise.resolve(Readable.from([]));
    await player.add([item("a"), item("b")]);
    expect(sleeps).toEqual([1_000, 2_000, 4_000]);
    expect(media.streams.map((call) => call.ref)).toEqual(["a", "a", "a", "a", "b"]);
    expect(types(events)).toEqual(expect.arrayContaining(["mediaUnavailable", "trackFailed"]));
    expect(player.current?.track.ref).toBe("b");
  });

  it("keeps reopening a long stream whose drops come after healthy playback", async () => {
    const { player, session, media, events } = setup();
    await player.add([item("live", { isLive: true, durationMs: 0 }), item("b")]);
    for (let drop = 0; drop < 6; drop += 1) {
      session.end("error", 4 * 3_600_000);
      await flush();
    }
    expect(media.streams.map((call) => call.ref)).toEqual(Array(7).fill("live"));
    expect(types(events)).not.toContain("trackFailed");
  });

  it("still skips a stream that keeps dropping at once", async () => {
    const { player, session, media } = setup();
    await player.add([item("a"), item("b")]);
    for (let drop = 0; drop < 4; drop += 1) {
      session.end("error", 1_000);
      await flush();
    }
    expect(media.streams.map((call) => call.ref)).toEqual(["a", "a", "a", "a", "b"]);
  });

  it("skips a refused item at once", async () => {
    const { player, media, sleeps } = setup();
    media.openBehaviour = (call): Promise<Readable> => call.ref === "gone" ? Promise.reject(new MusicSourceRefusedError("not_found", "gone")) : Promise.resolve(Readable.from([]));
    await player.add([item("gone"), item("b")]);
    expect(sleeps).toEqual([]);
    expect(player.current?.track.ref).toBe("b");
  });

  it("lets a newer skip supersede a stream still opening", async () => {
    const { player, session, media } = setup();
    let release: ((stream: Readable) => void) | null = null;
    media.openBehaviour = (call): Promise<Readable> => call.ref === "a"
      ? new Promise((resolve) => {
        release = resolve;
      })
      : Promise.resolve(Readable.from([]));
    const adding = player.add([item("a"), item("b")]);
    await flush();
    await player.skip();
    expect(media.streams[0]?.signal.aborted).toBe(true);
    const stale = Readable.from([]);
    release!(stale);
    await adding;
    expect(stale.destroyed).toBe(true);
    expect(session.played).toHaveLength(1);
    expect(player.current?.track.ref).toBe("b");
  });

  it("goes back, repeats and cleans up on disconnect", async () => {
    const { player, session, media, events } = setup();
    await player.add([item("a"), item("b")]);
    await player.skip();
    expect((await player.back())?.track.ref).toBe("a");
    player.setRepeat("track");
    session.end("finished", 200_000);
    await flush();
    expect(media.streams.at(-1)?.ref).toBe("a");
    session.disconnect();
    expect(session.destroyed).toBe(true);
    expect(player.isDestroyed).toBe(true);
    expect(types(events).at(-1)).toBe("destroyed");
  });
});

describe("GuildPlayer autoqueue hook", () => {
  it("asks for more when the queue runs out, on finish and on skip", async () => {
    const session = new FakeSession();
    const media = new FakeMedia();
    const asked: string[] = [];
    const player = new GuildPlayer({
      guildId: "g", voiceChannelId: "v", textChannelId: "t", session, media, logger: silentLogger, volume: 100,
      onEvent: (): void => undefined,
      whenQueueRunsOut: (last): Promise<readonly { track: ReturnType<typeof track>; requestedByUserId: string }[]> => {
        asked.push(last.track.ref);
        return Promise.resolve(asked.length === 1 ? [item("auto")] : []);
      },
    });
    await player.add([item("a")]);
    session.end("finished", 200_000);
    await flush();
    expect(player.current?.track.ref).toBe("auto");
    await player.skip();
    expect(asked).toEqual(["a", "auto"]);
    expect(player.current).toBeNull();
  });
});
