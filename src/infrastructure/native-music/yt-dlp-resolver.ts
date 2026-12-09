import { execFile } from "node:child_process";

import { z } from "zod";

// Turns a /play query into something ffmpeg can open, using yt-dlp for the
// site-specific work (YouTube signature/n-parameter solving, SoundCloud
// client ids, livestream HLS manifests). Proof of concept for the native
// music backend — see docs/music-backend-replacement-plan.md.

export interface ResolvedAudioSource {
  // Stable per-source id (YouTube video id, SoundCloud track id, …).
  readonly identifier: string;
  readonly title: string;
  readonly author: string;
  // The page URL a person would open, not the media URL.
  readonly pageUrl: string;
  readonly artworkUrl: string | null;
  // 0 for livestreams.
  readonly durationMs: number;
  readonly isStream: boolean;
  // Direct media URL (progressive file or HLS manifest) for ffmpeg, already
  // deciphered by yt-dlp. Short-lived: YouTube's expire after ~6 hours.
  readonly streamUrl: string;
  // Headers yt-dlp says the media URL needs (User-Agent, Cookie, …).
  readonly httpHeaders: Readonly<Record<string, string>>;
}

export class UnsupportedSourceError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "UnsupportedSourceError";
  }
}

const formatSchema = z.object({
  url: z.string().url(),
  http_headers: z.record(z.string()).optional(),
});

const videoSchema = z.object({
  id: z.string(),
  title: z.string(),
  uploader: z.string().nullish(),
  channel: z.string().nullish(),
  artist: z.string().nullish(),
  webpage_url: z.string().nullish(),
  original_url: z.string().nullish(),
  thumbnail: z.string().nullish(),
  duration: z.number().nullish(),
  is_live: z.boolean().nullish(),
  live_status: z.string().nullish(),
  // Present when yt-dlp picked a single format (our -f always does).
  url: z.string().url().optional(),
  http_headers: z.record(z.string()).optional(),
  requested_formats: z.array(formatSchema).optional(),
});

const searchResultSchema = z.object({
  _type: z.literal("playlist"),
  entries: z.array(videoSchema),
});

// Spotify, KKBOX, Apple Music and Deezer serve DRM-protected audio. Their
// links are only ever used for metadata (title/artist/ISRC) that is then
// matched to a YouTube/SoundCloud source; the proof of concept doesn't do
// that match yet.
const metadataOnlyHosts = /(^|\.)(spotify\.com|spotify\.link|kkbox\.com|kkbox\.fm|music\.apple\.com|deezer\.com|deezer\.page\.link)$/i;

// Sites a pasted link may point at. Lavalink's generic "http" source played
// any URL; here an unlisted host is refused, because yt-dlp and ffmpeg would
// otherwise fetch whatever a user pastes from inside the deployment network
// (Postgres, the Docker host, cloud metadata endpoints).
// yt-dlp follows redirects without re-checking this list, so short-link
// hosts are only listed when the service runs them and they only redirect
// into it (youtu.be, on.soundcloud.com). Bilibili's b23.tv stays off until
// yt-dlp's handling of it has been checked.
const playableHosts = /(^|\.)(youtube\.com|youtu\.be|soundcloud\.com|bandcamp\.com|twitch\.tv|vimeo\.com|nicovideo\.jp|bilibili\.com|mixcloud\.com)$/i;

// Files uploaded to Discord itself. Only these two exact hosts and only the
// attachment paths, so the rule can't be stretched to other Discord URLs.
const discordAttachmentHosts = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

function isDiscordAttachment(url: URL): boolean {
  return url.protocol === "https:"
    && discordAttachmentHosts.has(url.hostname.toLowerCase())
    && url.pathname.startsWith("/attachments/");
}

export type ResolveTarget =
  | { readonly kind: "url"; readonly target: string }
  | { readonly kind: "search"; readonly target: string };

