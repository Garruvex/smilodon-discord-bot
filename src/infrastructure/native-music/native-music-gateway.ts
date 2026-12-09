import { ChannelType, PermissionFlagsBits, type Client } from "discord.js";
import type { Logger } from "pino";

import { AutoQueueService } from "../../application/music/features/auto-queue.js";
import type { LyricsResolver } from "../../application/music/features/lyrics-resolver.js";
import { PlaybackLyricsService } from "../../application/music/features/playback-lyrics.js";
import { VoiceLifecycleService } from "../../application/music/features/voice-lifecycle.js";
import type { MediaService } from "../../application/music/media-service.js";
import {
  MusicChannelAccessError,
  MusicPlayerNotFoundError,
  MusicSearchEmptyError,
  MusicSourceRefusedError,
} from "../../application/music/music-errors.js";
import type { MusicEventBus, MusicStateChangedEvent } from "../../application/music/music-event-bus.js";
import type {
  AutoQueueVoteRerollMode,
  EnqueueRequest,
  MusicFilterPreset,
  MusicPlayerGateway,
  MusicPlayerSnapshot,
  MusicRepeatMode,
} from "../../application/music/music-player-gateway.js";
import { GuildPlayer, type GuildPlayerEvent, type QueueItem } from "../../application/music/player/guild-player.js";
import type { PlaybackSession } from "../../application/music/player/playback-session.js";
import { MUSIC_LIMITS } from "../../config/guild-configuration-limits.js";
import type { GuildConfigurationProvider } from "../../config/guild-configuration-provider.js";
import type { EnqueueResult, MusicTrack, PlayHistoryEntry } from "../../domain/music/music-track.js";
import { VoicePlaybackSession } from "./voice-playback-session.js";

const playHistoryLimit = 20;

// Joins a voice channel and returns its session. Injected so tests can run
// without Discord.
export type PlaybackSessionFactory = (request: { guildId: string; voiceChannelId: string }) => Promise<PlaybackSession>;

interface GuildState {
  readonly player: GuildPlayer;
}

export interface NativeMusicGatewayOptions {
  readonly lyricsResolver: LyricsResolver;
  readonly createSession?: PlaybackSessionFactory;
}

export function toMusicTrack(item: QueueItem): MusicTrack {
  return {
    identifier: item.track.ref,
    title: item.track.title,
    author: item.track.author,
    uri: item.track.pageUrl,
    artworkUrl: item.track.artworkUrl,
    durationMs: item.track.durationMs,
    isStream: item.track.isLive,
    requestedByUserId: item.requestedByUserId,
  };
}

// MusicPlayerGateway for MUSIC_BACKEND=native (plan §3.4): a thin adapter
// that finds or creates each server's GuildPlayer, forwards the commands and
// panel to it, and builds snapshots from its state.
export class NativeMusicGateway implements MusicPlayerGateway {
  private readonly guilds = new Map<string, GuildState>();
  private readonly playHistoryByGuild = new Map<string, PlayHistoryEntry[]>();
  private readonly createSession: PlaybackSessionFactory;
  private readonly lyrics: PlaybackLyricsService;
  private readonly autoQueue: AutoQueueService;
  private readonly lifecycle: VoiceLifecycleService;

  public constructor(
    private readonly client: Client,
    private readonly media: MediaService,
    private readonly logger: Logger,
    private readonly eventBus: MusicEventBus,
    private readonly guildConfigurationProvider: GuildConfigurationProvider,
    options: NativeMusicGatewayOptions,
  ) {
    this.lyrics = new PlaybackLyricsService(options.lyricsResolver, logger, (guildId) => this.publish({ guildId, reason: "lyrics_loaded" }));
    this.autoQueue = new AutoQueueService(media, options.lyricsResolver, {
      voteEnabled: (guildId): boolean => guildConfigurationProvider.find(guildId)?.music.autoQueueVoteEnabled ?? true,
      voteOptionCount: (guildId): number => guildConfigurationProvider.find(guildId)?.music.autoQueueVoteOptionCount
        ?? MUSIC_LIMITS.autoQueueVoteOptionCount.default,
    }, logger, (guildId) => this.publish({ guildId, reason: "queue_changed" }));
    this.lifecycle = new VoiceLifecycleService(guildConfigurationProvider);
    this.createSession = options.createSession ?? (async ({ guildId, voiceChannelId }): Promise<PlaybackSession> => {
      const guild = this.client.guilds.cache.get(guildId);
      if (!guild) throw new MusicChannelAccessError();
      return VoicePlaybackSession.connect({ guildId, channelId: voiceChannelId, adapterCreator: guild.voiceAdapterCreator }, this.logger);
    });
  }

