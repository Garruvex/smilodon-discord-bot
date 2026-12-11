// Generated from media/api/openapi.yaml by src/scripts/generate-media-api.ts.
// Do not edit: change the contract and run `npm run media:generate`.
import { z } from "zod";

export const mediaApiVersion = "1";

export const CacheStatsSchema = z.object({
  files: z.number().int().min(0),
  bytes: z.number().int().min(0),
  hits: z.number().int().min(0),
  misses: z.number().int().min(0),
  saved: z.number().int().min(0),
});
export type CacheStats = z.infer<typeof CacheStatsSchema>;

export const HealthSchema = z.object({
  status: z.enum(["ok"]),
  streams: z.number().int().min(0),
  cache: CacheStatsSchema.optional(),
});
export type Health = z.infer<typeof HealthSchema>;

export const TrackRefSchema = z.object({
  ref: z.string(),
  title: z.string(),
  author: z.string(),
  durationMs: z.number().int().min(0),
  isLive: z.boolean(),
  artworkUrl: z.string().nullable(),
  pageUrl: z.string(),
  source: z.string(),
});
export type TrackRef = z.infer<typeof TrackRefSchema>;

export const ResolveRequestSchema = z.object({
  query: z.string().min(1).max(2048),
});
export type ResolveRequest = z.infer<typeof ResolveRequestSchema>;

export const ResolveResponseSchema = z.object({
  tracks: z.array(TrackRefSchema),
  playlistName: z.string().nullable(),
});
export type ResolveResponse = z.infer<typeof ResolveResponseSchema>;

export const SearchRequestSchema = z.object({
  text: z.string().min(1).max(512),
  limit: z.number().int().min(1).max(10),
});
export type SearchRequest = z.infer<typeof SearchRequestSchema>;

export const SearchResponseSchema = z.object({
  candidates: z.array(TrackRefSchema),
});
export type SearchResponse = z.infer<typeof SearchResponseSchema>;

export const PrefetchRequestSchema = z.object({
  refs: z.array(z.string().max(2048)).max(2),
});
export type PrefetchRequest = z.infer<typeof PrefetchRequestSchema>;

export const FilterPresetSchema = z.enum(["off", "nightcore", "vaporwave", "bassboost", "pop", "eightD", "karaoke", "vibrato", "tremolo"]);
export type FilterPreset = z.infer<typeof FilterPresetSchema>;

export const RefusalCodeSchema = z.enum(["refused_site", "needs_metadata_source", "not_found", "bot_check", "invalid_ref", "unavailable"]);
export type RefusalCode = z.infer<typeof RefusalCodeSchema>;

export const RefusalSchema = z.object({
  error: RefusalCodeSchema,
  message: z.string(),
});
export type Refusal = z.infer<typeof RefusalSchema>;
