import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { CampaignKey } from "../../application/campaign/ports/campaign-store.js";
import { campaignEn } from "../../application/i18n/messages/campaign-en.js";
import { campaignZhTW } from "../../application/i18n/messages/campaign-zh-TW.js";
import { isLanguage, type Language } from "../../application/i18n/language.js";
import { z } from "zod";
import { abilities } from "../../domain/campaign/rules/effects.js";
import { buildClasses, selectableBuildRaces, type BuildChoices } from "../../domain/campaign/character/character-build.js";
import { skills } from "../../domain/campaign/rules/skills.js";
import type { ActivitySession, ActivitySessionStore } from "./activity-session-store.js";
import type { ActivityCampaignApi } from "./activity-api.js";
import { readJsonBody, readBody, writeJson } from "./activity-http.js";
import { isPortraitStyle, maxNoteLength, maxUploadBytes } from "../../application/campaign/library/character-portraits.js";


// The Activity's JSON API under /api/activity. Every route answers with headers set; a request no route
// matches is left untouched for the static file handler.
const characterBuildSchema = z.object({
  class: z.enum(buildClasses), race: z.enum(selectableBuildRaces as [typeof selectableBuildRaces[number], ...typeof selectableBuildRaces[number][]]),
  kit: z.string().min(1).max(100),
  abilities: z.object(Object.fromEntries(abilities.map((ability) => [ability, z.number().int().min(3).max(20)])) as Record<typeof abilities[number], z.ZodNumber>),
  skills: z.array(z.enum(skills as [typeof skills[number], ...typeof skills[number][]])).max(18),
  expertise: z.array(z.enum(skills as [typeof skills[number], ...typeof skills[number][]])).max(18),
  name: z.string().max(80), appearance: z.string().max(400), backstory: z.string().max(400),
  raceAbilityChoices: z.array(z.enum(abilities)).optional(), raceSkillChoices: z.array(z.enum(skills as [typeof skills[number], ...typeof skills[number][]])).optional(),
});

const tableInputSchema = z.object({
  name: z.string().trim().min(2).max(60), language: z.enum(["en", "zh-TW"]),
  adventureId: z.string().min(1).max(256), pacing: z.enum(["live", "playByPost"]),
  players: z.number().int().min(1).max(6), visibility: z.enum(["open", "membersOnly"]),
  joinAsPlayer: z.boolean(), lootGold: z.enum(["pooled", "split"]).optional(),
});
const tableManagementSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("invite"), userId: z.string().regex(/^\d{17,20}$/), entrance: z.string().trim().max(500).default("") }),
  z.object({ kind: z.literal("decide"), userId: z.string().regex(/^\d{17,20}$/), approve: z.boolean(), entrance: z.string().trim().max(500).default("") }),
  z.object({ kind: z.literal("resize"), maxPlayers: z.number().int().min(1).max(6) }),
  z.object({ kind: z.literal("remove"), userId: z.string().regex(/^\d{17,20}$/) }),
  z.object({ kind: z.literal("revoke"), userId: z.string().regex(/^\d{17,20}$/) }),
  z.object({ kind: z.literal("presence"), userId: z.string().regex(/^\d{17,20}$/), away: z.boolean() }),
]);

// The game each player last opened, so a reload (the pop-out button restarts the Activity in a new window) goes back to it.
export class LastOpenedGames {
  private readonly games = new Map<string, string>();
  public constructor(private readonly max = 5000) {}
  public remember(guildId: string, userId: string, campaignId: string): void {
    const key = `${guildId}:${userId}`;
    this.games.delete(key);
    this.games.set(key, campaignId);
    if (this.games.size > this.max) this.games.delete(this.games.keys().next().value as string);
  }
  public get(guildId: string, userId: string): string | undefined {
    return this.games.get(`${guildId}:${userId}`);
  }
}

export interface ServerState {
  readonly sessions: ActivitySessionStore;
  readonly lastOpened: LastOpenedGames;
}

const discordApiBase = "https://discord.com/api/v10";
const activityCatalogs: Readonly<Record<Language, Readonly<Record<string, string | undefined>>>> = {
  en: campaignEn,
  "zh-TW": campaignZhTW,
  ja: {},
};