  public initialize(clientUser: { id: string; username: string }): Promise<void> {
    this.logger.info({ userId: clientUser.id, backend: "native" }, "Native music backend ready");
    return Promise.resolve();
  }

  // discord.js forwards voice packets to @discordjs/voice through
  // guild.voiceAdapterCreator, so nothing has to be relayed by hand.
  public acceptDiscordGatewayPayload(): void {}

  public async enqueue(request: EnqueueRequest): Promise<EnqueueResult> {
    const check = async (): Promise<void> => {
      request.signal?.throwIfAborted();
      await request.beforeCommit?.();
      request.signal?.throwIfAborted();
    };
    await check();
    const existing = this.guilds.get(request.guildId);
    if (!existing) this.assertBotCanJoinVoiceChannel(request.guildId, request.voiceChannelId);

    let tracks;
    try {
      tracks = (await this.media.resolve(request.query, request.signal)).tracks;
    } catch (error) {
      request.signal?.throwIfAborted();
      if (error instanceof MusicSourceRefusedError) {
        this.logger.info({ guildId: request.guildId, code: error.code }, "Media service refused a query");
      }
      throw error;
    }
    if (tracks.length === 0) throw new MusicSearchEmptyError();
    await check();

    const state = existing ?? (await this.createGuild(request));
    const items: QueueItem[] = tracks.map((track) => ({ track, requestedByUserId: request.requestedByUserId }));
    const startedPlayback = state.player.current === null;
    const position = await state.player.add(items);
    return {
      firstTrack: toMusicTrack(items[0]!),
      addedTrackCount: items.length,
      startedPlayback,
      queuePosition: startedPlayback ? null : position,
    };
  }

  public pause(guildId: string): Promise<void> {
    this.requirePlayer(guildId).pause();
    return Promise.resolve();
  }

  public resume(guildId: string): Promise<void> {
    this.requirePlayer(guildId).resume();
    return Promise.resolve();
  }

  public stop(guildId: string): Promise<void> {
    this.requirePlayer(guildId).destroy("Stopped by a user");
    this.publish({ guildId, reason: "stopped" });
    return Promise.resolve();
  }

  public async skip(guildId: string): Promise<void> {
    await this.requirePlayer(guildId).skip();
  }

  public async skipTo(guildId: string, position: number): Promise<MusicTrack> {
    const item = await this.requirePlayer(guildId).skipTo(position);
    if (!item) throw new MusicSearchEmptyError();
    return toMusicTrack(item);
  }

  public async previous(guildId: string): Promise<void> {
    if (!(await this.requirePlayer(guildId).back())) throw new MusicPlayerNotFoundError();
  }

  public async changeVolume(guildId: string, delta: number, maximum: number): Promise<void> {
    const player = this.requirePlayer(guildId);
    await player.setVolume(Math.max(0, Math.min(maximum, player.volume + delta)));
  }

  public async setVolume(guildId: string, volume: number, maximum: number): Promise<void> {
    await this.requirePlayer(guildId).setVolume(Math.max(0, Math.min(maximum, volume)));
  }

  public shuffle(guildId: string): Promise<void> {
    this.requirePlayer(guildId).shuffle();
    return Promise.resolve();
  }

  public getQueue(guildId: string): readonly MusicTrack[] {
    return this.guilds.get(guildId)?.player.upcoming.map(toMusicTrack) ?? [];
  }

  public getPlayHistory(guildId: string): readonly PlayHistoryEntry[] {
    return this.playHistoryByGuild.get(guildId) ?? [];
  }

  public removeQueueTrack(guildId: string, position: number): Promise<MusicTrack> {
    const removed = this.requirePlayer(guildId).remove(position);
    if (!removed) return Promise.reject(new MusicSearchEmptyError());
    return Promise.resolve(toMusicTrack(removed));
  }

  public moveQueueTrack(guildId: string, from: number, to: number): Promise<MusicTrack> {
    const moved = this.requirePlayer(guildId).move(from, to);
    if (!moved) return Promise.reject(new MusicSearchEmptyError());
    return Promise.resolve(toMusicTrack(moved));
  }

  public clearQueue(guildId: string): Promise<number> {
    return Promise.resolve(this.requirePlayer(guildId).clear());
  }

  public async seek(guildId: string, positionMs: number): Promise<MusicTrack> {
    const item = await this.requirePlayer(guildId).seek(positionMs);
    if (!item) throw new MusicPlayerNotFoundError();
    this.publish({ guildId, reason: "queue_changed" });
    return toMusicTrack(item);
  }