// Only http(s) URLs are handed to yt-dlp as URLs; anything else is a
// YouTube search. That keeps yt-dlp's other input schemes (file paths,
// "-o"-style options, other extractors' search prefixes) out of reach of a
// typed query.
export function classifyQuery(query: string): ResolveTarget {
  const trimmed = query.trim();
  if (trimmed.length === 0) throw new UnsupportedSourceError("Empty query");

  let parsed: URL | null = null;
  try {
    parsed = new URL(trimmed);
  } catch {
    parsed = null;
  }

  if (parsed && (parsed.protocol === "https:" || parsed.protocol === "http:")) {
    if (metadataOnlyHosts.test(parsed.hostname)) {
      throw new UnsupportedSourceError("Spotify/KKBOX/Apple Music/Deezer links need the metadata matcher, which the native backend doesn't have yet");
    }
    if (!playableHosts.test(parsed.hostname) && !isDiscordAttachment(parsed)) {
      throw new UnsupportedSourceError(`Links from ${parsed.hostname} aren't playable`);
    }
    return { kind: "url", target: parsed.toString() };
  }

  return { kind: "search", target: `ytsearch1:${trimmed}` };
}

// Audio-only when the site offers it; livestreams only publish muxed HLS
// variants, so fall back to a small video rendition rather than the 1080p
// one (ffmpeg drops the video, but it would still be downloaded).
export const ytDlpFormatSelector = "bestaudio[acodec=opus]/bestaudio/best[height<=480]/best";

export function buildResolveArguments(target: ResolveTarget): string[] {
  return [
    "--ignore-config",
    "--no-warnings",
    "--no-playlist",
    "--dump-single-json",
    "--format",
    ytDlpFormatSelector,
    // Everything after "--" is a positional, so a query can never be read
    // as an option.
    "--",
    target.target,
  ];
}

export function parseResolveOutput(stdout: string): ResolvedAudioSource {
  const json: unknown = JSON.parse(stdout);
  const search = searchResultSchema.safeParse(json);
  const video = search.success ? search.data.entries[0] : videoSchema.parse(json);
  if (!video) throw new UnsupportedSourceError("Search returned no results");

  const singleFormat = video.url
    ? { url: video.url, http_headers: video.http_headers }
    : video.requested_formats?.[0];
  if (!singleFormat) throw new UnsupportedSourceError("yt-dlp returned no playable format");
  if (!/^https?:\/\//i.test(singleFormat.url)) throw new UnsupportedSourceError("yt-dlp returned a non-HTTP media URL");

  const isStream = video.is_live === true || video.live_status === "is_live";
  return {
    identifier: video.id,
    title: video.title,
    author: video.artist ?? video.uploader ?? video.channel ?? "Unknown artist",
    pageUrl: video.webpage_url ?? video.original_url ?? "",
    artworkUrl: video.thumbnail ?? null,
    durationMs: isStream ? 0 : Math.round((video.duration ?? 0) * 1000),
    isStream,
    streamUrl: singleFormat.url,
    httpHeaders: singleFormat.http_headers ?? {},
  };
}

export interface YtDlpResolverOptions {
  readonly ytDlpPath: string;
  readonly timeoutMs?: number;
}

export class YtDlpResolver {
  public constructor(private readonly options: YtDlpResolverOptions) {}

  public resolve(query: string, signal?: AbortSignal): Promise<ResolvedAudioSource> {
    const target = classifyQuery(query);
    return new Promise((resolve, reject) => {
      execFile(
        this.options.ytDlpPath,
        buildResolveArguments(target),
        {
          timeout: this.options.timeoutMs ?? 30_000,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
          ...(signal ? { signal } : {}),
        },
        (error, stdout, stderr) => {
          if (error) {
            reject(new Error(`yt-dlp failed: ${String(stderr).trim().split("\n").at(-1) ?? error.message}`, { cause: error }));
            return;
          }
          try {
            resolve(parseResolveOutput(String(stdout)));
          } catch (parseError) {
            reject(parseError instanceof Error ? parseError : new Error(String(parseError)));
          }
        },
      );
    });
  }
}
