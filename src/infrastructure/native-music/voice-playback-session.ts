import type { Readable } from "node:stream";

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
  type DiscordGatewayAdapterCreator,
  type VoiceConnection,
} from "@discordjs/voice";
import type { Logger } from "pino";

import type { PlaybackEndReason, PlaybackSession } from "../../application/music/player/playback-session.js";

// No audio for this long while playing counts as a failed stream.
const stallTimeoutMs = 10_000;
const watchdogIntervalMs = 2_000;

export interface VoiceTarget {
  readonly guildId: string;
  readonly channelId: string;
  readonly adapterCreator: DiscordGatewayAdapterCreator;
}

// PlaybackSession on @discordjs/voice. The media service already sends Ogg
// Opus, so the audio is passed to Discord as-is (StreamType.OggOpus): no
// Opus encoder or ffmpeg runs in the bot.
export class VoicePlaybackSession implements PlaybackSession {
  private resource: AudioResource | null = null;
  // How much of the last stream played, kept after it ends so the player
  // can tell a finished song from one cut short.
  private endedPlayedMs = 0;
  private stream: Readable | null = null;
  private failed = false;
  private destroyed = false;
  private lastProgress = { playedMs: 0, at: Date.now() };
  private readonly endedListeners: ((reason: PlaybackEndReason) => void)[] = [];
  private readonly disconnectedListeners: (() => void)[] = [];
  private readonly watchdog: NodeJS.Timeout;

  private constructor(
    private readonly connection: VoiceConnection,
    private readonly player: AudioPlayer,
    private readonly logger: Logger,
  ) {
    connection.subscribe(player);
    player.on(AudioPlayerStatus.Idle, (oldState) => {
      // Only the resource that is still current ending is an end; one
      // replaced by play() or stop() is not.
      if (!("resource" in oldState) || oldState.resource !== this.resource) return;
      this.endedPlayedMs = oldState.resource.playbackDuration;
      this.resource = null;
      this.stream = null;
      const reason: PlaybackEndReason = this.failed ? "error" : "finished";
      this.failed = false;
      for (const listener of this.endedListeners) listener(reason);
    });
    player.on("error", (error) => {
      if (error.resource === this.resource) this.failed = true;
      this.logger.warn({ error: error.message }, "Voice audio stream failed");
    });
    connection.on(VoiceConnectionStatus.Disconnected, () => {
      // A move between channels reconnects by itself; anything else is a
      // disconnect.
      void Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]).catch(() => {
        if (this.destroyed) return;
        for (const listener of this.disconnectedListeners) listener();
      });
    });
    this.watchdog = setInterval(() => this.checkStall(), watchdogIntervalMs);
    this.watchdog.unref();
  }

  public static async connect(target: VoiceTarget, logger: Logger): Promise<VoicePlaybackSession> {
    const connection = joinVoiceChannel({
      guildId: target.guildId,
      channelId: target.channelId,
      adapterCreator: target.adapterCreator,
      selfDeaf: true,
    });
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch (error) {
      connection.destroy();
      throw error;
    }
    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    return new VoicePlaybackSession(connection, player, logger);
  }

  public get playedMs(): number {
    return this.resource?.playbackDuration ?? this.endedPlayedMs;
  }

  public get status(): "idle" | "playing" | "paused" {
    switch (this.player.state.status) {
      case AudioPlayerStatus.Paused:
      case AudioPlayerStatus.AutoPaused:
        return "paused";
      case AudioPlayerStatus.Playing:
      case AudioPlayerStatus.Buffering:
        return "playing";
      default:
        return "idle";
    }
  }

  public play(audio: Readable): void {
    const previous = this.stream;
    this.failed = false;
    this.endedPlayedMs = 0;
    this.stream = audio;
    this.resource = createAudioResource(audio, { inputType: StreamType.OggOpus });
    this.lastProgress = { playedMs: 0, at: Date.now() };
    this.player.play(this.resource);
    previous?.destroy();
  }

  public pause(): void {
    this.player.pause(true);
  }

  public resume(): void {
    this.player.unpause();
    this.lastProgress = { playedMs: this.playedMs, at: Date.now() };
  }

  public stop(): void {
    const stream = this.stream;
    this.resource = null;
    this.endedPlayedMs = 0;
    this.stream = null;
    this.player.stop(true);
    stream?.destroy();
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    clearInterval(this.watchdog);
    this.stop();
    if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) this.connection.destroy();
  }

  public onEnded(listener: (reason: PlaybackEndReason) => void): void {
    this.endedListeners.push(listener);
  }

  public onDisconnected(listener: () => void): void {
    this.disconnectedListeners.push(listener);
  }

  private checkStall(): void {
    if (!this.resource || this.status === "paused") {
      this.lastProgress = { playedMs: this.playedMs, at: Date.now() };
      return;
    }
    if (this.playedMs !== this.lastProgress.playedMs) {
      this.lastProgress = { playedMs: this.playedMs, at: Date.now() };
      return;
    }
    if (Date.now() - this.lastProgress.at < stallTimeoutMs) return;
    this.logger.warn("Voice audio stalled; ending the stream as failed");
    this.failed = true;
    // Ending the input makes the player go Idle, which reports "error".
    this.stream?.destroy();
    this.player.stop(true);
  }
}
