import {
  MusicPlayerNotFoundError,
  MusicRateLimitError,
  MusicVoiceChannelMismatchError,
  MusicVoiceChannelRequiredError,
} from "./music-errors.js";
import { PlaybackRateLimiter } from "./playback-rate-limiter.js";
import type {
  AutoQueueVoteRerollMode,
  EnqueueRequest,
  MusicFilterPreset,
  MusicPlayerSnapshot,
  MusicRepeatMode,
  MusicPlayerGateway,
} from "./music-player-gateway.js";
import type { EnqueueResult } from "../../domain/music/music-track.js";

export interface PlaybackActor {
  guildId: string;
  textChannelId: string;
  userId: string;
  voiceChannelId: string | null;
  // True only when DJ mode is on for the guild and this actor holds the
  // musicController/botAdministrator role — see music-command-support.ts.
  // Lets a privileged member control an existing player (skip/pause/volume/
  // etc.) without being physically in its voice channel. Never applies to
  // enqueue(), which uses allowQueueWithoutVoiceChannel below instead.
  bypassVoiceChannelCheck: boolean;
  // True only when the guild's "open queue requests" setting is on (see
  // GuildMusicConfiguration.openQueueRequestsEnabled) — independent of DJ
  // mode and of this actor's roles. Lets enqueue() add a track to an
  // *already-running* player without the requester being in its voice
  // channel. Never applies to assertControllablePlayer()'s checks
  // (pause/skip/stop/etc.) — those always require physical presence.
  allowQueueWithoutVoiceChannel: boolean;
}

export class PlaybackService {
  private readonly rateLimiter = new PlaybackRateLimiter();

  public constructor(private readonly playerGateway: MusicPlayerGateway) {}

  public async enqueue(actor: PlaybackActor, query: string, operation?: Pick<EnqueueRequest, "signal" | "beforeCommit">): Promise<EnqueueResult> {
    const remainingSeconds = this.rateLimiter.check(actor.guildId, actor.userId);
    if (remainingSeconds !== null) {
      throw new MusicRateLimitError(remainingSeconds);
    }

    const voiceChannelId = this.resolveEnqueueVoiceChannel(actor);

    const request: EnqueueRequest = {
      guildId: actor.guildId,
      voiceChannelId,
      textChannelId: actor.textChannelId,
      query,
      requestedByUserId: actor.userId,
      ...(operation?.signal ? { signal: operation.signal } : {}), ...(operation?.beforeCommit ? { beforeCommit: operation.beforeCommit } : {}),
    };

    // Recorded before the search so failed lookups are rate limited too; the
    // gateway performs a media-service search before it can reject a bad query.
    this.rateLimiter.record(actor.guildId, actor.userId);
    return this.playerGateway.enqueue(request);
  }

  public async pause(actor: PlaybackActor): Promise<void> {
    this.assertControllablePlayer(actor);
    await this.playerGateway.pause(actor.guildId);
  }

  public async resume(actor: PlaybackActor): Promise<void> {
    this.assertControllablePlayer(actor);
    await this.playerGateway.resume(actor.guildId);
  }

  public async stop(actor: PlaybackActor): Promise<void> {
    this.assertControllablePlayer(actor);
    await this.playerGateway.stop(actor.guildId);
  }

  public async skip(actor: PlaybackActor): Promise<void> {
    this.assertControllablePlayer(actor);
    await this.playerGateway.skip(actor.guildId);
  }

  public async skipTo(actor: PlaybackActor, position: number): Promise<EnqueueResult["firstTrack"]> {
    this.assertControllablePlayer(actor);
    return this.playerGateway.skipTo(actor.guildId, position);
  }

  public async previous(actor: PlaybackActor): Promise<void> {
    this.assertControllablePlayer(actor);
    await this.playerGateway.previous(actor.guildId);
  }

  public async changeVolume(
    actor: PlaybackActor,
    delta: number,
    maximum: number,
  ): Promise<void> {
    this.assertControllablePlayer(actor);
    await this.playerGateway.changeVolume(actor.guildId, delta, maximum);
  }

  public async setVolume(actor: PlaybackActor, volume: number, maximum: number): Promise<void> {
    this.assertControllablePlayer(actor);
    await this.playerGateway.setVolume(actor.guildId, volume, maximum);
  }

  public async shuffle(actor: PlaybackActor): Promise<void> {
    this.assertControllablePlayer(actor);
    await this.playerGateway.shuffle(actor.guildId);
  }

  public getQueue(guildId: string): readonly EnqueueResult["firstTrack"][] {
    return this.playerGateway.getQueue(guildId);
  }

  public getPlayHistory(guildId: string): ReturnType<MusicPlayerGateway["getPlayHistory"]> {
    return this.playerGateway.getPlayHistory(guildId);
  }

  public async removeQueueTrack(actor: PlaybackActor, position: number): Promise<EnqueueResult["firstTrack"]> {
    this.assertControllablePlayer(actor);
    return this.playerGateway.removeQueueTrack(actor.guildId, position);
  }

