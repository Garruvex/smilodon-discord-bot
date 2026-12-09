import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type AudioPlayer,
  type AudioResource,
  type VoiceConnection,
} from "@discordjs/voice";
import { ChannelType, PermissionFlagsBits, type Client } from "discord.js";
import type { Logger } from "pino";

import {
  MusicBackendUnsupportedError,
  MusicChannelAccessError,
  MusicPlayerNotFoundError,
  MusicSearchEmptyError,
} from "../../application/music/music-errors.js";
import type { MusicEventBus, MusicStateChangedEvent } from "../../application/music/music-event-bus.js";
import type {
  EnqueueRequest,
  MusicFilterPreset,
  MusicPlayerGateway,
  MusicPlayerSnapshot,
  MusicRepeatMode,
} from "../../application/music/music-player-gateway.js";
import type { MusicBackendConfiguration } from "../../config/configuration.js";
import type { GuildConfigurationProvider } from "../../config/guild-configuration-provider.js";
import type { EnqueueResult, MusicTrack, PlayHistoryEntry } from "../../domain/music/music-track.js";
import { spawnFfmpegOpus, type FfmpegProcess } from "./ffmpeg-opus-stream.js";
import { YtDlpResolver, type ResolvedAudioSource } from "./yt-dlp-resolver.js";

// Proof-of-concept in-process music backend (MUSIC_BACKEND=native):
// @discordjs/voice sends audio, yt-dlp resolves sources, ffmpeg transcodes
// to Opus. Covers join/play/queue/skip/pause/seek/volume/repeat; autoqueue,
// filters, lyrics and Spotify matching are still Lavalink-only and answer
// with MusicBackendUnsupportedError. Plan and status:
// docs/music-backend-replacement-plan.md.

const playHistoryLimit = 20;
const previousTrackLimit = 25;
// yt-dlp's media URLs expire (YouTube: ~6 h). Anything queued longer than
// this is resolved again right before it plays.
const sourceFreshnessMs = 3 * 60 * 60 * 1000;

interface NativeQueueItem {
  readonly query: string;
  track: MusicTrack;
  source: ResolvedAudioSource;
  resolvedAt: number;
}

interface NativeGuildPlayer {
  readonly guildId: string;
  readonly voiceChannelId: string;
  readonly textChannelId: string;
  readonly connection: VoiceConnection;
  readonly audioPlayer: AudioPlayer;
  current: NativeQueueItem | null;
  readonly queue: NativeQueueItem[];
  readonly previous: NativeQueueItem[];
  // Lavalink scale: 100 = unchanged.
  volume: number;
  repeatMode: MusicRepeatMode;
  // Where the running ffmpeg process started, since resource.playbackDuration
  // only counts what this process has played.
  startOffsetMs: number;
  resource: AudioResource | null;
  ffmpeg: FfmpegProcess | null;
  twentyFourSeven: boolean;
  refreshingNext: Promise<void> | null;
}

export class NativePlayerGateway implements MusicPlayerGateway {
  private readonly players = new Map<string, NativeGuildPlayer>();
  private readonly playHistoryByGuild = new Map<string, PlayHistoryEntry[]>();
  private readonly resolver: YtDlpResolver;

  public constructor(
    private readonly client: Client,
    private readonly configuration: MusicBackendConfiguration,
    private readonly logger: Logger,
    private readonly eventBus: MusicEventBus,
    private readonly guildConfigurationProvider: GuildConfigurationProvider,
  ) {
    this.resolver = new YtDlpResolver({ ytDlpPath: configuration.ytDlpPath });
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

    const existing = this.players.get(request.guildId);
    if (!existing) this.assertBotCanJoinVoiceChannel(request.guildId, request.voiceChannelId);

    let source: ResolvedAudioSource;
    try {
      source = await this.resolver.resolve(request.query, request.signal);
    } catch (error) {
      request.signal?.throwIfAborted();
      // UnsupportedSourceError (e.g. a Spotify link) and yt-dlp failures
      // both read as "nothing playable" to the user; the log keeps which.
      this.logger.warn({ error, guildId: request.guildId }, "Native backend could not resolve a query");
      throw new MusicSearchEmptyError();
    }
    await check();

    const player = existing ?? (await this.createPlayer(request));
    const item: NativeQueueItem = {
      query: request.query,
      track: this.toMusicTrack(source, request.requestedByUserId),
      source,
      resolvedAt: Date.now(),
    };

    const startedPlayback = player.current === null;
    if (startedPlayback) {
      await this.startItem(player, item, 0);
    } else {
      player.queue.push(item);
      this.prefetchNext(player);
    }

    this.publishStateChange({ guildId: request.guildId, reason: "queue_changed" });
    return {
      firstTrack: item.track,
      addedTrackCount: 1,
      startedPlayback,
      queuePosition: startedPlayback ? null : player.queue.length,
    };
  }

