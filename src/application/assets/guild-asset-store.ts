import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";

import type { Attachment } from "discord.js";
import type { Logger } from "pino";

import {
  buildExampleExchangeBundle,
  parseExampleExchangeBundle,
  serializeExampleExchangeBundle,
} from "../chat/example-exchange-bundle.js";
import { parseExampleExchanges } from "../chat/example-exchange.js";
import type { PersonaBundleCompiler } from "../chat/persona-bundle-compiler.js";
import { parsePersonaBundle, serializePersonaBundle } from "../chat/persona-bundle.js";
import type { EmbeddingsClient } from "../chat/embeddings-client.js";
import { GuardedConfigurationContext } from "../context/guarded-configuration-context.js";

// The uploaded-personality.md size cap — also reused by FilePersonaSource as
// the char-truncation limit for the content it sends, so that limit can
// never truncate an actual upload (bytes >= chars for UTF-8 text) and only
// ever bounds a pathologically large admin-configured `personalityFile`
// that bypasses this upload check entirely.
export const personalityUploadMaxBytes = 64 * 1024;

export class GuildAssetError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "GuildAssetError";
  }
}

// How the store gets an upload's bytes (infrastructure/discord/attachment-download.ts).
export type AttachmentDownload = { readonly kind: "ok"; readonly data: Buffer } | { readonly kind: "httpError"; readonly status: number } | { readonly kind: "tooLarge" };
export type AttachmentDownloader = (url: string, maxBytes: number) => Promise<AttachmentDownload>;

const imageMaxBytes = 8 * 1024 * 1024;
const examplesMaxBytes = 128 * 1024;
const imageExtensions = [".png", ".jpg", ".webp", ".gif"];

const allowedTypes = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"],
]);

export class GuildAssetStore {
  public constructor(
    private readonly runtimeDirectory: string,
    // Optional — when absent, personality uploads simply never get a
    // compiled bundle and always fall back to sending the full file (see
    // FilePersonaSource). Kept optional so tests and deployments without an
    // embeddings-capable provider configured don't need a stub.
    private readonly personaBundleCompiler: PersonaBundleCompiler | null = null,
    // Optional — when absent, examples uploads never get embeddings and
    // RelevantExampleExchangeSelector stays lexical-only (its long-standing
    // default; see example-exchange-selector.ts).
    private readonly embeddingsClient: EmbeddingsClient | null = null,
    private readonly logger: Logger | null = null,
    private readonly downloadAttachment: AttachmentDownloader | null = null,
  ) {}

  // The bytes of an upload, or the caller's error for a failed or oversized download.
  private async download(attachment: Attachment, maxBytes: number, failed: (status: number) => Error, tooLarge: () => Error): Promise<Buffer> {
    if (!this.downloadAttachment) throw new Error("Attachment downloads are not configured.");
    const result = await this.downloadAttachment(attachment.url, maxBytes);
    if (result.kind === "httpError") throw failed(result.status);
    if (result.kind === "tooLarge") throw tooLarge();
    return result.data;
  }

  // Writes a guild's file through a temporary name, so a reader never sees half of it.
  private async writeGuildFile(guildId: string, name: string, data: Buffer | string): Promise<{ relativePath: string; directory: string }> {
    const relativeDirectory = `guild-assets/${guildId}`;
    const directory = resolve(this.runtimeDirectory, relativeDirectory);
    await mkdir(directory, { recursive: true });
    const target = resolve(directory, name);
    const temporary = `${target}.tmp`;
    await (typeof data === "string" ? writeFile(temporary, data, "utf8") : writeFile(temporary, data));
    await rename(temporary, target);
    return { relativePath: `${relativeDirectory}/${name}`, directory };
  }

