import type { Readable } from "node:stream";

// Why the audio stopped: "finished" when the stream ended normally, "error"
// when it failed or stalled. A stream replaced by play() (seek, volume,
// filter) reports nothing.
export type PlaybackEndReason = "finished" | "error";

// One server's voice output (docs/music-backend-replacement-plan.md §3.4).
// It passes an Ogg Opus stream to Discord and knows nothing about tracks,
// queues or the media service.
export interface PlaybackSession {
  // Plays `audio`, replacing whatever was playing.
  play(audio: Readable): void;
  pause(): void;
  resume(): void;
  // Stops the current stream without reporting an end.
  stop(): void;
  // Leaves the voice channel. The session can't be used afterwards.
  destroy(): void;
  // Milliseconds of audio sent from the current stream (or the one that
  // just ended, until the next play or stop).
  readonly playedMs: number;
  readonly status: "idle" | "playing" | "paused";
  onEnded(listener: (reason: PlaybackEndReason) => void): void;
  // The bot was disconnected, moved or kicked and couldn't reconnect.
  onDisconnected(listener: () => void): void;
}
