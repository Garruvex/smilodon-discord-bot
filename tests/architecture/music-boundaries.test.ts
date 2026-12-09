import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { generateMediaApi } from "../../src/scripts/generate-media-api.js";

// The music module's dependency rules (docs/music-backend-replacement-plan.md
// §3.11). The Go side has its own test in media/internal/archtest.
const root = path.resolve(import.meta.dirname, "../..");

function sourceFiles(directory: string): string[] {
  const absolute = path.join(root, directory);
  if (!fs.existsSync(absolute)) return [];
  return fs.readdirSync(absolute, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => path.posix.join(directory, file.split(path.sep).join("/")));
}

function importsOf(file: string): string[] {
  const text = fs.readFileSync(path.join(root, file), "utf8");
  return [...text.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+"([^"]+)"/gm)].map((match) => match[1]!);
}

function importers(files: readonly string[], test: (specifier: string) => boolean): string[] {
  return files.filter((file) => importsOf(file).some(test)).sort();
}

const allSource = sourceFiles("src");

describe("music module boundaries", () => {
  it("keeps the music domain pure", () => {
    const offenders = sourceFiles("src/domain/music").flatMap((file) =>
      importsOf(file)
        .filter((specifier) => !specifier.startsWith("./"))
        .map((specifier) => `${file} -> ${specifier}`));
    expect(offenders).toEqual([]);
  });

  it("lets only the voice session touch @discordjs/voice", () => {
    expect(importers(allSource, (specifier) => specifier.startsWith("@discordjs/voice"))).toEqual(voiceImporters);
  });

  it("starts no processes from the bot's music code", () => {
    const musicFiles = [...sourceFiles("src/application/music"), ...sourceFiles("src/infrastructure/native-music"), ...sourceFiles("src/infrastructure/media-service")];
    expect(importers(musicFiles, (specifier) => specifier === "node:child_process" || specifier === "child_process")).toEqual(processImporters);
  });

  it("has media-api.gen.ts in step with media/api/openapi.yaml", () => {
    const generated = generateMediaApi(fs.readFileSync(path.join(root, "media/api/openapi.yaml"), "utf8"));
    const committed = fs.readFileSync(path.join(root, "src/infrastructure/media-service/media-api.gen.ts"), "utf8");
    expect(committed, "Run `npm run media:generate`.").toBe(generated);
  });
});

// The PoC files go when the media service replaces them (migration stage 2).
const voiceImporters = ["src/infrastructure/native-music/native-player-gateway.ts"];
const processImporters = ["src/infrastructure/native-music/ffmpeg-opus-stream.ts", "src/infrastructure/native-music/yt-dlp-resolver.ts"];
