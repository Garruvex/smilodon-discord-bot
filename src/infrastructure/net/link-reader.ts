import type { LinkReader } from "../../application/chat/tools/ports.js";
import { fetchLinkContent } from "./safe-url-fetch.js";
import { fetchXPost, isXPostUrl } from "./x-post-fetch.js";

// X/Twitter posts go through their JSON mirrors; every other link through the SSRF-guarded fetcher.
export const webLinkReader: LinkReader = {
  read: async (url, options) => {
    const result = isXPostUrl(url)
      ? await fetchXPost(url, options.signal ? { signal: options.signal } : {})
      : await fetchLinkContent(url, { ...(options.signal ? { signal: options.signal } : {}), ...(options.allowUrl ? { allowUrl: options.allowUrl } : {}) });
    return result;
  },
};