  public replay(guildId: string): Promise<MusicTrack> {
    return this.seek(guildId, 0);
  }

  public setRepeatMode(guildId: string, mode: MusicRepeatMode): Promise<void> {
    this.requirePlayer(guildId).setRepeat(mode);
    return Promise.resolve();
  }

  public async setFilterPreset(guildId: string, preset: MusicFilterPreset): Promise<void> {
    await this.requirePlayer(guildId).setFilter(preset);
    this.publish({ guildId, reason: "queue_changed" });
  }

  public toggleAutoQueue(guildId: string): Promise<boolean> {
    const enabled = this.autoQueue.toggle(this.requirePlayer(guildId));
    this.publish({ guildId, reason: "queue_changed" });
    return Promise.resolve(enabled);
  }

  public voteAutoQueue(guildId: string, userId: string, optionIndex: number): number | null {
    const result = this.autoQueue.vote(this.requirePlayer(guildId), userId, optionIndex);
    this.publish({ guildId, reason: "queue_changed" });
    return result;
  }

  public async rerollAutoQueueVote(guildId: string, userId: string, mode: AutoQueueVoteRerollMode): Promise<void> {
    await this.autoQueue.reroll(this.requirePlayer(guildId), userId, mode);
    this.publish({ guildId, reason: "queue_changed" });
  }

  public toggleTwentyFourSeven(guildId: string): Promise<boolean> {
    const enabled = this.lifecycle.toggleTwentyFourSeven(this.requirePlayer(guildId));
    this.publish({ guildId, reason: "queue_changed" });
    return Promise.resolve(enabled);
  }

  public toggleLyrics(guildId: string): Promise<boolean> {
    this.requirePlayer(guildId);
    const enabled = this.lyrics.toggle(guildId);
    this.publish({ guildId, reason: "queue_changed" });
    return Promise.resolve(enabled);
  }

  public handleBotVoiceDisconnect(guildId: string): Promise<void> {
    this.guilds.get(guildId)?.player.destroy("Bot was disconnected or moved from its voice channel");
    return Promise.resolve();
  }

