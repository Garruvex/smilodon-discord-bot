import { DiscordAPIError, REST } from "discord.js";
import { DiscordMessageGateway } from "../../../../src/infrastructure/discord/campaign/campaign-message-gateway.js";
import type { CampaignIssue } from "../../../../src/application/campaign/ports/campaign-record.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CampaignIssues } from "../../../../src/application/campaign/campaign-issues.js";
import { organizerNotice } from "../../../../src/infrastructure/discord/campaign/issue-notifier.js";
import { observePanelResponse, PanelDraw } from "../../../../src/infrastructure/discord/campaign/panel-diagnostics.js";
import type { CampaignKey } from "../../../../src/application/campaign/ports/campaign-store.js";
import { enSrd51Glossary } from "../../../../src/application/i18n/campaign/glossary/en/srd-5.1.js";
import { zhTwSrd51Glossary } from "../../../../src/application/i18n/campaign/glossary/zh-TW/srd-5.1.js";
import { CampaignCardService } from "../../../../src/infrastructure/discord/campaign/campaign-card-service.js";
import { starterAdventureId } from "../../../../src/infrastructure/campaign/starter-adventures.js";
import { guildId, quiet, rig, starter, tellOpening, type Rig } from "../../../application/campaign/campaign-rig.js";
import { flatten } from "./card-helpers.js";
import { FakeMessages, type Sent } from "./fake-messages.js";
import { FakeResources } from "./fake-resources.js";

const party = "chan-party";
const adventure = "chan-adventure";
const hub = "chan-hub";

async function lobby(r: Rig, language: "en" | "zh-TW" = "en"): Promise<CampaignKey> {
  const created = await r.service.create({
    guildId,
    organizerId: "u-org",
    name: "Moonlit Ruins",
    language,
    adventureId: starterAdventureId,
    pacing: { preset: "live" },
  });
  if (created.kind !== "ok") throw new Error("create");
  const { key } = created.value;
  await r.store.transaction(async (tx) => {
    const stored = await tx.loadRecord(key);
    if (stored === undefined) throw new Error("record");
    await tx.saveRecord({ ...stored.record, channels: { ...stored.record.channels, partyPostId: party, adventurePostId: adventure } }, stored.revision);
    await tx.saveGuildSettings({ guildId, categoryId: null, hubChannelId: hub, hubCard: null });
  });
  return key;
}

function serviceFor(r: Rig, messages: FakeMessages, extra: { now?: () => number; retryDelaysMs?: readonly number[]; issues?: CampaignIssues; logger?: typeof quiet } = {}): CampaignCardService {
  return new CampaignCardService({
    ...extra,
    unitOfWork: r.store,
    rulesets: r.rulesets,
    adventures: r.adventures,
    messages,
    glossaries: { en: enSrd51Glossary, "zh-TW": zhTwSrd51Glossary },
    logger: extra.logger ?? quiet,
  });
}

const heroes = starter.en.heroes.map((hero) => hero.id);
const firstHero = heroes[0] ?? "";

function only(messages: readonly Sent[]): Sent {
  const message = messages[0];
  if (message === undefined) throw new Error("No message.");
  return message;
}