  // A stored image under one base name, replacing the same image saved earlier in another format.
  private async saveImage(guildId: string, attachment: Attachment, baseName: string, label: string): Promise<string> {
    const extension = attachment.contentType ? allowedTypes.get(attachment.contentType) : undefined;
    if (!extension) throw new Error(`${label} must be a PNG, JPEG, WebP, or GIF file.`);
    if (attachment.size > imageMaxBytes) throw new Error(`${label} must be 8 MB or smaller.`);
    const data = await this.download(attachment, imageMaxBytes,
      (status) => new Error(`Discord image download failed with HTTP ${status}.`),
      () => new Error(`Downloaded ${label.charAt(0).toLowerCase()}${label.slice(1)} exceeded 8 MB.`));
    const { relativePath, directory } = await this.writeGuildFile(guildId, `${baseName}${extension}`, data);
    for (const oldExtension of imageExtensions) {
      if (oldExtension !== extension) await rm(resolve(directory, `${baseName}${oldExtension}`), { force: true });
    }
    return relativePath;
  }

  // Only files under guild-assets are ever removed or read.
  private assetTarget(asset: string): string | null {
    const target = resolve(this.runtimeDirectory, asset);
    const root = resolve(this.runtimeDirectory, "guild-assets");
    return target.startsWith(`${root}\\`) || target.startsWith(`${root}/`) ? target : null;
  }

  // A Markdown upload's trimmed text, checked for extension, size and emptiness.
  private async readMarkdownUpload(attachment: Attachment, maxBytes: number, what: string, sizeLabel: string, downloadedLabel: string, failedLabel: string): Promise<string> {
    // Discord may report Markdown attachments as application/octet-stream.
    // The extension, bounded download size, and decoded non-empty text are the
    // dependable validation signals here.
    if (!attachment.name.toLowerCase().endsWith(".md")) throw new GuildAssetError(`${what} must be uploaded as a Markdown (.md) file.`);
    if (attachment.size > maxBytes) throw new GuildAssetError(`${what} must be ${sizeLabel} or smaller.`);
    const data = await this.download(attachment, maxBytes,
      (status) => new GuildAssetError(`Discord ${failedLabel} download failed with HTTP ${status}.`),
      () => new GuildAssetError(`Downloaded ${downloadedLabel} exceeded ${sizeLabel}.`));
    const content = data.toString("utf8").trim();
    if (!content) throw new GuildAssetError(`${what} cannot be empty.`);
    return content;
  }

  public async saveIdleImage(guildId: string, attachment: Attachment): Promise<string> {
    return this.saveImage(guildId, attachment, "idle", "Idle image");
  }

  public async removeIdleImage(asset: string | null): Promise<void> {
    if (!asset || !extname(asset)) return;
    const target = this.assetTarget(asset);
    if (target) await rm(target, { force: true });
  }

  public async saveSelfReferenceImage(guildId: string, attachment: Attachment): Promise<string> {
    return this.saveImage(guildId, attachment, "self-reference", "Self-reference image");
  }

  public async removeSelfReferenceImage(asset: string | null): Promise<void> {
    if (!asset || !extname(asset)) return;
    const target = this.assetTarget(asset);
    if (target) await rm(target, { force: true });
  }

  // Generic byte-reader for assets a tool needs to load at call time (e.g. the
  // self-reference image, read fresh on every generate_self_image call rather
  // than cached, since it can be replaced between calls). Content type is
  // inferred from the stored extension, not re-detected from magic bytes —
  // these are our own files, written by saveSelfReferenceImage above, which
  // already validated the content type at upload time.
  public async readAsset(assetPath: string): Promise<{ data: Buffer; contentType: string } | null> {
    const target = this.assetTarget(assetPath);
    if (!target) return null;
    const extension = extname(assetPath).toLowerCase();
    const contentType = [...allowedTypes.entries()].find(([, ext]) => ext === extension)?.[0];
    if (!contentType) return null;
    try {
      return { data: await readFile(target), contentType };
    } catch {
      return null;
    }
  }

  public async savePersonality(
    guildId: string,
    attachment: Attachment,
  ): Promise<{ assetPath: string; loreHeadings: readonly string[] }> {
    const content = await this.readMarkdownUpload(attachment, personalityUploadMaxBytes, "Chatbot personality", "64 KB", "personality", "personality");
    const { relativePath, directory } = await this.writeGuildFile(guildId, "personality.md", `${content}\n`);
    const loreHeadings = await this.compilePersonalityBundle(directory, guildId, content);
    return { assetPath: relativePath, loreHeadings };
  }

