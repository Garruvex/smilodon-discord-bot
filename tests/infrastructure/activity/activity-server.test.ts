import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ActivityCampaignApi } from "../../../src/infrastructure/activity/activity-api.js";
import { LastOpenedGames } from "../../../src/infrastructure/activity/activity-routes.js";
import { respondToActivityRequest } from "../../../src/infrastructure/activity/activity-server.js";
import { ActivitySessionStore } from "../../../src/infrastructure/activity/activity-session-store.js";

// The routes, then the static files, behind one real socket: what a request reaches after the split.
describe("Activity request dispatch", () => {
  let server: Server;
  let base: string;
  const sessions = new ActivitySessionStore();
  const campaigns = { listGames: () => Promise.resolve([]) } as unknown as ActivityCampaignApi;

  beforeAll(async () => {
    server = createServer((request, response) => {
      void respondToActivityRequest(request, response, "123456789012345678", null, campaigns, { sessions, lastOpened: new LastOpenedGames() });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await new Promise<void>((done) => server.close(() => done())); });

  it("answers health and config from the static handler with the security headers", async () => {
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await (await fetch(`${base}/activity-config.json`)).json()).toEqual({ applicationId: "123456789012345678" });
  });

  it("refuses API calls without a session and logins without a client secret", async () => {
    expect((await fetch(`${base}/api/activity/games`)).status).toBe(401);
    const login = await fetch(`${base}/api/activity/session`, { method: "POST", body: "{}" });
    expect(login.status).toBe(503);
    expect(await login.json()).toEqual({ error: "activityAuthNotConfigured" });
  });

  it("serves a session's games once it holds a token", async () => {
    const created = sessions.create({ userId: "111111111111111111", guildId: "222222222222222222", username: "u", displayName: "U", launchCampaignId: null });
    const games = await fetch(`${base}/api/activity/games`, { headers: { Authorization: `Bearer ${created!.token}` } });
    expect(games.status).toBe(200);
    expect(await games.json()).toEqual({ user: { username: "u", displayName: "U" }, games: [] });
  });

  it("passes unmatched paths to the static handler, which keeps to its folders", async () => {
    expect((await fetch(`${base}/api/activity/unknown`)).status).toBe(404);
    expect((await fetch(`${base}/%2e%2e/package.json`)).status).toBe(404);
    expect((await fetch(`${base}/nope`, { method: "DELETE" })).status).toBe(405);
  });
});