describe("the card service", () => {
  it("bounds the redraw summary and ignores invalid error metadata", async () => {
    const events: object[] = [];
    const draw = new PanelDraw({ ...quiet, warn: (fields): void => { events.push(fields); } }, { guildId, campaignId: "SECRET" }, "startup", true, 0);
    const invalid = Object.assign(new Error("SECRET"), { code: "SECRET", status: 999, retryAfter: Infinity, url: "https://SECRET" });
    for (let i = 0; i < 40; i++) await draw.attempt("party", "exists", () => Promise.reject(invalid)).catch(() => undefined);
    draw.finish(40);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ omitted: 8, trigger: "startup" });
    expect(JSON.stringify(events)).not.toMatch(/SECRET|discordCode|httpStatus|retryAfterMs/);
  });

  it.each([false, true])("tracks a partial redraw and warning without changing retries (throwing sink %s)", async (throws) => {
    const r = rig();
    const messages = new FakeMessages();
    const key = await lobby(r);
    for (const [index, user] of ["u-org", "u-second"].entries()) {
      await r.service.join(key, user);
      await r.service.chooseHero(key, user, heroes[index] ?? "");
    }
    await r.service.start(key, "u-org");
    await tellOpening(r, key);
    const events: object[] = [];
    const log = (fields: object, message: string): void => {
      events.push({ ...fields, message });
      if (throws) throw new Error("sink unavailable");
    };
    const issues = new CampaignIssues({ unitOfWork: r.store, clock: r.clock, notify: organizerNotice(messages) });
    const cards = serviceFor(r, messages, { retryDelaysMs: [3000], issues, logger: { info: log, warn: log, error: log } });
    const secret = Object.assign(new Error("https://discord.invalid/webhooks/SECRET"), {
      status: 429, code: 20028, requestBody: { json: { content: "SECRET" } }, url: "https://invalid/SECRET", rawError: { retry_after: 1.5 },
    });
    const send = messages.send.bind(messages);
    messages.send = async (channel, payload): Promise<string> => {
      await Promise.resolve();
      if (channel === party && messages.live(party).length === 2) {
        observePanelResponse(429, 3);
        throw secret;
      }
      observePanelResponse(200, channel === adventure ? 1 : 0);
      return send(channel, payload);
    };
    const post = messages.post.bind(messages);
    messages.post = async (...args): Promise<string> => {
      if (args[0] === party) throw secret;
      return post(...args);
    };
    vi.useFakeTimers();
    try {
      await cards.reconcileAll();
      expect(messages.live(party)).toHaveLength(2);
      expect(messages.live(adventure)).toHaveLength(1);
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({ operation: "warning", panel: "party", outcome: "failed" }),
        expect.objectContaining({ operation: "warning", issueCode: "cardsFailed", panel: "adventure", outcome: "ok" }),
        expect.objectContaining({ trigger: "reconcile", verify: true, failed: 1, retryDelayMs: 3000, attempts: expect.arrayContaining([
          expect.objectContaining({ panel: "hero:2", outcome: "failed", httpStatus: 429, discordCode: 20028, retryAfterMs: 1500, maxRetries: 3 }),
          expect.objectContaining({ panel: "hero:1", outcome: "ok", maxRetries: 0 }),
          expect.objectContaining({ panel: "adventure", maxRetries: 1 }),
        ]) as unknown }),
      ]));
      await cards.sync(key);
      expect(messages.posts).toHaveLength(1);
      expect(events.filter((e) => "operation" in e)).toHaveLength(2);
      messages.send = send;
      await vi.advanceTimersByTimeAsync(3000);
      expect(messages.live(party)).toHaveLength(3);
      expect((await r.service.get(key))?.record.issues).toEqual([]);
      expect(events.at(-1)).toMatchObject({ trigger: "retry", retry: 1, recovered: true, failed: 0, parentRedrawId: (events[0] as { redrawId: number }).redrawId });
      expect(JSON.stringify(events)).not.toMatch(/SECRET|requestBody|webhooks|Moonlit Ruins|u-org/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes actionable adventure controls while the party channel is waiting", async () => {
    const r = rig();
    const messages = new FakeMessages();
    const cards = serviceFor(r, messages);
    const key = await lobby(r);
    await r.service.join(key, "u-org");
    await r.service.chooseHero(key, "u-org", firstHero);
    await r.service.start(key, "u-org");
    await tellOpening(r, key);
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const send = messages.send.bind(messages);
    messages.send = async (channelId, payload): Promise<string> => {
      if (channelId === party) await waiting;
      return send(channelId, payload);
    };
    const sync = cards.sync(key);
    try {
      for (let attempt = 0; attempt < 30 && (await r.service.get(key))?.record.cards.adventure === undefined; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(messages.live(party)).toHaveLength(0);
      const reference = (await r.service.get(key))?.record.cards.adventure;
      expect(reference?.messageId).toBe(messages.live(adventure)[0]?.messageId);
      expect(reference).toBeDefined();
    } finally {
      release();
      await sync;
    }
  });

  it("draws the lobby card once and leaves an unchanged card alone", async () => {
    const r = rig();
    const messages = new FakeMessages();
    const cards = serviceFor(r, messages);
    const key = await lobby(r);
    await cards.sync(key);
    expect(messages.live(party)).toHaveLength(1);
    expect(flatten(only(messages.live(party)).payload).text).toContain("Moonlit Ruins — Lobby");
    expect(messages.pinned).toContain("m1");
    const sentBefore = messages.sent.length;
    await cards.sync(key);
    expect(messages.sent).toHaveLength(sentBefore);
    expect(messages.edits).toEqual([]);
  });

  it("edits the lobby card in place when someone joins, and saves the reference", async () => {
    const r = rig();
    const messages = new FakeMessages();
    const cards = serviceFor(r, messages);
    const key = await lobby(r);
    await cards.sync(key);
    await r.service.join(key, "u-org");
    await cards.sync(key);
    expect(messages.edits).toContain("m1");
    expect(flatten(only(messages.live(party)).payload).text).toContain("Choosing a hero");
    const record = (await r.service.get(key))?.record;
    expect(record?.cards.lobby).toMatchObject({ channelId: party, messageId: "m1" });
    expect(record !== undefined && CampaignCardService.isCurrent(record, "lobby", "m1")).toBe(true);
    expect(record !== undefined && CampaignCardService.isCurrent(record, "lobby", "old")).toBe(false);
  });

  it("turns the lobby card into the campaign card in place when the adventure starts", async () => {
    const r = rig();
    const messages = new FakeMessages();
    const cards = serviceFor(r, messages);
    const key = await lobby(r);
    await r.service.join(key, "u-org");
    await r.service.chooseHero(key, "u-org", firstHero);
    await cards.sync(key);
    await r.service.start(key, "u-org");
    await tellOpening(r, key);
    await cards.sync(key);

    const partyMessages = messages.live(party);
    expect(only(partyMessages).messageId).toBe("m1");
    expect(flatten(only(partyMessages).payload).text).toContain("Party");
    expect(partyMessages).toHaveLength(2);
    expect(flatten(partyMessages[1]?.payload ?? only(partyMessages).payload).text).toContain(starter.en.heroes[0]?.name ?? "");
    expect(messages.live(adventure)).toHaveLength(1);
    expect(flatten(only(messages.live(adventure)).payload).text).toContain("Round 1");
    const record = (await r.service.get(key))?.record;
    expect(Object.keys(record?.cards ?? {}).sort()).toEqual(["adventure", `hero:${firstHero}`, "hub", "party"]);
  });

  it("replaces the adventure panel at the next round and retires the old one", async () => {
    const r = rig();
    const messages = new FakeMessages();
    const cards = serviceFor(r, messages);
    const key = await lobby(r);
    await r.service.join(key, "u-org");
    await r.service.chooseHero(key, "u-org", firstHero);
    await r.service.start(key, "u-org");
    await tellOpening(r, key);
    await cards.sync(key);
    const first = only(messages.live(adventure));
    r.plannerScript.push({ roundNumber: 1, actions: [{ characterId: firstHero, resolution: { kind: "automatic", reason: "Simple." } }] });
    await r.bus.execute(key, { kind: "submitAction", characterId: firstHero, text: "I look." }, { commandId: "a", actor: { kind: "user", userId: "u-org" } });
    // Same round: edited in place.
    await cards.sync(key);
    expect(messages.live(adventure).map((message) => message.messageId)).toEqual([first.messageId]);
    const runtime = r.runtime();
    await runtime.runOnce();
    await runtime.runOnce();
    await cards.sync(key);
    const live = messages.live(adventure);
    expect(live).toHaveLength(1);
    expect(only(live).messageId).not.toBe(first.messageId);
    expect(first.removed).toBe(true);
    expect(flatten(only(live).payload).text).toContain("Round 2");
  });

  it("replaces a card someone deleted, without duplicating the others", async () => {
    const r = rig();
    const messages = new FakeMessages();
    const cards = serviceFor(r, messages);
    const key = await lobby(r);
    await cards.sync(key);
    messages.deleted.add("m1");
    await r.service.join(key, "u-org");
    await cards.sync(key);
    expect(messages.live(party)).toHaveLength(1);
    expect(only(messages.live(party)).messageId).not.toBe("m1");
    expect((await r.service.get(key))?.record.cards.lobby?.messageId).toBe(only(messages.live(party)).messageId);
  });

  it("survives a failed send, saves nothing for it, and draws it on the next sync", async () => {
    const r = rig();
    const messages = new FakeMessages();
    let now = 0;
    const cards = serviceFor(r, messages, { now: () => now });
    const key = await lobby(r);
    messages.failSends = 1;
    await cards.sync(key);
    // Nothing was saved for the card that failed to draw.
    expect(Object.keys((await r.service.get(key))?.record.cards ?? {})).not.toContain("lobby");
    // A failing card is left alone for a little while, then drawn.
    now += 60_000;
    await cards.sync(key);
    expect(messages.live(party)).toHaveLength(1);
  });

  it("coalesces a burst of refresh requests, and ignores a campaign that does not exist", async () => {
    const r = rig();
    const messages = new FakeMessages();
    const cards = serviceFor(r, messages);
    const key = await lobby(r);
    for (let index = 0; index < 20; index += 1) cards.refresh(key);
    await cards.sync(key);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(messages.live(party)).toHaveLength(1);
    expect(() => cards.refresh({ guildId, campaignId: "missing" })).not.toThrow();
  });

  it("repairs a missed state refresh on the next reconciliation without editing unchanged cards", async () => {
    const r = rig();
    const messages = new FakeMessages();
    const cards = serviceFor(r, messages);
    const key = await lobby(r);
    await cards.sync(key);
    const editsBefore = messages.edits.length;
    const revisionBefore = (await r.service.get(key))?.revision;

    await cards.reconcileAll();
    expect(messages.edits).toHaveLength(editsBefore);
    expect((await r.service.get(key))?.revision).toBe(revisionBefore);

    await r.service.join(key, "u-org");
    await cards.reconcileAll();
    expect(flatten(only(messages.live(party)).payload).text).toContain("Choosing a hero");
    // The party card and the hub's player count both reflect the join.
    expect(messages.edits).toHaveLength(editsBefore + 2);
  });

  it("redraws a deleted card when Discord's deletion event was missed", async () => {
    const r = rig();
    const messages = new FakeMessages();
    const cards = serviceFor(r, messages);
    const key = await lobby(r);
    await cards.sync(key);
    const old = only(messages.live(party)).messageId;
    messages.deleted.add(old);

    await cards.reconcileAll();

    expect(messages.live(party)).toHaveLength(1);
    expect(only(messages.live(party)).messageId).not.toBe(old);
    expect((await r.service.get(key))?.record.cards.lobby?.messageId).toBe(only(messages.live(party)).messageId);
  });

  describe("the hub", () => {
    const texts = (messages: readonly Sent[]): string[] => messages.map((message) => flatten(message.payload).text);

    async function twoGames(r: Rig, messages: FakeMessages): Promise<{ cards: CampaignCardService; first: CampaignKey; second: CampaignKey }> {
      const cards = serviceFor(r, messages);
      const first = await lobby(r);
      const created = await r.service.create({ guildId, organizerId: "u-org", name: "Second Game", language: "en", adventureId: starterAdventureId, pacing: { preset: "live" } });
      if (created.kind !== "ok") throw new Error("create");
      const second = created.value.key;
      await r.store.transaction(async (tx) => {
        const stored = await tx.loadRecord(second);
        if (stored === undefined) throw new Error("record");
        await tx.saveRecord({ ...stored.record, channels: { ...stored.record.channels, partyPostId: "chan-party-2", adventurePostId: "chan-adventure-2" } }, stored.revision);
      });
      await cards.sync(first);
      await cards.sync(second);
      return { cards, first, second };
    }

    it("posts a pinned control message first, then one message per game, each edited in place", async () => {
      const r = rig();
      const messages = new FakeMessages();
      const { cards, first } = await twoGames(r, messages);
      const live = messages.live(hub);
      expect(live).toHaveLength(3);
      const [control, one, two] = live;
      expect(flatten(control!.payload).buttons.map((button) => button.label)).toEqual(["Create game", "How it works", "My Characters", "New character", "Import character", "Upload adventure", "Write an adventure", "Manage adventures"]);
      expect(flatten(control!.payload).buttons.map((button) => button.id)).toEqual(["dndhub:create", "dndhub:help", "dndhub:characters", "dndhub:newCharacter", "dndhub:importOpen", "dndhub:uploadOpen", "dndhub:authorOpen", "dndhub:adventuresOpen"]);
      expect(messages.pinned).toContain(control!.messageId);
      expect(flatten(one!.payload).text).toContain("Moonlit Ruins");
      expect(flatten(one!.payload).text).toContain("Lobby · 0 / 3 players");
      expect(flatten(one!.payload).text).toContain(`<#${party}>`);
      expect(flatten(two!.payload).text).toContain("Second Game");
      expect(flatten(one!.payload).buttons.map((button) => button.id)).toEqual([`dndhub:manage:${first.campaignId}`]);

      await r.service.join(first, "u-org");
      await cards.sync(first);
      expect(messages.live(hub).map((message) => message.messageId)).toEqual(live.map((message) => message.messageId));
      expect(flatten(messages.live(hub)[1]!.payload).text).toContain("1 / 3 players");
      expect((await r.store.transaction((tx) => tx.loadGuildSettings(guildId)))?.hubCard?.messageId).toBe(control!.messageId);
      expect((await r.service.get(first))?.record.cards.hub?.messageId).toBe(one!.messageId);
    });

    it("takes a finished game's message off the hub", async () => {
      const r = rig();
      const messages = new FakeMessages();
      const { cards, first } = await twoGames(r, messages);
      await r.service.end(first);
      await cards.sync(first);
      expect(texts(messages.live(hub)).some((text) => text.includes("Moonlit Ruins"))).toBe(false);
      expect(texts(messages.live(hub)).some((text) => text.includes("Second Game"))).toBe(true);
      expect((await r.service.get(first))?.record.cards.hub).toBeUndefined();
    });

    it("draws the control and the games again, in order, when the control message is deleted", async () => {
      const r = rig();
      const messages = new FakeMessages();
      const { cards } = await twoGames(r, messages);
      const control = messages.live(hub)[0]!;
      messages.deleted.add(control.messageId);
      await cards.handleMessagesDeleted(guildId, hub, [control.messageId]);
      const live = messages.live(hub);
      expect(live).toHaveLength(3);
      expect(flatten(live[0]!.payload).buttons.map((button) => button.label)).toContain("Create game");
      expect(texts(live.slice(1))).toEqual([expect.stringContaining("Moonlit Ruins"), expect.stringContaining("Second Game")]);
      expect(live[0]!.messageId).not.toBe(control.messageId);
      expect(messages.pinned).toContain(live[0]!.messageId);
    });

    it("draws a game's hub message again when only that message is deleted", async () => {
      const r = rig();
      const messages = new FakeMessages();
      const { cards, first } = await twoGames(r, messages);
      const gone = messages.live(hub)[1]!;
      messages.deleted.add(gone.messageId);
      await cards.handleMessagesDeleted(guildId, hub, [gone.messageId]);
      expect(messages.live(hub)).toHaveLength(3);
      expect(texts(messages.live(hub)).filter((text) => text.includes("Moonlit Ruins"))).toHaveLength(1);
      expect((await r.service.get(first))?.record.cards.hub?.messageId).not.toBe(gone.messageId);
    });

    it("draws a deleted game card again and ignores messages it deleted itself", async () => {
      const r = rig();
      const messages = new FakeMessages();
      const { cards, first } = await twoGames(r, messages);
      const lobbyCard = (await r.service.get(first))?.record.cards.lobby;
      if (lobbyCard === undefined) throw new Error("lobby card");
      messages.deleted.add(lobbyCard.messageId);
      await cards.handleMessagesDeleted(guildId, party, [lobbyCard.messageId]);
      await cards.sync(first);
      expect(messages.live(party)).toHaveLength(1);
      expect(messages.live(party)[0]!.messageId).not.toBe(lobbyCard.messageId);

      // The card the bot replaced is not a player deleting something.
      const before = messages.sent.length;
      const replaced = messages.sent.find((message) => message.removed);
      if (replaced !== undefined) await cards.handleMessagesDeleted(guildId, replaced.channelId, [replaced.messageId]);
      await cards.sync(first);
      expect(messages.sent.length).toBe(before);
    });

    it("checks each card against Discord on a repair and at startup, and draws a missing one", async () => {
      const r = rig();
      const messages = new FakeMessages();
      const { cards, first } = await twoGames(r, messages);
      const lobbyCard = (await r.service.get(first))?.record.cards.lobby;
      const hubCard = (await r.service.get(first))?.record.cards.hub;
      if (lobbyCard === undefined || hubCard === undefined) throw new Error("cards");
      // Deleted while nobody was listening: the content is unchanged, so a plain sync does not notice.
      messages.deleted.add(lobbyCard.messageId);
      messages.deleted.add(hubCard.messageId);
      await cards.sync(first);
      expect(messages.live(party)).toHaveLength(0);

      const editsBefore = messages.edits.length;
      await cards.recoverAll();
      expect(messages.live(party)).toHaveLength(1);
      expect(texts(messages.live(hub)).filter((text) => text.includes("Moonlit Ruins"))).toHaveLength(1);
      // Recovery checks for missing messages without PATCHing every live card.
      expect(messages.edits).toHaveLength(editsBefore);
    });
  });
});