  public pause(guildId: string): Promise<void> {
    this.requirePlayer(guildId).audioPlayer.pause(true);
    this.publishStateChange({ guildId, reason: "paused" });
    return Promise.resolve();
  }

  public resume(guildId: string): Promise<void> {
    this.requirePlayer(guildId).audioPlayer.unpause();
    this.publishStateChange({ guildId, reason: "resumed" });
    return Promise.resolve();
  }

  public stop(guildId: string): Promise<void> {
    this.destroyPlayer(this.requirePlayer(guildId), "Stopped by a user");
    this.publishStateChange({ guildId, reason: "stopped" });
    return Promise.resolve();
  }

  public async skip(guildId: string): Promise<void> {
    await this.advance(this.requirePlayer(guildId), { manual: true });
    this.publishStateChange({ guildId, reason: "queue_changed" });
  }

  public async skipTo(guildId: string, position: number): Promise<MusicTrack> {
    const player = this.requirePlayer(guildId);
    const target = player.queue[position - 1];
    if (!target) throw new MusicSearchEmptyError();
    player.queue.splice(0, position - 1);
    await this.advance(player, { manual: true });
    this.publishStateChange({ guildId, reason: "queue_changed" });
    return target.track;
  }

  public async previous(guildId: string): Promise<void> {
    const player = this.requirePlayer(guildId);
    const previousItem = player.previous.shift();
    if (!previousItem) throw new MusicPlayerNotFoundError();
    if (player.current) player.queue.unshift(player.current);
    await this.startItem(player, previousItem, 0);
    this.publishStateChange({ guildId, reason: "queue_changed" });
  }

  public async changeVolume(guildId: string, delta: number, maximum: number): Promise<void> {
    const player = this.requirePlayer(guildId);
    await this.setVolume(guildId, player.volume + delta, maximum);
  }

  public async setVolume(guildId: string, volume: number, maximum: number): Promise<void> {
    const player = this.requirePlayer(guildId);
    player.volume = Math.max(0, Math.min(maximum, volume));
    // ffmpeg applies volume, so it takes a restart at the current position.
    if (player.current) await this.startItem(player, player.current, this.positionMs(player), { recordHistory: false });
    this.publishStateChange({ guildId, reason: "volume_changed" });
  }

  public shuffle(guildId: string): Promise<void> {
    const queue = this.requirePlayer(guildId).queue;
    for (let index = queue.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(Math.random() * (index + 1));
      [queue[index], queue[swap]] = [queue[swap]!, queue[index]!];
    }
    this.publishStateChange({ guildId, reason: "queue_changed" });
    return Promise.resolve();
  }

  public getQueue(guildId: string): readonly MusicTrack[] {
    return this.players.get(guildId)?.queue.map((item) => item.track) ?? [];
  }

  public getPlayHistory(guildId: string): readonly PlayHistoryEntry[] {
    return this.playHistoryByGuild.get(guildId) ?? [];
  }

  public removeQueueTrack(guildId: string, position: number): Promise<MusicTrack> {
    const player = this.requirePlayer(guildId);
    const [removed] = player.queue.splice(position - 1, 1);
    if (!removed) throw new MusicSearchEmptyError();
    this.publishStateChange({ guildId, reason: "queue_changed" });
    return Promise.resolve(removed.track);
  }