  // Best-effort — a compilation failure must never fail the upload itself,
  // it just means this guild keeps sending the full personality file until
  // the next successful upload (see PersonaBundleCompiler, FilePersonaSource).
  // Returns the headings the classifier moved out of the always-sent core
  // into situational lore, so the admin who just uploaded this file can see
  // which sections are no longer sent on every turn (see chatbot-setting.ts) —
  // otherwise a misclassified identity section only silently shows up some
  // turns, with nothing surfacing the split at upload time.
  private async compilePersonalityBundle(directory: string, guildId: string, content: string): Promise<readonly string[]> {
    if (!this.personaBundleCompiler) return [];
    try {
      const previousBundle = parsePersonaBundle(
        await readFile(resolve(directory, "personality.bundle.json"), "utf8").catch(() => "null"),
      );
      const source = await GuardedConfigurationContext.open({ kind: "persona_upload", guildId, ownerUserId: null }, { text: content },
        async () => (await readFile(resolve(directory, "personality.md"), "utf8").catch(() => "")).trim() === content);
      const bundle = await this.personaBundleCompiler.compile(source, previousBundle);
      if (!bundle) return [];
      const target = resolve(directory, "personality.bundle.json");
      const temporary = `${target}.tmp`;
      await writeFile(temporary, serializePersonaBundle(bundle), "utf8");
      await rename(temporary, target);
      return bundle.chunks.map((chunk) => chunk.heading);
    } catch (error) {
      this.logger?.warn({ error, guildId }, "Writing the compiled personality bundle failed; the full file will be sent as-is");
      return [];
    }
  }

  public async removePersonality(asset: string | null): Promise<void> {
    if (!asset) return;
    const target = this.assetTarget(asset);
    if (!target) return;
    await rm(target, { force: true });
    await rm(`${target.slice(0, -".md".length)}.bundle.json`, { force: true });
  }

  public async saveExamples(guildId: string, attachment: Attachment): Promise<string> {
    const content = await this.readMarkdownUpload(attachment, examplesMaxBytes, "Chatbot examples", "128 KB", "examples file", "examples");
    const parsed = parseExampleExchanges(content);
    if ("error" in parsed) throw new GuildAssetError(parsed.error);
    const { relativePath, directory } = await this.writeGuildFile(guildId, "examples.md", `${content}\n`);
    await this.embedExamplesBundle(directory, guildId, content);
    return relativePath;
  }

  // Best-effort — an embedding failure must never fail the upload itself, it
  // just means this guild's example selection stays lexical-only until the
  // next successful upload (see RelevantExampleExchangeSelector, FilePersonaSource).
  private async embedExamplesBundle(
    directory: string, guildId: string, content: string,
  ): Promise<void> {
    if (!this.embeddingsClient) return;
    try {
      const target = resolve(directory, "examples.bundle.json");
      const previousBundle = parseExampleExchangeBundle(await readFile(target, "utf8").catch(() => "null"));
      const source = await GuardedConfigurationContext.open({ kind: "examples_upload", guildId, ownerUserId: null }, { text: content },
        async () => (await readFile(resolve(directory, "examples.md"), "utf8").catch(() => "")).trim() === content);
      const bundle = await buildExampleExchangeBundle(source, this.embeddingsClient, previousBundle);
      const temporary = `${target}.tmp`;
      await writeFile(temporary, serializeExampleExchangeBundle(bundle), "utf8");
      await rename(temporary, target);
    } catch (error) {
      this.logger?.warn({ error, guildId }, "Embedding the examples bundle failed; example selection will stay lexical-only");
    }
  }

  public async removeExamples(asset: string | null): Promise<void> {
    if (!asset) return;
    const target = this.assetTarget(asset);
    if (!target) return;
    await rm(target, { force: true });
    await rm(`${target.slice(0, -".md".length)}.bundle.json`, { force: true });
  }
}