describe("the Games post's status tag", () => {
  it("follows the campaign's lifecycle, and a pause even though that isn't its own lifecycle value", async () => {
    const r = rig();
    const resources = new FakeResources();
    const forumId = await resources.createForum(guildId, { name: "public-games", topic: "", parentId: null, tags: ["Recruiting", "Active", "Paused", "Completed"], viewerRoleId: null });
    const key = await lobby(r);
    const post = await resources.createForumPost({ forumId, name: "Moonlit Ruins", content: "Moonlit Ruins", marker: "m" });
    await r.store.transaction(async (tx) => {
      const stored = await tx.loadRecord(key);
      const settings = await tx.loadGuildSettings(guildId);
      if (stored === undefined || settings === undefined) throw new Error("record");
      await tx.saveRecord({ ...stored.record, channels: { ...stored.record.channels, adventurePostId: post.postId } }, stored.revision);
      await tx.saveGuildSettings({ ...settings, publicGamesForumId: forumId });
    });
    const messages = new FakeMessages();
    const cards = new CampaignCardService({ unitOfWork: r.store, rulesets: r.rulesets, adventures: r.adventures, messages, glossaries: { en: enSrd51Glossary, "zh-TW": zhTwSrd51Glossary }, logger: quiet, resources });
    const tagOf = (): string | null | undefined => resources.forumPosts.find((candidate) => candidate.id === post.postId)?.tag;

    await cards.sync(key);
    expect(tagOf()).toBe("Recruiting");

    await r.service.join(key, "u-org");
    await r.service.chooseHero(key, "u-org", firstHero);
    await r.service.start(key, "u-org");
    await cards.sync(key);
    expect(tagOf()).toBe("Active");

    await r.bus.execute(key, { kind: "pauseCampaign", reason: "organizer" }, { commandId: "p", actor: { kind: "user", userId: "u-org" } });
    await cards.sync(key);
    expect(tagOf()).toBe("Paused");

    await r.service.end(key);
    await cards.sync(key);
    expect(tagOf()).toBe("Completed");
  });

  it("does nothing when the service is built without a resource gateway", async () => {
    const r = rig();
    const key = await lobby(r);
    const messages = new FakeMessages();
    const cards = serviceFor(r, messages);
    await expect(cards.sync(key)).resolves.toBeUndefined();
  });

  it("draws a card again by itself after an edit timed out, without waiting for a click", async () => {
    const r = rig();
    const messages = new FakeMessages();
    const cards = serviceFor(r, messages, { retryDelaysMs: [5, 5, 5] });
    const key = await lobby(r);
    await cards.sync(key);
    await r.service.join(key, "u-org");
    // Discord holds the edit until the client gives up, twice.
    messages.failEdits = 2;
    await cards.sync(key);
    const stale = flatten(only(messages.live(party)).payload).text;
    expect(messages.edits).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(messages.edits.length).toBeGreaterThan(0);
    expect(flatten(only(messages.live(party)).payload).text).not.toBe(stale);
    expect(flatten(only(messages.live(party)).payload).text).toContain("u-org");
  });
});

