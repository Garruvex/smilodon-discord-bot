import type { Logger } from "pino";

import { buildLyricsCacheKey, type LyricsCacheStore } from "../../application/lyrics/lyrics-cache-store.js";
import type {
  LyricsRequestContext,
  LyricsResolution,
  LyricsResolver,
  LyricsTrack,
} from "../../application/music/features/lyrics-resolver.js";
import { lookupSyncedLyrics, lyricsCacheIdentity } from "./synced-lyrics-client.js";

// LyricsResolver on LRCLIB/NetEase with the shared cross-instance cache.
// Moved from LavalinkPlayerGateway's resolveSyncedLyrics/lookupAndReportLyrics.
export class SyncedLyricsResolver implements LyricsResolver {
  // One lookup per cache key at a time: the vote's lyrics check and the
  // winner starting to play commonly ask for the same track moments apart.
  private readonly inFlight = new Map<string, { requestId: string; promise: Promise<LyricsResolution> }>();

  public constructor(
    private readonly logger: Logger,
    private readonly cacheStore: LyricsCacheStore | null,
    private readonly lookup: typeof lookupSyncedLyrics = lookupSyncedLyrics,
  ) {}

  public resolve(track: LyricsTrack, context: LyricsRequestContext): Promise<LyricsResolution> {
    const identity = lyricsCacheIdentity(track.title, track.author);
    const trackKey = buildLyricsCacheKey(identity.title, identity.artist, track.durationMs);
    const existing = this.inFlight.get(trackKey);
    if (existing) {
      this.logger.debug({ requestId: context.requestId, joinedRequestId: existing.requestId, trackKey }, "Joined an in-flight lyrics lookup");
      return existing.promise;
    }
    const promise = this.lookupAndReport(track, context, trackKey).finally(() => {
      if (this.inFlight.get(trackKey)?.promise === promise) this.inFlight.delete(trackKey);
    });
    this.inFlight.set(trackKey, { requestId: context.requestId, promise });
    return promise;
  }

  // Every lookup ends in exactly one "Lyrics lookup finished" report with the
  // cache outcome, what each source did and how long it took. Lyric text and
  // raw provider responses are never logged.
  private async lookupAndReport(track: LyricsTrack, context: LyricsRequestContext, trackKey: string): Promise<LyricsResolution> {
    const startedAt = Date.now();
    const report = { requestId: context.requestId, purpose: context.purpose, guildId: context.guildId, retry: context.retry, trackKey };
    let cache: "hit" | "miss" | "error" | "disabled" = "disabled";
    if (this.cacheStore) {
      let cached: Awaited<ReturnType<LyricsCacheStore["get"]>>;
      try {
        cached = await this.cacheStore.get(trackKey);
        cache = "miss";
      } catch (error) {
        this.logger.warn({ error, requestId: context.requestId, trackKey }, "Unable to read the lyrics cache");
        cache = "error";
      }
      if (cached !== undefined) {
        const resolution: LyricsResolution = cached === null ? { status: "not_found" } : { status: "found", lines: [...cached] };
        this.logger.info({ ...report, cache: "hit", status: resolution.status, lineCount: cached?.length ?? 0, totalMs: Date.now() - startedAt }, "Lyrics lookup finished");
        return resolution;
      }
    }
    const { result, attempts } = await this.lookup(track.title, track.author, track.durationMs, {
      onCandidate: (decision) => this.logger.trace({ requestId: context.requestId, ...decision }, "Lyrics candidate scored"),
    });
    this.logger[result.status === "unavailable" ? "warn" : "info"]({
      ...report,
      cache,
      status: result.status,
      source: result.status === "not_found" ? null : result.source,
      lineCount: result.status === "found" ? result.lines.length : 0,
      errorCode: result.status === "unavailable" ? result.errorCode : null,
      retryable: result.status === "unavailable" ? result.retryable : null,
      attempts,
      totalMs: Date.now() - startedAt,
    }, "Lyrics lookup finished");
    if (result.status === "unavailable") return { status: "unavailable", retryable: result.retryable };
    if (this.cacheStore) {
      void this.cacheStore.set(trackKey, result.status === "found" ? result.lines : null).catch((error: unknown) => {
        this.logger.warn({ error, requestId: context.requestId, trackKey }, "Unable to write the lyrics cache");
      });
    }
    return result.status === "found" ? { status: "found", lines: result.lines } : { status: "not_found" };
  }
}
