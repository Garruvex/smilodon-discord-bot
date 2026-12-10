import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Logger } from "pino";

import type { ActivityConfiguration } from "../../config/configuration.js";
import type { ActivityCampaignApi } from "./activity-api.js";
import { writeJson } from "./activity-http.js";
import { LastOpenedGames, routeActivityApi, type ServerState } from "./activity-routes.js";
import { ActivitySessionStore } from "./activity-session-store.js";
import { activityAssetsPresent, activityDirectory, serveActivityStatic } from "./activity-static.js";

export type { ActivityCampaignApi, ActivityCharacterCatalog, ActivityCharacterDetail, ActivityCharacterListing } from "./activity-api.js";

// The Activity's HTTP server: its lifecycle, the shared security headers, and the dispatch to the API
// routes (activity-routes.ts) and then the static files (activity-static.ts).
export interface ActivityServer {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export function createActivityServer(
  configuration: ActivityConfiguration,
  logger: Logger,
  applicationId: string,
  clientSecret: string | null,
  campaigns: ActivityCampaignApi,
  sessions: ActivitySessionStore = new ActivitySessionStore(),
): ActivityServer {
  let server: Server | null = null;
  const state: ServerState = { sessions, lastOpened: new LastOpenedGames() };

  return {
    start: async (): Promise<void> => {
      if (server !== null) return;
      if (!activityAssetsPresent()) {
        throw new Error(`Activity web assets are missing from ${activityDirectory}.`);
      }
      const instance = createServer((request, response) => {
        void respondToActivityRequest(request, response, applicationId, clientSecret, campaigns, state).catch((error: unknown) => {
          logger.error({ err: error, path: request.url }, "Activity request failed");
          if (!response.headersSent) writeJson(response, 500, { error: "serverError" });
          else response.destroy();
        });
      });
      await new Promise<void>((resolveListen, rejectListen) => {
        instance.once("error", rejectListen);
        instance.listen(configuration.port, configuration.host, () => {
          instance.removeListener("error", rejectListen);
          resolveListen();
        });
      });
      server = instance;
      logger.info({ host: configuration.host, port: configuration.port }, "Activity preview server listening");
    },
    stop: async (): Promise<void> => {
      const instance = server;
      if (instance === null) return;
      server = null;
      sessions.clear();
      await new Promise<void>((resolveClose, rejectClose) => {
        instance.close((error) => error ? rejectClose(error) : resolveClose());
      });
    },
  };
}

export async function respondToActivityRequest(
  request: IncomingMessage,
  response: ServerResponse,
  applicationId: string,
  clientSecret: string | null,
  campaigns: ActivityCampaignApi,
  state: ServerState,
): Promise<void> {
  const headers = {
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors https://discord.com https://discordapp.com http://localhost:* http://127.0.0.1:*",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
  const url = new URL(request.url ?? "/", "http://localhost");
  await routeActivityApi(request, response, url, headers, applicationId, clientSecret, campaigns, state);
  if (response.headersSent) return;
  serveActivityStatic(request, response, url, headers, applicationId);
}