describe("Discord panel verification", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  async function setup(twoHeroes = false): Promise<{
    r: Rig; issues: CampaignIssues;
    cards: CampaignCardService; create: () => CampaignCardService; key: CampaignKey; messages: FakeMessages;
    events: object[]; partyId: string; adventureId: string; errors: Map<string, Error>; calls: string[];
    currentIssues: () => Promise<readonly CampaignIssue[]>;
  }> {
    const r = rig();
    const messages = new FakeMessages();
    const key = await lobby(r, "zh-TW");
    await r.service.join(key, "u-org");
    await r.service.chooseHero(key, "u-org", twoHeroes ? "c-borin" : firstHero);
    if (twoHeroes) {
      await r.service.join(key, "u-two");
      await r.service.chooseHero(key, "u-two", "c-mira");
    }
    await r.service.start(key, "u-org");
    await tellOpening(r, key);
    const events: object[] = [];
    const log = (fields: object, message: string): void => { events.push({ ...fields, message }); };
    const issues = new CampaignIssues({ unitOfWork: r.store, clock: r.clock, notify: organizerNotice(messages) });
    const create = (): CampaignCardService => serviceFor(r, messages, { issues, logger: { info: log, warn: log, error: log } });
    const cards = create();
    await cards.sync(key);
    const record = (await r.service.get(key))!.record;
    const partyId = record.cards.party!.messageId;
    const adventureId = record.cards.adventure!.messageId;
    const errors = new Map<string, Error>();
    const exists = messages.exists.bind(messages);
    const calls: string[] = [];
    messages.exists = async (channel, id): Promise<boolean> => {
      calls.push(id);
      const error = errors.get(id);
      if (error) throw error;
      observePanelResponse(200, 0);
      return exists(channel, id);
    };
    const currentIssues = async (): Promise<readonly CampaignIssue[]> => (await r.service.get(key))?.record.issues ?? [];
    return { r, issues, cards, create, key, messages, events, partyId, adventureId, errors, calls, currentIssues };
  }

  it.each([false, true])("retires a failed lobby on start and allows exactly one new warning (restart %s)", async (restart) => {
    const r = rig();
    const key = await lobby(r);
    const messages = new FakeMessages();
    const issues = new CampaignIssues({ unitOfWork: r.store, clock: r.clock, notify: organizerNotice(messages) });
    let cards = serviceFor(r, messages, { issues });
    await cards.sync(key);
    const exists = messages.exists.bind(messages);
    messages.exists = (channel, id): Promise<boolean> => channel === party
      ? Promise.reject(new Error("unavailable")) : exists(channel, id);
    await cards.reconcileAll();
    await vi.advanceTimersByTimeAsync(11_000);
    expect((await r.service.get(key))?.record.issues).toMatchObject([{ detail: "lobby", notified: true }]);
    await r.service.join(key, "u-org");
    await r.service.chooseHero(key, "u-org", firstHero);
    await r.service.start(key, "u-org");
    await tellOpening(r, key);
    if (restart) cards = serviceFor(r, messages, { issues });
    await cards.sync(key);
    expect((await r.service.get(key))?.record.cards.lobby).toBeUndefined();
    expect((await r.service.get(key))?.record.issues).toEqual([]);
    await cards.reconcileAll();
    await vi.advanceTimersByTimeAsync(11_000);
    await cards.reconcileAll();
    expect(messages.posts).toHaveLength(2);
  });

  async function trade(): Promise<Awaited<ReturnType<typeof setup>> & { decline: () => Promise<void> }> {
    const t = await setup(true);
    const { r, key } = t;
    await r.bus.execute(key, { kind: "offerItem", fromCharacterId: "c-borin", toCharacterId: "c-mira", give: "item:longsword", want: null },
      { commandId: "give", actor: { kind: "user", userId: "u-org" } });
    const decline = async (): Promise<void> => {
      await r.bus.execute(key, { kind: "respondToOffer", offerId: "offer:1", accept: false },
        { commandId: "decline", actor: { kind: "user", userId: "u-two" } });
    };
    return { ...t, decline };
  }

  it("resolves an answered offer even without a saved message and cancels the pending write retry", async () => {
    const { cards, messages, key, decline, currentIssues, errors, adventureId } = await trade();
    const send = messages.send.bind(messages);
    messages.send = (channel, payload): Promise<string> => channel === party
      ? Promise.reject(new Error("unavailable")) : send(channel, payload);
    await cards.sync(key);
    expect(await currentIssues()).toMatchObject([{ code: "cardsFailed", detail: "offer:1", notified: true }]);
    expect(vi.getTimerCount()).toBe(1);
    await decline();
    await cards.sync(key);
    expect(await currentIssues()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    errors.set(adventureId, new Error("unavailable"));
    await cards.reconcileAll();
    await vi.advanceTimersByTimeAsync(11_000);
    await cards.reconcileAll();
    expect(messages.posts).toHaveLength(2);
  });

  it.each([false, true])("drops only the answered offer, retaining the unchecked adventure (restart %s)", async (restart) => {
    const { r, cards, create, messages, key, decline, errors, adventureId, calls, currentIssues } = await trade();
    await cards.sync(key);
    const offerId = (await r.service.get(key))!.record.cards["offer:1"]!.messageId;
    errors.set(offerId, new Error("unavailable"));
    errors.set(adventureId, new Error("unavailable"));
    await cards.reconcileAll();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(await currentIssues()).toMatchObject([{ detail: "adventure, offer:1", notified: true }]);
    await decline();
    const next = restart ? create() : cards;
    calls.length = 0;
    await next.sync(key);
    expect(calls).not.toContain(adventureId);
    expect(await currentIssues()).toMatchObject([{ detail: "adventure", notified: true }]);
    expect(messages.posts).toHaveLength(1);
    errors.clear();
    await next.reconcileAll();
    expect(await currentIssues()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains an open unrenderable offer across a restart and a separate persistent failure", async () => {
    const { r, key, cards, create, issues, currentIssues, errors, adventureId, messages } = await trade();
    await cards.sync(key);
    const offer = (await r.service.get(key))!.record.cards["offer:1"]!;
    await issues.raise(key, "cardsFailed", "offer:1, reaction");
    await r.store.transaction(async (tx) => {
      const { record, revision } = (await tx.loadRecord(key))!;
      await tx.saveRecord({ ...record, channels: { ...record.channels, partyPostId: null } }, revision);
    });
    const next = create();
    await next.sync(key);
    expect((await r.service.get(key))?.record.cards["offer:1"]).toEqual(offer);
    expect(await currentIssues()).toMatchObject([{ detail: "offer:1", notified: true }]);
    errors.set(adventureId, new Error("unavailable"));
    await next.reconcileAll();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(await currentIssues()).toMatchObject([{ detail: "adventure, offer:1", notified: true }]);
    expect(messages.posts).toHaveLength(1);
    errors.clear();
    await next.reconcileAll();
    expect(await currentIssues()).toMatchObject([{ detail: "offer:1", notified: true }]);
  });

  it("cancels the unanswered retry once a saved offer is declined without dropping the sibling retry", async () => {
    const { r, cards, key, errors, calls, decline, adventureId, messages } = await trade();
    await cards.sync(key);
    const offerId = (await r.service.get(key))!.record.cards["offer:1"]!.messageId;
    errors.set(offerId, new Error("unavailable"));
    errors.set(adventureId, new Error("unavailable"));
    await cards.reconcileAll();
    await decline();
    calls.length = 0;
    await cards.sync(key);
    expect((await r.service.get(key))?.record.cards["offer:1"]).toBeUndefined();
    expect(vi.getTimerCount()).toBe(1);
    errors.clear();
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toEqual([adventureId]);
    expect(vi.getTimerCount()).toBe(0);
    expect(messages.posts).toHaveLength(0);
  });

  it("cleans persisted retired prompts on restart without clearing unrelated issues", async () => {
    const { issues, create, key, currentIssues } = await setup();
    await issues.raise(key, "cardsFailed", "offer:9, reaction, smite, opportunity, lobby");
    await issues.raise(key, "permissions", "role");
    await issues.raise(key, "deliveryFailed", "reaction");
    const next = create();
    await next.sync(key);
    expect(await currentIssues()).toMatchObject([{ code: "permissions" }, { code: "deliveryFailed" }]);
    await next.sync(key, true);
    expect(await currentIssues()).toMatchObject([{ code: "permissions", detail: "role" }, { code: "deliveryFailed" }]);
  });

  it("forces another GET through the Discord adapter after a transport failure, with no replacement POST", async () => {
    const { cards, partyId, messages, events } = await setup();
    let requests = 0;
    const rest = new REST({
      retries: 0,
      makeRequest: (_url, init): Promise<Response> => {
        expect(init.method).toBe("GET");
        if (++requests === 1) return Promise.reject(new Error("no response"));
        return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
      },
    }).setToken("offline");
    rest.on("response", (request, response) => observePanelResponse(response.status, request.retries));
    const channel = {
      isTextBased: (): boolean => true,
      isDMBased: (): boolean => false,
      messages: { fetch: ({ message, force }: { message: string; force: boolean }): Promise<unknown> => {
        expect({ message, force }).toEqual({ message: partyId, force: true });
        return rest.get("/channels/111111111111111111/messages/222222222222222222");
      } },
    };
    const gateway = new DiscordMessageGateway({ channels: { fetch: () => Promise.resolve(channel) } } as never);
    const exists = messages.exists.bind(messages);
    messages.exists = (id, message): Promise<boolean> => message === partyId ? gateway.exists(id, message) : exists(id, message);
    const sent = messages.sent.length;
    await cards.reconcileAll();
    expect(requests).toBe(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(requests).toBe(2);
    expect(events.at(-1)).toMatchObject({ recovered: true, attempts: [{ panel: "party", operation: "exists", lastStatus: 200 }] });
    expect(messages.sent).toHaveLength(sent);
    expect(messages.posts).toHaveLength(0);
  });

  it("does not let early verification exhaust retries or launch a stale timer after recovery", async () => {
    const { cards, key, messages, partyId, calls, errors } = await setup();
    errors.set(partyId, new Error("unavailable"));
    await cards.reconcileAll();
    await Promise.all([cards.sync(key, true), cards.sync(key, true)]);
    expect(messages.posts).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(1);
    errors.clear();
    await cards.sync(key, true);
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("replays Dec 24 with two no-response checks and a real targeted retry despite concurrent refreshes", async () => {
    const { cards, key, messages, events, partyId, adventureId, errors, calls, currentIssues } = await setup();
    const sent = messages.sent.length;
    for (const id of [partyId, adventureId]) errors.set(id, new Error("unavailable"));
    await cards.reconcileAll();
    expect(events.at(-1)).toMatchObject({ trigger: "reconcile", failed: 2, pendingChecks: 2, retryDelayMs: 3000, issuesRaised: 0 });
    expect(calls).toContain(partyId);
    expect(calls).toContain(adventureId);
    calls.length = 0;
    cards.refresh(key);
    cards.refresh(key);
    await vi.advanceTimersByTimeAsync(2999);
    await cards.sync(key);
    expect(calls).toEqual([]);
    expect(messages.posts).toEqual([]);
    expect(await currentIssues()).toEqual([]);
    errors.clear();
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.sort()).toEqual([partyId, adventureId].sort());
    expect(events.at(-1)).toMatchObject({ trigger: "retry", retry: 1, recovered: true, pendingChecks: 0, targetedChecks: 2, attempts: [
      { operation: "exists", outcome: "ok", lastStatus: 200 },
      { operation: "exists", outcome: "ok", lastStatus: 200 },
    ] });
    expect(messages.sent).toHaveLength(sent);
    expect(messages.posts).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("warns only after two delayed rechecks, keeps the remaining panel unresolved across cache hits and allows a later recurrence", async () => {
    const { cards, create, key, messages, partyId, adventureId, errors, calls, currentIssues } = await setup();
    errors.set(partyId, Object.assign(new Error("unavailable"), { status: 503 }));
    errors.set(adventureId, new Error("unavailable"));
    await cards.reconcileAll();
    errors.delete(partyId);
    await vi.advanceTimersByTimeAsync(3000);
    await cards.sync(key);
    await vi.advanceTimersByTimeAsync(7999);
    expect(messages.posts).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.filter((id) => id === partyId)).toHaveLength(2);
    expect(calls.filter((id) => id === adventureId)).toHaveLength(3);
    expect(messages.posts).toHaveLength(1);
    expect(messages.posts[0]?.content).toContain("無法確認或更新部分面板（adventure）");
    expect(messages.posts[0]?.content).toContain("自動重試");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(calls.filter((id) => id === adventureId)).toHaveLength(3);
    await cards.reconcileAll();
    await cards.sync(key);
    expect(messages.posts).toHaveLength(1);
    const restarted = create();
    await restarted.sync(key);
    expect(await currentIssues()).toMatchObject([{ code: "cardsFailed", notified: true }]);
    errors.clear();
    await restarted.recoverAll();
    expect(await currentIssues()).toEqual([]);
    errors.set(adventureId, new Error("unavailable"));
    await restarted.reconcileAll();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(messages.posts).toHaveLength(2);
  });

  it("keeps actionable failures immediate and cached cooldowns unresolved while another check recovers", async () => {
    const { cards, key, messages, partyId, adventureId, errors, calls, currentIssues } = await setup();
    errors.set(partyId, new Error("Missing Permissions"));
    errors.set(adventureId, new Error("unavailable"));
    await cards.reconcileAll();
    expect(await currentIssues()).toMatchObject([{ code: "permissions", notified: true }]);
    calls.length = 0;
    errors.clear();
    await vi.advanceTimersByTimeAsync(3000);
    await cards.sync(key);
    expect(calls).toEqual([adventureId]);
    expect(await currentIssues()).toHaveLength(1);
    expect(messages.posts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(27_001);
    await cards.sync(key);
    expect(calls).toEqual([adventureId, partyId]);
    expect(await currentIssues()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("treats an unknown channel as actionable and replaces only a confirmed missing message", async () => {
    const { cards, key, messages, partyId, adventureId, errors, currentIssues } = await setup();
    const sent = messages.sent.length;
    errors.set(adventureId, new DiscordAPIError({ code: 10003, message: "Unknown Channel" }, 10003, 404, "GET", "mock", {}));
    errors.set(partyId, new Error("unavailable"));
    await cards.reconcileAll();
    expect(await currentIssues()).toMatchObject([{ code: "channelMissing" }]);
    expect(messages.sent).toHaveLength(sent);
    errors.delete(partyId);
    messages.deleted.add(partyId);
    await vi.advanceTimersByTimeAsync(3000);
    expect(messages.sent).toHaveLength(sent + 1);
    expect(messages.sent.at(-1)?.channelId).toBe(party);
    expect(await currentIssues()).toHaveLength(1);
    errors.clear();
    await cards.sync(key, true);
    expect(messages.sent).toHaveLength(sent + 1);
    expect(await currentIssues()).toEqual([]);
  });
});