export async function routeActivityApi(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  headers: Record<string, string>,
  applicationId: string,
  clientSecret: string | null,
  campaigns: ActivityCampaignApi,
  state: ServerState,
): Promise<void> {
  const sessions = state.sessions;
  if (url.pathname === "/api/activity/session" && request.method === "POST") {
    await createSession(request, response, headers, applicationId, clientSecret, campaigns, state);
    return;
  }
  if (url.pathname === "/api/activity/i18n" && request.method === "GET") {
    const requestedLanguage = url.searchParams.get("language");
    const language: Language = isLanguage(requestedLanguage) ? requestedLanguage : "en";
    const dictionary = Object.fromEntries(Object.entries(campaignEn)
      .filter(([key]) => key.startsWith("activity.") || key.startsWith("campaign.chars.kit."))
      .map(([key, english]) => [key, activityCatalogs[language][key] ?? english]));
    return writeJson(response, 200, dictionary, headers);
  }
  if (url.pathname === "/api/activity/games" && request.method === "GET") {
    const session = requireSession(request, sessions);
    if (session === null) return writeJson(response, 401, { error: "unauthorized" }, headers);
    return writeJson(response, 200, { user: { username: session.username, displayName: session.displayName }, games: await campaigns.listGames(session.guildId, session.userId) }, headers);
  }
  if (url.pathname === "/api/activity/table-options" && request.method === "GET") {
    const session = requireSession(request, sessions);
    if (session === null) return writeJson(response, 401, { error: "unauthorized" }, headers);
    return writeJson(response, 200, await campaigns.tables.catalog(session.guildId, session.userId), headers);
  }
  if (url.pathname === "/api/activity/games" && request.method === "POST") {
    const session = requireSession(request, sessions);
    if (session === null) return writeJson(response, 401, { error: "unauthorized" }, headers);
    const parsed = tableInputSchema.safeParse(await readJsonBody(request).catch(() => null));
    if (!parsed.success) return writeJson(response, 400, { error: "invalidTable" }, headers);
    const { lootGold, ...tableInput } = parsed.data;
    const result = await campaigns.tables.create(session.guildId, session.userId, { ...tableInput, ...(lootGold === undefined ? {} : { lootGold }) });
    if (result.kind === "refused") return writeJson(response, result.reason === "notOrganizer" ? 403 : 409, { error: result.reason }, headers);
    return writeJson(response, 201, result.value, headers);
  }
  const manageMatch = url.pathname.match(/^\/api\/activity\/games\/([0-9a-f-]{1,64})\/(manage|invite-members)$/i);
  if (manageMatch !== null && manageMatch[1] !== undefined) {
    const session = requireSession(request, sessions);
    if (session === null) return writeJson(response, 401, { error: "unauthorized" }, headers);
    const key = { guildId: session.guildId, campaignId: manageMatch[1] };
    if (manageMatch[2] === "invite-members" && request.method === "GET") {
      const query = url.searchParams.get("q")?.trim() ?? "";
      if (query.length < 2 || query.length > 80) return writeJson(response, 400, { error: "invalidRequest" }, headers);
      const result = await campaigns.tables.membersForInvite(key, session.userId, query);
      return result.kind === "refused" ? writeJson(response, result.reason === "notFound" ? 404 : 403, { error: result.reason }, headers) : writeJson(response, 200, { members: result.value }, headers);
    }
    if (manageMatch[2] === "manage" && request.method === "GET") {
      const result = await campaigns.tables.management(key, session.userId);
      return result.kind === "refused" ? writeJson(response, result.reason === "notFound" ? 404 : 403, { error: result.reason }, headers) : writeJson(response, 200, result.value, headers);
    }
    if (manageMatch[2] === "manage" && request.method === "POST") {
      const parsed = tableManagementSchema.safeParse(await readJsonBody(request).catch(() => null));
      if (!parsed.success) return writeJson(response, 400, { error: "invalidRequest" }, headers);
      const action = parsed.data;
      const result = action.kind === "invite" ? await campaigns.tables.invite(key, session.userId, action.userId, action.entrance)
        : action.kind === "decide" ? await campaigns.tables.decide(key, session.userId, action.userId, action.approve, action.entrance)
        : action.kind === "resize" ? await campaigns.tables.resize(key, session.userId, action.maxPlayers)
        : action.kind === "presence" ? await campaigns.tables.setPresence(key, session.userId, action.userId, action.away)
        : action.kind === "revoke" ? await campaigns.tables.revoke(key, session.userId, action.userId)
        : await campaigns.tables.remove(key, session.userId, action.userId);
      if (result.kind === "refused") return writeJson(response, result.reason === "notOrganizer" ? 403 : 409, { error: result.reason }, headers);
      return writeJson(response, 200, { updated: true }, headers);
    }
  }
  if (url.pathname === "/api/activity/characters") {
    const session = requireSession(request, sessions);
    if (session === null) return writeJson(response, 401, { error: "unauthorized" }, headers);
    if (request.method === "GET") return writeJson(response, 200, { characters: await campaigns.listCharacters(session.userId), catalog: campaigns.characterCatalog() }, headers);
    if (request.method === "POST") {
      let body: unknown;
      try { body = await readJsonBody(request); } catch { return writeJson(response, 400, { error: "invalidRequest" }, headers); }
      const parsed = characterBuildSchema.safeParse(body);
      if (!parsed.success) return writeJson(response, 400, { error: "invalidCharacter", problems: parsed.error.issues.map((issue) => ({ code: issue.message })) }, headers);
      const { raceAbilityChoices, raceSkillChoices, ...required } = parsed.data;
      const build: BuildChoices = { ...required, ...(raceAbilityChoices === undefined ? {} : { raceAbilityChoices }), ...(raceSkillChoices === undefined ? {} : { raceSkillChoices }) };
      const result = await campaigns.createCharacter(session.userId, build);
      if (result.kind !== "ok") return writeJson(response, 409, { error: result.kind === "full" ? "characterLibraryFull" : "invalidCharacter", ...("problems" in result ? { problems: result.problems } : {}) }, headers);
      return writeJson(response, 201, { characterId: result.characterId, characters: await campaigns.listCharacters(session.userId) }, headers);
    }
  }
  const characterMatch = url.pathname.match(/^\/api\/activity\/characters\/([a-zA-Z0-9_-]{1,128})$/);
  if (characterMatch !== null && characterMatch[1] !== undefined) {
    const session = requireSession(request, sessions);
    if (session === null) return writeJson(response, 401, { error: "unauthorized" }, headers);
    const characterId = characterMatch[1];
    if (request.method === "GET") {
      const character = await campaigns.getCharacter(session.userId, characterId);
      return character === null ? writeJson(response, 404, { error: "characterMissing" }, headers) : writeJson(response, 200, { character }, headers);
    }
    if (request.method === "DELETE") {
      const removed = await campaigns.deleteCharacter(session.userId, characterId);
      return writeJson(response, removed ? 200 : 404, removed ? { deleted: true } : { error: "characterMissing" }, headers);
    }
    if (request.method === "PUT") {
      let body: unknown;
      try { body = await readJsonBody(request); } catch { return writeJson(response, 400, { error: "invalidRequest" }, headers); }
      const parsed = characterBuildSchema.safeParse(body);
      if (!parsed.success) return writeJson(response, 400, { error: "invalidCharacter" }, headers);
      const { raceAbilityChoices, raceSkillChoices, ...required } = parsed.data;
      const build: BuildChoices = { ...required, ...(raceAbilityChoices === undefined ? {} : { raceAbilityChoices }), ...(raceSkillChoices === undefined ? {} : { raceSkillChoices }) };
      const result = await campaigns.editCharacter(session.userId, characterId, build);
      if (result.kind !== "ok") return writeJson(response, result.kind === "notFound" ? 404 : 409, { error: result.kind === "notFound" ? "characterMissing" : "invalidCharacter" }, headers);
      return writeJson(response, 200, { character: await campaigns.getCharacter(session.userId, characterId) }, headers);
    }
  }

  const portraitMatch = url.pathname.match(/^\/api\/activity\/characters\/([a-zA-Z0-9_-]{1,128})\/portrait$/);
  if (portraitMatch !== null && portraitMatch[1] !== undefined) {
    const session = requireSession(request, sessions);
    if (session === null) return writeJson(response, 401, { error: "unauthorized" }, headers);
    if (request.method === "PUT") {
      let bytes: Buffer;
      try { bytes = await readBody(request, maxUploadBytes); } catch { return writeJson(response, 413, { error: "portraitTooLarge" }, headers); }
      const result = await campaigns.portraits.savePreview(session.userId, portraitMatch[1], bytes);
      return result.kind === "ok" ? writeJson(response, 200, { accepted: true }, headers) : writeJson(response, 422, { error: `portrait_${result.reason}` }, headers);
    }
    if (request.method === "DELETE") {
      if (await campaigns.getCharacter(session.userId, portraitMatch[1]) === null) return writeJson(response, 404, { error: "characterMissing" }, headers);
      await campaigns.portraits.remove(session.userId, portraitMatch[1]);
      return writeJson(response, 200, { removed: true }, headers);
    }
    if (request.method !== "GET") return writeJson(response, 405, { error: "invalidRequest" }, headers);
    const portrait = await campaigns.characterPortrait(session.userId, portraitMatch[1]);
    if (portrait === null) return writeJson(response, 404, { error: "imageNotAvailable" }, headers);
    response.writeHead(200, { ...headers, "Content-Type": portrait.mediaType, "Content-Length": String(portrait.bytes.byteLength), "Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "same-origin" });
    response.end(portrait.bytes);
    return;
  }
  const portraitJob = url.pathname.match(/^\/api\/activity\/characters\/([a-zA-Z0-9_-]{1,128})\/portrait\/(options|candidate|generate|upload|accept|discard)$/);
  if (portraitJob !== null && portraitJob[1] !== undefined) {
    const session = requireSession(request, sessions);
    if (session === null) return writeJson(response, 401, { error: "unauthorized" }, headers);
    const [, characterId, action] = portraitJob;
    if (await campaigns.getCharacter(session.userId, characterId) === null) return writeJson(response, 404, { error: "characterMissing" }, headers);
    if (request.method === "GET" && action === "options") return writeJson(response, 200, { canPaint: campaigns.portraits.canPaint, canUpload: campaigns.portraits.canUpload, hasCandidate: (await campaigns.portraits.candidate(session.userId, characterId)) !== undefined }, headers);
    if (request.method === "GET" && action === "candidate") {
      const candidate = await campaigns.portraits.candidate(session.userId, characterId);
      if (candidate === undefined) return writeJson(response, 404, { error: "imageNotAvailable" }, headers);
      response.writeHead(200, { ...headers, "Content-Type": candidate.image.mediaType, "Content-Length": String(candidate.image.bytes.byteLength), "Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "same-origin" });
      response.end(candidate.image.bytes);
      return;
    }
    if (request.method === "POST" && (action === "generate" || action === "upload")) {
      const style = url.searchParams.get("style") ?? "painterly";
      const note = url.searchParams.get("note") ?? "";
      if (!isPortraitStyle(style) || note.length > maxNoteLength) return writeJson(response, 400, { error: "invalidRequest" }, headers);
      let result;
      if (action === "upload") {
        const length = Number(request.headers["content-length"] ?? 0);
        if (length > maxUploadBytes) return writeJson(response, 413, { error: "portraitTooLarge" }, headers);
        let bytes: Buffer;
        try { bytes = await readBody(request, maxUploadBytes); } catch { return writeJson(response, 413, { error: "portraitTooLarge" }, headers); }
        result = await campaigns.portraits.fromUpload(session.userId, characterId, bytes, style, note);
      } else result = await campaigns.portraits.fromDescription(session.userId, characterId, style, note);
      return result.kind === "ok" ? writeJson(response, 200, { candidate: true }, headers) : writeJson(response, result.reason === "rateLimited" ? 429 : 422, { error: `portrait_${result.reason}`, retryAfterMinutes: result.retryAfterMinutes }, headers);
    }
    if (request.method === "POST" && action === "accept") return writeJson(response, 200, { accepted: await campaigns.portraits.accept(session.userId, characterId) }, headers);
    if (request.method === "POST" && action === "discard") {
      await campaigns.portraits.discard(session.userId, characterId);
      return writeJson(response, 200, { discarded: true }, headers);
    }
  }

  const imageMatch = url.pathname.match(/^\/api\/activity\/games\/([0-9a-f-]{1,64})\/images\/(scenes|characters|encounters)\/([^/]{1,384})$/i);
  if (imageMatch !== null && imageMatch[1] !== undefined && imageMatch[3] !== undefined && request.method === "GET") {
    const session = requireSession(request, sessions);
    if (session === null) return writeJson(response, 401, { error: "unauthorized" }, headers);
    let imageId: string;
    try { imageId = decodeURIComponent(imageMatch[3]); } catch { return writeJson(response, 400, { error: "invalidRequest" }, headers); }
    if (imageId.length === 0 || imageId.length > 128) return writeJson(response, 400, { error: "invalidRequest" }, headers);
    const kind = imageMatch[2] === "scenes" ? "scene" : imageMatch[2] === "encounters" ? "encounter" : "character";
    const image = await campaigns.image({ guildId: session.guildId, campaignId: imageMatch[1] }, session.userId, kind, imageId);
    if (image === null) return writeJson(response, 404, { error: "imageNotAvailable" }, headers);
    // The picture under an address can be repainted, so clients ask again with the tag they hold.
    const etag = `"${createHash("sha1").update(image.bytes).digest("hex")}"`;
    if (request.headers["if-none-match"] === etag) {
      response.writeHead(304, { ...headers, ETag: etag, "Cache-Control": "private, no-store" });
      response.end();
      return;
    }
    response.writeHead(200, { ...headers, "Content-Type": image.mediaType, "Content-Length": String(image.bytes.byteLength), "Cache-Control": "private, no-store", ETag: etag, "Cross-Origin-Resource-Policy": "same-origin" });
    response.end(image.bytes);
    return;
  }

  const tableMatch = url.pathname.match(/^\/api\/activity\/games\/([0-9a-f-]{1,64})\/(table|action)$/i);
  if (tableMatch !== null && tableMatch[1] !== undefined) {
    const session = requireSession(request, sessions);
    if (session === null) return writeJson(response, 401, { error: "unauthorized" }, headers);
    const key: CampaignKey = { guildId: session.guildId, campaignId: tableMatch[1] };
    if (tableMatch[2] === "table" && request.method === "GET") {
      const since = url.searchParams.get("since") ?? undefined;
      const result = await campaigns.snapshot(key, session.userId, since);
      if (result.kind === "refused") return writeJson(response, result.reason === "notFound" ? 404 : 403, { error: result.reason }, headers);
      state.lastOpened.remember(session.guildId, session.userId, key.campaignId);
      if (result.kind === "unchanged") return writeJson(response, 200, { unchanged: true, token: result.token }, headers);
      return writeJson(response, 200, { snapshot: result.value, token: result.token }, headers);
    }
    if (tableMatch[2] === "action" && request.method === "POST") {
      let body: unknown;
      try {
        body = await readJsonBody(request);
      } catch {
        return writeJson(response, 400, { error: "invalidRequest" }, headers);
      }
      const action = await campaigns.act(key, session.userId, body);
      if (action.kind === "refused") return writeJson(response, 409, { error: action.reason }, headers);
      const snapshot = await campaigns.snapshot(key, session.userId);
      if (snapshot.kind === "refused") return writeJson(response, snapshot.reason === "notFound" ? 404 : 403, { error: snapshot.reason }, headers);
      if (snapshot.kind === "unchanged") return writeJson(response, 200, { unchanged: true, token: snapshot.token }, headers);
      return writeJson(response, 200, { snapshot: snapshot.value, token: snapshot.token }, headers);
    }
  }

  const actionMatch = url.pathname.match(/^\/api\/activity\/games\/([0-9a-f-]{1,64})\/(join|request|withdraw)$/i);
  if (actionMatch !== null && actionMatch[1] !== undefined && request.method === "POST") {
    const session = requireSession(request, sessions);
    if (session === null) return writeJson(response, 401, { error: "unauthorized" }, headers);
    const key: CampaignKey = { guildId: session.guildId, campaignId: actionMatch[1] };
    const result = actionMatch[2] === "join"
      ? await campaigns.joinLobby(key, session.userId)
      : actionMatch[2] === "request"
        ? await campaigns.requestJoin(key, session.userId)
        : await campaigns.withdrawJoin(key, session.userId);
    if (result.kind === "refused") return writeJson(response, 409, { error: result.reason }, headers);
    return writeJson(response, 200, { games: await campaigns.listGames(session.guildId, session.userId) }, headers);
  }

}

async function createSession(
  request: IncomingMessage,
  response: ServerResponse,
  headers: Record<string, string>,
  applicationId: string,
  clientSecret: string | null,
  campaigns: ActivityCampaignApi,
  state: ServerState,
): Promise<void> {
  if (clientSecret === null) return writeJson(response, 503, { error: "activityAuthNotConfigured" }, headers);
  let body: unknown;
  try {
    body = await readJsonBody(request);
  } catch {
    return writeJson(response, 400, { error: "invalidRequest" }, headers);
  }
  if (typeof body !== "object" || body === null) return writeJson(response, 400, { error: "invalidRequest" }, headers);
  const { code, guildId, channelId } = body as { code?: unknown; guildId?: unknown; channelId?: unknown };
  if (typeof code !== "string" || code.length < 8 || code.length > 4096 || typeof guildId !== "string" || !/^\d{17,20}$/.test(guildId)) {
    return writeJson(response, 400, { error: "invalidRequest" }, headers);
  }
  if (channelId !== undefined && channelId !== null && (typeof channelId !== "string" || !/^\d{17,20}$/.test(channelId))) {
    return writeJson(response, 400, { error: "invalidRequest" }, headers);
  }

  if (!state.sessions.tryStartExchange()) return writeJson(response, 429, { error: "activityBusy" }, { ...headers, "Retry-After": "60" });
  const tokenResponse = await fetch(`${discordApiBase}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: applicationId,
      client_secret: clientSecret,
      grant_type: "authorization_code",
      code,
    }),
  });
  if (!tokenResponse.ok) return writeJson(response, 401, { error: "discordAuthorizationFailed" }, headers);
  const tokenPayload = await tokenResponse.json() as { access_token?: unknown; expires_in?: unknown };
  if (typeof tokenPayload.access_token !== "string") return writeJson(response, 401, { error: "discordAuthorizationFailed" }, headers);
  const accessToken = tokenPayload.access_token;

  // The current-user endpoint returns the account's chosen Discord locale
  // with the identify scope. The guild-member payload need not include it.
  const currentUserResponse = await fetch(`${discordApiBase}/users/@me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  }).catch(() => null);
  const currentUser = currentUserResponse?.ok
    ? await currentUserResponse.json().catch(() => null) as { id?: unknown; locale?: unknown } | null
    : null;

  // This user-scoped endpoint requires `guilds.members.read`; the returned
  // member identity both proves guild access and avoids a second Discord API call.
  const memberResponse = await fetch(`${discordApiBase}/users/@me/guilds/${guildId}/member`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!memberResponse.ok) return writeJson(response, 403, { error: "notInLaunchGuild" }, headers);
  const member = await memberResponse.json() as { user?: { id?: unknown; username?: unknown; global_name?: unknown } };
  const user = member.user;
  if (user === undefined || typeof user.id !== "string" || !/^\d{17,20}$/.test(user.id)) {
    return writeJson(response, 401, { error: "discordIdentityFailed" }, headers);
  }
  const locale = currentUser?.id === user.id && typeof currentUser.locale === "string" ? currentUser.locale : null;

  const displayName = typeof user.global_name === "string" && user.global_name.length > 0
    ? user.global_name
    : typeof user.username === "string" ? user.username : "Adventurer";
  const channelGame = typeof channelId === "string" ? await campaigns.gameForChannel(guildId, user.id, channelId) : null;
  // Failing that, the game this player last had open, if they are still in it.
  const remembered = state.lastOpened.get(guildId, user.id);
  const launchGame = channelGame ?? (remembered === undefined ? null : (await campaigns.listGames(guildId, user.id)).find((game) => game.campaignId === remembered && (game.action === "resume" || game.action === "continue")) ?? null);
  const created = state.sessions.create({
    userId: user.id,
    guildId,
    username: typeof user.username === "string" ? user.username : displayName,
    displayName,
    launchCampaignId: launchGame?.campaignId ?? null,
  });
  if (created === null) return writeJson(response, 429, { error: "activityBusy" }, { ...headers, "Retry-After": "60" });
  const sessionToken = created.token;
  writeJson(response, 200, {
    access_token: accessToken,
    session_token: sessionToken,
    user: { id: user.id, username: typeof user.username === "string" ? user.username : displayName, displayName },
    locale,
    launchCampaignId: launchGame?.campaignId ?? null,
  }, headers);
}

function requireSession(request: IncomingMessage, sessions: ActivitySessionStore): ActivitySession | null {
  const authorization = request.headers.authorization;
  if (authorization === undefined || !authorization.startsWith("Bearer ")) return null;
  return sessions.get(authorization.slice("Bearer ".length));
}

