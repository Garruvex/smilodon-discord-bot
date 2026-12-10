import type { ActivityCampaignListingItem, ServiceResult } from "../../application/campaign/campaign-lobby-service.js";
import type { ActivityGameView } from "../../application/campaign/activity-view.js";
import type { CampaignRecord } from "../../application/campaign/ports/campaign-record.js";
import type { CampaignKey } from "../../application/campaign/ports/campaign-store.js";
import type { UserId } from "../../domain/campaign/core/ids.js";
import type { BuildChoices } from "../../domain/campaign/character/character-build.js";
import type { LibrarySnapshot } from "../../application/campaign/library/library-types.js";
import type { Ability } from "../../domain/campaign/rules/effects.js";
import type { ActivityTableService } from "./activity-table-service.js";
import type { CharacterPortraits } from "../../application/campaign/library/character-portraits.js";

// What the Activity API needs from the campaign runtime (wired in bootstrap/campaign-module.ts).
export interface ActivityCharacterCatalog {
  readonly races: readonly string[];
  readonly skills: readonly string[];
  readonly classes: readonly {
    readonly id: string;
    readonly skillChoices: readonly string[];
    readonly skillCount: number;
    readonly expertiseCount: number;
    readonly kits: readonly string[];
    readonly suggestedAbilities: Readonly<Record<Ability, number>>;
  }[];
}

export interface ActivityCharacterListing {
  readonly id: string;
  readonly snapshotId: string;
  readonly name: string;
  readonly className: string;
  readonly race: string | null;
  readonly versionCount: number;
}

export interface ActivityCharacterDetail {
  readonly id: string;
  readonly name: string;
  readonly versions: readonly {
    readonly id: string;
    readonly revision: number;
    readonly branch: string;
    readonly source: LibrarySnapshot["source"]["kind"];
    readonly createdAt: LibrarySnapshot["createdAt"];
    readonly build: LibrarySnapshot["build"];
    readonly gear: LibrarySnapshot["gear"];
    readonly progression: LibrarySnapshot["progression"] | null;
  }[];
}

export interface ActivityCampaignApi {
  readonly tables: ActivityTableService;
  characterCatalog(): ActivityCharacterCatalog;
  listCharacters(userId: UserId): Promise<readonly ActivityCharacterListing[]>;
  getCharacter(userId: UserId, characterId: string): Promise<ActivityCharacterDetail | null>;
  characterPortrait(userId: UserId, characterId: string): Promise<{ readonly bytes: Buffer; readonly mediaType: "image/png" | "image/jpeg" | "image/webp" } | null>;
  readonly portraits: CharacterPortraits;
  createCharacter(userId: UserId, build: BuildChoices): Promise<{ readonly kind: "ok"; readonly characterId: string } | { readonly kind: "invalid"; readonly problems: readonly { readonly code: string }[] } | { readonly kind: "full" }>;
  editCharacter(userId: UserId, characterId: string, build: BuildChoices): Promise<{ readonly kind: "ok" } | { readonly kind: "invalid"; readonly problems: readonly { readonly code: string }[] } | { readonly kind: "notFound" }>;
  deleteCharacter(userId: UserId, characterId: string): Promise<boolean>;
  listGames(guildId: string, userId: UserId): Promise<readonly ActivityCampaignListingItem[]>;
  gameForChannel(guildId: string, userId: UserId, channelId: string): Promise<ActivityCampaignListingItem | null>;
  joinLobby(key: CampaignKey, userId: UserId): Promise<ServiceResult<CampaignRecord>>;
  requestJoin(key: CampaignKey, userId: UserId): Promise<ServiceResult<CampaignRecord>>;
  withdrawJoin(key: CampaignKey, userId: UserId): Promise<ServiceResult<CampaignRecord>>;
  // `since` is the token of the snapshot the client already has: when nothing has changed since, no view is built.
  snapshot(key: CampaignKey, userId: UserId, since?: string): Promise<{ readonly kind: "ok"; readonly value: ActivityGameView; readonly token: string } | { readonly kind: "unchanged"; readonly token: string } | { readonly kind: "refused"; readonly reason: string }>;
  act(key: CampaignKey, userId: UserId, input: unknown): Promise<{ readonly kind: "ok" } | { readonly kind: "refused"; readonly reason: string }>;
  image(key: CampaignKey, userId: UserId, kind: "scene" | "character" | "encounter", id: string): Promise<{ readonly bytes: Buffer; readonly mediaType: "image/png" | "image/jpeg" | "image/webp" } | null>;
}

