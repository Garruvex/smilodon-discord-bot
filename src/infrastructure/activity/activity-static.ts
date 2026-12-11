import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve, sep } from "node:path";

// The Activity's web page and icons, plus the health and config endpoints. Only files under the three asset
// folders are served; anything else is a 404.
export const activityDirectory = resolve(process.cwd(), "assets", "activity");
const campaignIconDirectory = resolve(process.cwd(), "assets", "emojis", "dnd");
const campaignArtIconDirectory = resolve(process.cwd(), "assets", "campaign", "icons", "svg");
const contentTypes: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml; charset=utf-8",
};

export function activityAssetsPresent(): boolean {
  return existsSync(resolve(activityDirectory, "index.html"));
}

export function serveActivityStatic(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  headers: Record<string, string>,
  applicationId: string,
): void {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { ...headers, Allow: "GET, HEAD, POST, PUT, DELETE", "Content-Type": "text/plain; charset=utf-8" });
    response.end("Method not allowed");
    return;
  }
  if (url.pathname === "/healthz") {
    response.writeHead(200, { ...headers, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    response.end(request.method === "HEAD" ? undefined : JSON.stringify({ status: "ok", mode: "preview" }));
    return;
  }
  if (url.pathname === "/activity-config.json") {
    response.writeHead(200, { ...headers, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    response.end(request.method === "HEAD" ? undefined : JSON.stringify({ applicationId }));
    return;
  }

  const isCampaignIcon = /^\/icons\/[a-z-]+\.png$/.test(url.pathname);
  const isCampaignArtIcon = /^\/art-icons\/[a-z-]+\.svg$/.test(url.pathname);
  const relativePath = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const filePath = isCampaignIcon
    ? resolve(campaignIconDirectory, relativePath.slice("icons/".length))
    : isCampaignArtIcon
      ? resolve(campaignArtIconDirectory, relativePath.slice("art-icons/".length))
      : resolve(activityDirectory, relativePath);
  const allowedRoot = isCampaignIcon ? campaignIconDirectory : isCampaignArtIcon ? campaignArtIconDirectory : activityDirectory;
  if (!filePath.startsWith(`${allowedRoot}${sep}`) || !existsSync(filePath) || !statSync(filePath).isFile()) {
    response.writeHead(404, { ...headers, "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }
  const extension = filePath.slice(filePath.lastIndexOf(".")).toLowerCase();
  response.writeHead(200, {
    ...headers,
    "Content-Type": contentTypes[extension] ?? "application/octet-stream",
    "Cache-Control": "no-store",
  });
  if (isCampaignArtIcon) {
    const svg = readFileSync(filePath, "utf8").replace('<path d="M0 0h512v512H0z"/>', "");
    response.end(request.method === "HEAD" ? undefined : svg);
    return;
  }
  if (request.method === "HEAD") response.end();
  else createReadStream(filePath).pipe(response);
}

