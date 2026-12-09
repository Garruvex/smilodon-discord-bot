import { describe, expect, it } from "vitest";

import { buildFfmpegArguments } from "../../src/infrastructure/native-music/ffmpeg-opus-stream.js";
import {
  UnsupportedSourceError,
  buildResolveArguments,
  classifyQuery,
  parseResolveOutput,
  type ResolvedAudioSource,
} from "../../src/infrastructure/native-music/yt-dlp-resolver.js";

describe("native music backend: yt-dlp resolution", () => {
  it("passes http(s) URLs through and turns everything else into a YouTube search", () => {
    expect(classifyQuery(" https://youtu.be/abc123 ")).toEqual({ kind: "url", target: "https://youtu.be/abc123" });
    expect(classifyQuery("never gonna give you up")).toEqual({ kind: "search", target: "ytsearch1:never gonna give you up" });
    // Other schemes and yt-dlp's own prefixes stay search text.
    expect(classifyQuery("file:///etc/passwd")).toEqual({ kind: "search", target: "ytsearch1:file:///etc/passwd" });
    expect(classifyQuery("scsearch5:x")).toEqual({ kind: "search", target: "ytsearch1:scsearch5:x" });
  });

  it("refuses DRM-only services instead of handing them to yt-dlp", () => {
    expect(() => classifyQuery("https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC")).toThrow(UnsupportedSourceError);
    expect(() => classifyQuery("https://music.apple.com/us/album/x/1")).toThrow(UnsupportedSourceError);
    expect(() => classifyQuery("https://www.kkbox.com/tw/tc/song/abc")).toThrow(UnsupportedSourceError);
    expect(() => classifyQuery("   ")).toThrow(UnsupportedSourceError);
  });

  it("only fetches links from known media sites", () => {
    expect(classifyQuery("https://soundcloud.com/a/b").kind).toBe("url");
    expect(classifyQuery("https://music.youtube.com/watch?v=abc").kind).toBe("url");
    expect(() => classifyQuery("http://postgres:5432/")).toThrow(UnsupportedSourceError);
    expect(() => classifyQuery("http://169.254.169.254/latest/meta-data")).toThrow(UnsupportedSourceError);
    expect(() => classifyQuery("https://notyoutube.com/watch?v=x")).toThrow(UnsupportedSourceError);
  });

  it("plays Bilibili, Mixcloud and files uploaded to Discord", () => {
    expect(classifyQuery("https://www.bilibili.com/video/BV1xx411c7mD").kind).toBe("url");
    expect(classifyQuery("https://www.mixcloud.com/someone/some-mix/").kind).toBe("url");
    expect(classifyQuery("https://cdn.discordapp.com/attachments/1/2/song.mp3?ex=1").kind).toBe("url");
    expect(classifyQuery("https://media.discordapp.net/attachments/1/2/song.ogg").kind).toBe("url");
    // Only Discord's attachment paths over https, and no short-link hosts.
    expect(() => classifyQuery("http://cdn.discordapp.com/attachments/1/2/song.mp3")).toThrow(UnsupportedSourceError);
    expect(() => classifyQuery("https://cdn.discordapp.com/avatars/1/x.png")).toThrow(UnsupportedSourceError);
    expect(() => classifyQuery("https://discord.com/attachments/1/2/song.mp3")).toThrow(UnsupportedSourceError);
    expect(() => classifyQuery("https://b23.tv/abc")).toThrow(UnsupportedSourceError);
  });

  it("ends options before the target so a query can't become a flag", () => {
    const args = buildResolveArguments(classifyQuery("--exec rm"));
    expect(args.slice(-2)).toEqual(["--", "ytsearch1:--exec rm"]);
    expect(args).toContain("--ignore-config");
  });

  it("reads a single video, a search result and a livestream", () => {
    const video = {
      id: "abc123", title: "Song", uploader: "Uploader", webpage_url: "https://www.youtube.com/watch?v=abc123",
      thumbnail: "https://i.ytimg.com/x.jpg", duration: 212.5, is_live: false,
      url: "https://rr1.googlevideo.com/videoplayback?x=1", http_headers: { "User-Agent": "UA" },
    };
    expect(parseResolveOutput(JSON.stringify(video))).toMatchObject({
      identifier: "abc123", author: "Uploader", durationMs: 212_500, isStream: false,
      streamUrl: video.url, httpHeaders: { "User-Agent": "UA" },
    });
    expect(parseResolveOutput(JSON.stringify({ _type: "playlist", entries: [{ ...video, artist: "Artist" }] })).author).toBe("Artist");
    expect(parseResolveOutput(JSON.stringify({ ...video, duration: null, is_live: true, url: "https://manifest.googlevideo.com/x.m3u8" })))
      .toMatchObject({ isStream: true, durationMs: 0 });
    expect(() => parseResolveOutput(JSON.stringify({ _type: "playlist", entries: [] }))).toThrow(UnsupportedSourceError);
  });
});

describe("native music backend: ffmpeg pipeline", () => {
  const source: ResolvedAudioSource = {
    identifier: "abc123", title: "Song", author: "A", pageUrl: "", artworkUrl: null, durationMs: 200_000,
    isStream: false, streamUrl: "https://example.test/audio", httpHeaders: { "User-Agent": "UA", "X-Bad": "a\r\nInjected: 1" },
  };

  it("seeks on the input, applies volume and emits Ogg Opus", () => {
    const args = buildFfmpegArguments(source, { startMs: 61_500, volume: 0.5 });
    expect(args.indexOf("-ss")).toBeLessThan(args.indexOf("-i"));
    expect(args[args.indexOf("-ss") + 1]).toBe("61.500");
    expect(args[args.indexOf("-af") + 1]).toBe("volume=0.500");
    expect(args.slice(-3)).toEqual(["-f", "ogg", "pipe:1"]);
    expect(args[args.indexOf("-headers") + 1]).toBe("User-Agent: UA\r\n");
  });

  it("never seeks a livestream and skips the volume filter at 100%", () => {
    const args = buildFfmpegArguments({ ...source, isStream: true, httpHeaders: {} }, { startMs: 5_000, volume: 1 });
    expect(args).not.toContain("-ss");
    expect(args).not.toContain("-af");
    expect(args).not.toContain("-headers");
  });
});