  public async clearQueue(actor: PlaybackActor): Promise<number> {
    this.assertControllablePlayer(actor);
    return this.playerGateway.clearQueue(actor.guildId);
  }

  public async moveQueueTrack(actor: PlaybackActor, from: number, to: number): Promise<EnqueueResult["firstTrack"]> {
    this.assertControllablePlayer(actor);
    return this.playerGateway.moveQueueTrack(actor.guildId, from, to);
  }

  public async seek(actor: PlaybackActor, positionMs: number): Promise<EnqueueResult["firstTrack"]> {
    this.assertControllablePlayer(actor);
    return this.playerGateway.seek(actor.guildId, positionMs);
  }

  public async replay(actor: PlaybackActor): Promise<EnqueueResult["firstTrack"]> {
    this.assertControllablePlayer(actor);
    return this.playerGateway.replay(actor.guildId);
  }

  public async setRepeatMode(actor: PlaybackActor, mode: MusicRepeatMode): Promise<void> {
    this.assertControllablePlayer(actor);
    await this.playerGateway.setRepeatMode(actor.guildId, mode);
  }

  public async setFilterPreset(actor: PlaybackActor, preset: MusicFilterPreset): Promise<void> {
    this.assertControllablePlayer(actor);
    await this.playerGateway.setFilterPreset(actor.guildId, preset);
  }

  public getSnapshot(guildId: string): MusicPlayerSnapshot | null {
    return this.playerGateway.getSnapshot(guildId);
  }

  public async toggleAutoQueue(actor: PlaybackActor): Promise<boolean> {
    this.assertControllablePlayer(actor);
    return this.playerGateway.toggleAutoQueue(actor.guildId);
  }

  // The vote is for whoever is actually listening, so unlike the other
  // controls there's no DJ bypass: voters must be in the bot's channel.
  public voteAutoQueue(actor: PlaybackActor, optionIndex: number): number | null {
    this.assertListener(actor);
    return this.playerGateway.voteAutoQueue(actor.guildId, actor.userId, optionIndex);
  }

  public async rerollAutoQueueVote(actor: PlaybackActor, mode: AutoQueueVoteRerollMode): Promise<void> {
    this.assertListener(actor);
    await this.playerGateway.rerollAutoQueueVote(actor.guildId, actor.userId, mode);
  }

  public async toggleTwentyFourSeven(actor: PlaybackActor): Promise<boolean> {
    this.assertControllablePlayer(actor);
    return this.playerGateway.toggleTwentyFourSeven(actor.guildId);
  }

  public async toggleLyrics(actor: PlaybackActor): Promise<boolean> {
    this.assertControllablePlayer(actor);
    return this.playerGateway.toggleLyrics(actor.guildId);
  }

  private assertListener(actor: PlaybackActor): void {
    if (!this.playerGateway.hasPlayer(actor.guildId)) {
      throw new MusicPlayerNotFoundError();
    }
    this.assertSameVoiceChannel(actor.guildId, this.requireVoiceChannel(actor));
  }

  private assertControllablePlayer(actor: PlaybackActor): void {
    if (!this.playerGateway.hasPlayer(actor.guildId)) {
      throw new MusicPlayerNotFoundError();
    }

    if (actor.bypassVoiceChannelCheck) return;
    const memberVoiceChannelId = this.requireVoiceChannel(actor);
    this.assertSameVoiceChannel(actor.guildId, memberVoiceChannelId);
  }

  // Open queue requests only relaxes the check when the bot already has a
  // player running somewhere in this guild — it lets a track be added to
  // that channel without moving the bot or requiring the requester's own
  // voice state. With no active player there's nowhere to add to, so this
  // falls back to the normal requireVoiceChannel/assertSameVoiceChannel path
  // (the requester's own channel, or an explicit channel override).
  private resolveEnqueueVoiceChannel(actor: PlaybackActor): string {
    if (actor.allowQueueWithoutVoiceChannel) {
      const existingVoiceChannelId = this.playerGateway.getVoiceChannelId(actor.guildId);
      if (existingVoiceChannelId) return existingVoiceChannelId;
    }

    const voiceChannelId = this.requireVoiceChannel(actor);
    this.assertSameVoiceChannel(actor.guildId, voiceChannelId);
    return voiceChannelId;
  }

  private requireVoiceChannel(actor: PlaybackActor): string {
    const voiceChannelId = actor.voiceChannelId;
    if (!voiceChannelId) {
      throw new MusicVoiceChannelRequiredError();
    }

    return voiceChannelId;
  }

  private assertSameVoiceChannel(guildId: string, memberVoiceChannelId: string): void {
    const playerVoiceChannelId = this.playerGateway.getVoiceChannelId(guildId);
    if (playerVoiceChannelId && playerVoiceChannelId !== memberVoiceChannelId) {
      throw new MusicVoiceChannelMismatchError();
    }
  }
}
