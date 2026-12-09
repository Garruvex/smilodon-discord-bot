import { describe, expect, it, vi } from "vitest";
import type { Client } from "discord.js";

import type { LyricsResolution } from "../../../src/application/music/features/lyrics-resolver.js";
import { MusicPlayerNotFoundError, MusicSourceRefusedError } from "../../../src/application/music/music-errors.js";
import { MusicEventBus } from "../../../src/application/music/music-event-bus.js";
import type { GuildConfigurationProvider } from "../../../src/config/guild-configuration-provider.js";
import { NativeMusicGateway } from "../../../src/infrastructure/native-music/native-music-gateway.js";
import { FakeMedia, FakeSession, flush, silentLogger, track } from "./fakes.js";

function fakeClient(): Client {
  const channel = { isVoiceBased: (): boolean => true, type: 2, permissionsFor: (): { has: () => boolean } => ({ has: (): boolean => true }) };
  const guild = { members: { me: { voice: { channelId: "v" } } }, channels: { cache: { get: (): typeof channel => channel } } };
  return { guilds: { cache: { get: (): typeof guild => guild } } } as unknown as Client;
}

function setup(): { gateway: NativeMusicGateway; media: FakeMedia; sessions: FakeSession[]; reasons: string[] } {
  const media = new FakeMedia();
  const sessions: FakeSession[] = [];
  const bus = new MusicEventBus();
  const reasons: string[] = [];
  bus.subscribe((event) => {
    reasons.push(event.reason);
    return Promise.resolve();
  });
  const provider = { find: () => ({ music: { defaultVolume: 70 } }) } as unknown as GuildConfigurationProvider;
  const gateway = new NativeMusicGateway(fakeClient(), media, silentLogger, bus, provider, {
    lyricsResolver: { resolve: (): Promise<LyricsResolution> => Promise.resolve({ status: "not_found" }) },
    createSession: (): Promise<FakeSession> => {
      const session = new FakeSession();
      sessions.push(session);
      return Promise.resolve(session);
    },
  });
  return { gateway, media, sessions, reasons };
}

const request = { guildId: "g", voiceChannelId: "v", textChannelId: "t", requestedByUserId: "u", query: "song" };

describe("NativeMusicGateway", () => {
  it("joins once, plays, queues and reports a snapshot", async () => {
    const { gateway, media, sessions, reasons } = setup();
    media.resolveResult = [track("a")];
    const first = await gateway.enqueue(request);
    expect(first).toMatchObject({ startedPlayback: true, queuePosition: null, addedTrackCount: 1, firstTrack: { identifier: "a" } });
    media.resolveResult = [track("b"), track("c")];
    const second = await gateway.enqueue(request);
    expect(second).toMatchObject({ startedPlayback: false, queuePosition: 1, addedTrackCount: 2 });
    expect(sessions).toHaveLength(1);
    expect(gateway.getQueue("g").map((t) => t.identifier)).toEqual(["b", "c"]);
    const snapshot = gateway.getSnapshot("g");
    expect(snapshot).toMatchObject({ volume: 70, queueLength: 2, currentTrack: { identifier: "a", positionMs: 0 } });
    expect(gateway.getPlayHistory("g").map((t) => t.identifier)).toEqual(["a"]);
    await flush();
    expect(reasons).toContain("track_started");
  });

  it("passes refusals through and needs a player for controls", async () => {
    const { gateway, media } = setup();
    vi.spyOn(media, "resolve").mockRejectedValue(new MusicSourceRefusedError("refused_site", "no"));
    await expect(gateway.enqueue(request)).rejects.toBeInstanceOf(MusicSourceRefusedError);
    expect(gateway.hasPlayer("g")).toBe(false);
    await expect(gateway.skip("g")).rejects.toBeInstanceOf(MusicPlayerNotFoundError);
  });

  it("forgets the player when it is stopped or disconnected", async () => {
    const { gateway, media, sessions, reasons } = setup();
    media.resolveResult = [track("a")];
    await gateway.enqueue(request);
    await gateway.stop("g");
    expect(gateway.hasPlayer("g")).toBe(false);
    expect(sessions[0]?.destroyed).toBe(true);
    await gateway.enqueue(request);
    sessions[1]?.disconnect();
    expect(gateway.hasPlayer("g")).toBe(false);
    await flush();
    expect(reasons.filter((reason) => reason === "player_destroyed")).toHaveLength(2);
  });

  it("applies filters through the media service", async () => {
    const { gateway, media } = setup();
    media.resolveResult = [track("a")];
    await gateway.enqueue(request);
    await gateway.setFilterPreset("g", "bassboost");
    expect(media.streams.at(-1)?.options.filter).toBe("bassboost");
  });
});