  public moveQueueTrack(guildId: string, from: number, to: number): Promise<MusicTrack> {
    const player = this.requirePlayer(guildId);
    const [moved] = player.queue.splice(from - 1, 1);
    if (!moved) throw new MusicSearchEmptyError();
    player.queue.splice(Math.max(0, Math.min(player.queue.length, to - 1)), 0, moved);
    this.publishStateChange({ guildId, reason: "queue_changed" });
    return Promise.resolve(moved.track);
  }

  public clearQueue(guildId: string): Promise<number> {
    const player = this.requirePlayer(guildId);
    const count = player.queue.splice(0).length;
    this.publishStateChange({ guildId, reason: "queue_changed" });
    return Promise.resolve(count);
  }

  public async seek(guildId: string, positionMs: number): Promise<MusicTrack> {
    const player = this.requirePlayer(guildId);
    const current = player.current;
    if (!current) throw new MusicPlayerNotFoundError();
    if (current.source.isStream) return current.track;
    const target = Math.max(0, Math.min(positionMs, current.track.durationMs));
    await this.startItem(player, current, target, { recordHistory: false });
    this.publishStateChange({ guildId, reason: "track_started" });
    return current.track;
  }

  public replay(guildId: string): Promise<MusicTrack> {
    return this.seek(guildId, 0);
  }

  public setRepeatMode(guildId: string, mode: MusicRepeatMode): Promise<void> {
    this.requirePlayer(guildId).repeatMode = mode;
    this.publishStateChange({ guildId, reason: "queue_changed" });
    return Promise.resolve();
  }

  public setFilterPreset(_guildId: string, preset: MusicFilterPreset): Promise<void> {
    if (preset === "off") return Promise.resolve();
    return Promise.reject(new MusicBackendUnsupportedError("Audio filters"));
  }

  public toggleAutoQueue(): Promise<boolean> {
    return Promise.reject(new MusicBackendUnsupportedError("Autoqueue"));
  }

  public voteAutoQueue(): number | null {
    throw new MusicBackendUnsupportedError("Autoqueue voting");
  }

  public rerollAutoQueueVote(): Promise<void> {
    return Promise.reject(new MusicBackendUnsupportedError("Autoqueue voting"));
  }

  public toggleTwentyFourSeven(guildId: string): Promise<boolean> {
    const player = this.requirePlayer(guildId);
    player.twentyFourSeven = !player.twentyFourSeven;
    this.publishStateChange({ guildId, reason: "queue_changed" });
    return Promise.resolve(player.twentyFourSeven);
  }

  public toggleLyrics(): Promise<boolean> {
    return Promise.reject(new MusicBackendUnsupportedError("Synced lyrics"));
  }

  public handleBotVoiceDisconnect(guildId: string): Promise<void> {
    const player = this.players.get(guildId);
    if (player) this.destroyPlayer(player, "Bot was disconnected or moved from its voice channel");
    return Promise.resolve();
  }

