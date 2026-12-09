import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";

import type { ResolvedAudioSource } from "./yt-dlp-resolver.js";

// One ffmpeg process per playing track: reads the media URL yt-dlp resolved,
// applies volume (and later filters), and writes 48 kHz stereo Opus in an
// Ogg container that @discordjs/voice can send without re-encoding
// (StreamType.OggOpus). Seek, volume and filter changes restart it at the
// current position, the same way Lavalink rebuilds its pipeline.

export interface FfmpegOpusOptions {
  readonly startMs: number;
  // 1 = unchanged. Lavalink's 0–1000 scale is divided by 100 by the caller.
  readonly volume: number;
}

export function buildFfmpegArguments(source: ResolvedAudioSource, options: FfmpegOpusOptions): string[] {
  const headerBlock = Object.entries(source.httpHeaders)
    .filter(([name, value]) => !/[\r\n]/.test(name) && !/[\r\n]/.test(value))
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join("");

  const input = [
    "-hide_banner",
    "-loglevel", "error",
    "-nostdin",
    // Survive the CDN dropping a long-lived connection mid-track.
    "-reconnect", "1",
    "-reconnect_streamed", "1",
    "-reconnect_on_network_error", "1",
    "-reconnect_delay_max", "5",
    ...(headerBlock ? ["-headers", headerBlock] : []),
    // Input-side seek: an HTTP range request, not decoding up to the point.
    ...(!source.isStream && options.startMs > 0 ? ["-ss", (options.startMs / 1000).toFixed(3)] : []),
    "-i", source.streamUrl,
  ];

  const output = [
    "-vn",
    ...(options.volume === 1 ? [] : ["-af", `volume=${options.volume.toFixed(3)}`]),
    "-c:a", "libopus",
    "-b:a", "128k",
    "-ar", "48000",
    "-ac", "2",
    // Short Ogg pages so playback can start after a few frames instead of
    // a whole second of buffered audio.
    "-page_duration", "20000",
    "-f", "ogg",
    "pipe:1",
  ];

  return [...input, ...output];
}

export type FfmpegProcess = ChildProcessByStdio<null, Readable, Readable>;

export function spawnFfmpegOpus(
  ffmpegPath: string,
  source: ResolvedAudioSource,
  options: FfmpegOpusOptions,
): FfmpegProcess {
  return spawn(ffmpegPath, buildFfmpegArguments(source, options), {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}