  public async reconcileVoiceState(guildId: string): Promise<boolean> {
    const state = this.guilds.get(guildId);
    if (!state) return false;
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) return false;
    if ((guild.members.me?.voice.channelId ?? null) === state.player.voiceChannelId) return false;
    await this.handleBotVoiceDisconnect(guildId);
    return true;
  }

  public handleVoiceChannelOccupancy(guildId: string, humanMemberCount: number): void {
    const state = this.guilds.get(guildId);
    if (state) this.lifecycle.channelOccupancy(state.player, humanMemberCount);
  }

  // Called when the bot leaves a server, so per-server state doesn't grow
  // across many join/leave cycles.
  public handleGuildRemoved(guildId: string): Promise<void> {
    this.guilds.get(guildId)?.player.destroy("Bot was removed from the guild");
    this.playHistoryByGuild.delete(guildId);
    return Promise.resolve();
  }

  public hasPlayer(guildId: string): boolean {
    return this.guilds.has(guildId);
  }

  public isPaused(guildId: string): boolean {
    return this.guilds.get(guildId)?.player.paused ?? false;
  }

  public getVoiceChannelId(guildId: string): string | null {
    return this.guilds.get(guildId)?.player.voiceChannelId ?? null;
  }

  public getSnapshot(guildId: string): MusicPlayerSnapshot | null {
    const state = this.guilds.get(guildId);
    if (!state) return null;
    const { player } = state;
    const current = player.current;
    const positionMs = player.positionMs;
    return {
      guildId,
      textChannelId: player.textChannelId,
      voiceChannelId: player.voiceChannelId,
      paused: player.paused,
      playing: current !== null && !player.paused,
      volume: player.volume,
      queueLength: player.upcoming.length,
      previousTrackCount: player.previousCount,
      repeatMode: player.repeatMode,
      autoQueue: this.autoQueue.isEnabled(guildId),
      autoQueueIssue: this.autoQueue.hasIssue(guildId),
      autoQueueVote: this.autoQueue.snapshot(player),
      twentyFourSeven: this.lifecycle.isTwentyFourSeven(guildId),
      ...this.lyrics.snapshot(guildId, positionMs, player.paused),
      currentTrack: current
        ? { ...toMusicTrack(current), positionMs }
        : null,
    };
  }

  private async createGuild(request: EnqueueRequest): Promise<GuildState> {
    const session = await this.createSession({ guildId: request.guildId, voiceChannelId: request.voiceChannelId });
    const profile = this.guildConfigurationProvider.find(request.guildId);
    const guildId = request.guildId;
    const player: GuildPlayer = new GuildPlayer({
      guildId,
      voiceChannelId: request.voiceChannelId,
      textChannelId: request.textChannelId,
      session,
      media: this.media,
      logger: this.logger.child({ guildId }),
      volume: profile?.music.defaultVolume ?? 100,
      onEvent: (event) => this.handlePlayerEvent(guildId, player, event),
      whenQueueRunsOut: (last) => this.autoQueue.next(player, last),
    });
    const state: GuildState = { player };
    this.guilds.set(guildId, state);
    await this.prepareStageChannel(guildId);
    return state;
  }

  // In a Stage channel the bot must ask to speak (or be unsuppressed)
  // before anyone hears it.
  private async prepareStageChannel(guildId: string): Promise<void> {
    const voiceState = this.client.guilds.cache.get(guildId)?.members.me?.voice;
    if (voiceState?.channel?.type !== ChannelType.GuildStageVoice) return;
    await voiceState.setRequestToSpeak(true).catch((error: unknown) => {
      this.logger.warn({ error, guildId }, "Unable to request speaker status in Stage channel");
    });
    await voiceState.setSuppressed(false).catch((error: unknown) => {
      this.logger.warn({ error, guildId }, "Unable to unsuppress bot in Stage channel");
    });
  }

  private handlePlayerEvent(guildId: string, player: GuildPlayer, event: GuildPlayerEvent): void {
    switch (event.type) {
      case "trackStarted":
        this.recordPlayHistory(guildId, toMusicTrack(event.item));
        this.lifecycle.trackStarted(guildId);
        this.lyrics.trackStarted(guildId, { title: event.item.track.title, author: event.item.track.author, durationMs: event.item.track.durationMs });
        this.publish({ guildId, reason: "track_started" });
        return;
      case "queueEnded":
        this.lifecycle.queueEnded(player);
        this.publish({ guildId, reason: "queue_changed" });
        return;
      case "queueChanged":
      case "mediaUnavailable":
        this.publish({ guildId, reason: "queue_changed" });
        return;
      case "paused":
        this.publish({ guildId, reason: "paused" });
        return;
      case "resumed":
        this.publish({ guildId, reason: "resumed" });
        return;
      case "volumeChanged":
        this.publish({ guildId, reason: "volume_changed" });
        return;
      case "trackFailed":
        this.logger.warn({ guildId, ref: event.item.track.ref }, "A queued track couldn't be played and was skipped");
        return;
      case "destroyed":
        if (this.guilds.get(guildId)?.player !== player) return;
        this.guilds.delete(guildId);
        this.lifecycle.clear(guildId);
        this.lyrics.clear(guildId);
        this.autoQueue.clear(guildId);
        this.logger.info({ guildId, reason: event.reason }, "Native music player destroyed");
        this.publish({ guildId, reason: "player_destroyed" });
        return;
      case "queueRunningOut":
        return;
    }
  }

  private requireGuild(guildId: string): GuildState {
    const state = this.guilds.get(guildId);
    if (!state) throw new MusicPlayerNotFoundError();
    return state;
  }

  private requirePlayer(guildId: string): GuildPlayer {
    return this.requireGuild(guildId).player;
  }

  private recordPlayHistory(guildId: string, track: MusicTrack): void {
    const entry: PlayHistoryEntry = { ...track, playedAt: Date.now() };
    this.playHistoryByGuild.set(guildId, [entry, ...(this.playHistoryByGuild.get(guildId) ?? [])].slice(0, playHistoryLimit));
  }

  private publish(event: MusicStateChangedEvent): void {
    // Keep the autoqueue vote in step with every state change, so no
    // individual control has to remember to.
    const state = this.guilds.get(event.guildId);
    if (state && event.reason !== "player_destroyed") this.autoQueue.sync(state.player);
    void this.eventBus.publish(event).catch((error: unknown) => {
      this.logger.error({ error, event }, "Music state listener failed");
    });
  }

  private assertBotCanJoinVoiceChannel(guildId: string, voiceChannelId: string): void {
    const guild = this.client.guilds.cache.get(guildId);
    const me = guild?.members.me;
    const channel = guild?.channels.cache.get(voiceChannelId);
    if (!me || !channel?.isVoiceBased()) throw new MusicChannelAccessError();
    const required = channel.type === ChannelType.GuildStageVoice
      ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]
      : [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak];
    if (!channel.permissionsFor(me)?.has(required)) throw new MusicChannelAccessError();
  }
}
