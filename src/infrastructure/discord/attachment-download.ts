import type { AttachmentDownload, AttachmentDownloader } from "../../application/assets/guild-asset-store.js";

// Fetches a Discord attachment's bytes, giving up after 30 seconds or past maxBytes.
export const downloadAttachment: AttachmentDownloader = async (url, maxBytes): Promise<AttachmentDownload> => {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) return { kind: "httpError", status: response.status };
  const data = Buffer.from(await response.arrayBuffer());
  return data.length > maxBytes ? { kind: "tooLarge" } : { kind: "ok", data };
};