  public async reconcileVoiceState(guildId: string): Promise<boolean> {
    const player = this.players.get(guildId);
    if (!player) return false;
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) return false;
    if ((guild.members.me?.voice.channelId ?? null) === player.voiceChannelId) return false;
    await this.handleBotVoiceDisconnect(guildId);
    return true;
  }

  // The Lavalink gateway's auto-pause/leave-when-empty timers aren't ported
  // yet; see the plan's parity table.
  public handleVoiceChannelOccupancy(): void {}

  public handleGuildRemoved(guildId: string): Promise<void> {
    return this.handleBotVoiceDisconnect(guildId);
  }

  public hasPlayer(guildId: string): boolean {
    return this.players.has(guildId);
  }

  public isPaused(guildId: string): boolean {
    return this.players.get(guildId)?.audioPlayer.state.status === AudioPlayerStatus.Paused;
  }

  public getVoiceChannelId(guildId: string): string | null {
    return this.players.get(guildId)?.voiceChannelId ?? null;
  }

  public getSnapshot(guildId: string): MusicPlayerSnapshot | null {
    const player = this.players.get(guildId);
    if (!player) return null;
    const status = player.audioPlayer.state.status;
    const paused = status === AudioPlayerStatus.Paused || status === AudioPlayerStatus.AutoPaused;
    const current = player.current;
    return {
      guildId,
      textChannelId: player.textChannelId,
      voiceChannelId: player.voiceChannelId,
      paused,
      playing: current !== null && !paused,
      volume: player.volume,
      queueLength: player.queue.length,
      previousTrackCount: player.previous.length,
      repeatMode: player.repeatMode,
      autoQueue: false,
      autoQueueIssue: false,
      autoQueueVote: null,
      twentyFourSeven: player.twentyFourSeven,
      lyricsEnabled: false,
      currentLyricLine: null,
      upcomingLyricLines: [],
      lyricsUnavailable: false,
      currentTrack: current
        ? {
          title: current.track.title,
          author: current.track.author,
          uri: current.track.uri,
          artworkUrl: current.track.artworkUrl,
          durationMs: current.track.durationMs,
          positionMs: this.positionMs(player),
          isStream: current.track.isStream,
          requestedByUserId: current.track.requestedByUserId,
        }
        : null,
    };
  }

  private async createPlayer(request: EnqueueRequest): Promise<NativeGuildPlayer> {
    const guild = this.client.guilds.cache.get(request.guildId);
    if (!guild) throw new MusicChannelAccessError();

    const connection = joinVoiceChannel({
      guildId: request.guildId,
      channelId: request.voiceChannelId,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch (error) {
      connection.destroy();
      throw error;
    }

    const audioPlayer = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    connection.subscribe(audioPlayer);

    const profile = this.guildConfigurationProvider.find(request.guildId);
    const player: NativeGuildPlayer = {
      guildId: request.guildId,
      voiceChannelId: request.voiceChannelId,
      textChannelId: request.textChannelId,
      connection,
      audioPlayer,
      current: null,
      queue: [],
      previous: [],
      volume: profile?.music.defaultVolume ?? 100,
      repeatMode: "off",
      startOffsetMs: 0,
      resource: null,
      ffmpeg: null,
      twentyFourSeven: false,
      refreshingNext: null,
    };
    this.players.set(request.guildId, player);

    audioPlayer.on(AudioPlayerStatus.Idle, (oldState) => {
      // A seek/volume restart swaps the resource; only the resource that is
      // still current finishing means the track ended.
      if (!("resource" in oldState) || oldState.resource !== player.resource) return;
      void this.advance(player, { manual: false })
        .then(() => this.publishStateChange({ guildId: player.guildId, reason: player.current ? "track_started" : "queue_changed" }))
        .catch((error: unknown) => this.logger.error({ error, guildId: player.guildId }, "Native backend could not start the next track"));
    });
    audioPlayer.on("error", (error) => {
      this.logger.warn({ error: error.message, guildId: player.guildId, track: player.current?.track.uri }, "Native audio player error");
    });
    connection.on(VoiceConnectionStatus.Disconnected, () => {
      // Moved or kicked: same cleanup as the Lavalink gateway's
      // onDisconnect.destroyPlayer.
      void entersState(connection, VoiceConnectionStatus.Connecting, 5_000).catch(() => {
        if (this.players.get(player.guildId) === player) this.destroyPlayer(player, "Voice connection lost");
      });
    });

    return player;
  }

  // Moves on after a track ends (manual=false) or a skip (manual=true).
  private async advance(player: NativeGuildPlayer, options: { manual: boolean }): Promise<void> {
    const finished = player.current;
    if (finished && !options.manual && player.repeatMode === "track") {
      await this.startItem(player, finished, 0);
      return;
    }
    if (finished) {
      player.previous.unshift(finished);
      player.previous.splice(previousTrackLimit);
      if (player.repeatMode === "queue") player.queue.push(finished);
    }

    const next = player.queue.shift();
    if (!next) {
      this.killStream(player);
      player.current = null;
      player.resource = null;
      player.audioPlayer.stop(true);
      return;
    }
    await this.startItem(player, next, 0);
  }

  private async startItem(
    player: NativeGuildPlayer,
    item: NativeQueueItem,
    startMs: number,
    options: { recordHistory: boolean } = { recordHistory: true },
  ): Promise<void> {
    if (Date.now() - item.resolvedAt > sourceFreshnessMs) {
      item.source = await this.resolver.resolve(item.query);
      item.resolvedAt = Date.now();
    }

    this.killStream(player);
    const ffmpeg = spawnFfmpegOpus(this.configuration.ffmpegPath, item.source, {
      startMs,
      volume: player.volume / 100,
    });
    ffmpeg.on("error", (error) => {
      this.logger.error({ error: error.message, guildId: player.guildId }, "ffmpeg could not be started");
    });
    ffmpeg.stderr.on("data", (chunk: Buffer) => {
      this.logger.debug({ guildId: player.guildId, ffmpeg: chunk.toString().trim() }, "ffmpeg output");
    });

    const resource = createAudioResource(ffmpeg.stdout, { inputType: StreamType.OggOpus });
    player.ffmpeg = ffmpeg;
    player.resource = resource;
    player.current = item;
    player.startOffsetMs = startMs;
    player.audioPlayer.play(resource);

    if (options.recordHistory) this.recordPlayHistory(player.guildId, item.track);
    this.prefetchNext(player);
  }

  // Keeps the next queued item's media URL fresh so it can start without a
  // yt-dlp round trip. The full plan also buffers its audio to a short-lived
  // temp file; this PoC only refreshes resolution.
  private prefetchNext(player: NativeGuildPlayer): void {
    const next = player.queue[0];
    if (!next || player.refreshingNext || Date.now() - next.resolvedAt < sourceFreshnessMs / 2) return;
    player.refreshingNext = this.resolver.resolve(next.query)
      .then((source) => {
        next.source = source;
        next.resolvedAt = Date.now();
      })
      .catch((error: unknown) => this.logger.warn({ error, guildId: player.guildId }, "Prefetch of the next track failed"))
      .finally(() => {
        player.refreshingNext = null;
      });
  }

  private positionMs(player: NativeGuildPlayer): number {
    return player.startOffsetMs + (player.resource?.playbackDuration ?? 0);
  }

  private killStream(player: NativeGuildPlayer): void {
    if (player.ffmpeg && player.ffmpeg.exitCode === null) player.ffmpeg.kill("SIGKILL");
    player.ffmpeg = null;
  }

  private destroyPlayer(player: NativeGuildPlayer, reason: string): void {
    if (this.players.get(player.guildId) !== player) return;
    this.players.delete(player.guildId);
    this.killStream(player);
    player.resource = null;
    player.audioPlayer.stop(true);
    if (player.connection.state.status !== VoiceConnectionStatus.Destroyed) player.connection.destroy();
    this.logger.info({ guildId: player.guildId, reason }, "Native music player destroyed");
    this.publishStateChange({ guildId: player.guildId, reason: "player_destroyed" });
  }

  private requirePlayer(guildId: string): NativeGuildPlayer {
    const player = this.players.get(guildId);
    if (!player) throw new MusicPlayerNotFoundError();
    return player;
  }

  private recordPlayHistory(guildId: string, track: MusicTrack): void {
    const entry: PlayHistoryEntry = { ...track, playedAt: Date.now() };
    this.playHistoryByGuild.set(guildId, [entry, ...(this.playHistoryByGuild.get(guildId) ?? [])].slice(0, playHistoryLimit));
  }

  private toMusicTrack(source: ResolvedAudioSource, requestedByUserId: string): MusicTrack {
    return {
      identifier: source.identifier,
      title: source.title,
      author: source.author,
      uri: source.pageUrl,
      artworkUrl: source.artworkUrl,
      durationMs: source.durationMs,
      isStream: source.isStream,
      requestedByUserId,
    };
  }

  private publishStateChange(event: MusicStateChangedEvent): void {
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
