import * as dns from "node:dns";
import { BlockList, isIP } from "node:net";
import { Agent, fetch as undiciFetch, type Dispatcher, type Response as UndiciResponse } from "undici";

const allowedProtocols = new Set(["http:", "https:"]);
const allowedContentTypePrefixes = ["text/html", "application/xhtml+xml", "text/plain", "application/json"];
const maximumBodyBytes = 1.5 * 1024 * 1024;
const maximumTextLength = 6_000;
const fetchTimeoutMs = 8_000;
const maximumRedirects = 3;

export interface FetchLinkOptions {
  signal?: AbortSignal;
  allowUrl?: (url: URL) => boolean;
}

export type FetchLinkResult =
  | { ok: true; finalUrl: string; text: string }
  | { ok: false; reason: string };

// Blocks the private/loopback/link-local/reserved ranges a public web-link
// fetcher must never be allowed to reach — these are the addresses an SSRF
// attempt targets (internal services, cloud metadata endpoints, localhost).
const blockedIpv4: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
const blockedIpv6: readonly (readonly [string, number])[] = [
  ["::", 128], ["::1", 128], ["100::", 64], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
];
const blockList = new BlockList();
for (const [network, prefix] of blockedIpv4) blockList.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of blockedIpv6) blockList.addSubnet(network, prefix, "ipv6");

// Eight 16-bit groups, or null when the text is not an IPv6 address.
function ipv6Groups(address: string): number[] | null {
  if (isIP(address) !== 6) return null;
  let text = address.toLowerCase();
  const dotted = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted?.[1]) {
    const [a = 0, b = 0, c = 0, d = 0] = dotted[1].split(".").map(Number);
    text = `${text.slice(0, -dotted[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  return groups.length === 8 ? groups.map((group) => parseInt(group, 16)) : null;
}

function ipv4FromGroups(high: number, low: number): string {
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

// IPv6 forms that carry an IPv4 address a gateway may forward to: IPv4-mapped, IPv4-compatible,
// NAT64 (64:ff9b::/96) and 6to4 (2002::/16).
function embeddedIpv4(address: string): string | null {
  const groups = ipv6Groups(address);
  if (groups === null) return null;
  const [g0, g1, g2, g3, g4, g5, g6 = 0, g7 = 0] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0) && (g6 !== 0 || g7 > 1)) return ipv4FromGroups(g6, g7);
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return ipv4FromGroups(g6, g7);
  if (g0 === 0x2002) return ipv4FromGroups(g1 ?? 0, g2 ?? 0);
  return null;
}

// Exported for tests.
export function isPrivateAddress(address: string, family: number): boolean {
  if (family === 4) return isIP(address) !== 4 || blockList.check(address, "ipv4");
  if (isIP(address) !== 6) return true;
  const inner = embeddedIpv4(address);
  if (inner !== null && blockList.check(inner, "ipv4")) return true;
  return blockList.check(address, "ipv6");
}

// Rejects the resolved address at actual TCP-connect time (not just during
// the pre-check below), closing the DNS-rebinding gap where a hostname could
// resolve to a public IP during validation and a private one moments later.
//
// undici's Agent always calls this with `{ all: true }` — it expects the
// callback as (err, addresses[]), NOT the single (err, address, family) shape
// dns.lookup defaults to. Getting this wrong doesn't throw a type error, it
// just makes undici silently fail every real request with a useless "fetch
// failed" (see incident: this was the actual reason read_link couldn't read
// any page at all, not the SSRF logic itself).
type LookupAllCallback = (error: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void;

// Exported only so a test can call it directly with the exact `{ all: true }`
// shape undici's Agent uses — mocking `undici.fetch` wholesale (as the tests
// below do for everything else) never actually exercises this function.
export const guardedLookup: typeof dns.lookup = ((hostname: string, options: unknown, callback?: unknown) => {
  const cb = (typeof options === "function" ? options : callback) as LookupAllCallback;
  dns.lookup(hostname, { all: true }, (error, addresses) => {
    if (error) return cb(error, []);
    const safeAddresses = addresses.filter((entry) => !isPrivateAddress(entry.address, entry.family));
    if (safeAddresses.length === 0) {
      return cb(new Error(`Refusing to connect to private address for ${hostname}`), []);
    }
    cb(null, safeAddresses);
  });
}) as typeof dns.lookup;

const guardedDispatcher: Dispatcher = new Agent({ connect: { lookup: guardedLookup } });

async function resolveIsPrivate(hostname: string): Promise<boolean> {
  try {
    const { address, family } = await dns.promises.lookup(hostname);
    return isPrivateAddress(address, family);
  } catch {
    return true;
  }
}

function validateUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "that isn't a valid URL." };
  }
  if (!allowedProtocols.has(url.protocol)) {
    return { ok: false, reason: "only http(s) links can be read." };
  }
  return { ok: true, url };
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number(code)));
}

function extractReadableText(html: string): string {
  const withoutNoise = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
  const withoutTags = withoutNoise.replace(/<[^>]+>/g, " ");
  return decodeEntities(withoutTags).replace(/\s+/g, " ").trim();
}

function truncate(text: string): string {
  if (text.length <= maximumTextLength) return text;
  return `${text.slice(0, maximumTextLength)} [truncated]`;
}

interface StreamChunk {
  done: boolean;
  value?: Uint8Array;
}

interface StreamReader {
  read(): Promise<StreamChunk>;
  cancel(): Promise<void>;
}

async function readBodyWithCap(response: UndiciResponse): Promise<Buffer | null> {
  const reader = response.body?.getReader() as StreamReader | undefined;
  if (!reader) return Buffer.from(await response.arrayBuffer()).subarray(0, maximumBodyBytes);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (!chunk.value) continue;
    total += chunk.value.byteLength;
    if (total > maximumBodyBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks);
}

export async function fetchLinkContent(rawUrl: string, options: FetchLinkOptions = {}): Promise<FetchLinkResult> {
  let target = rawUrl;
  for (let redirectCount = 0; redirectCount <= maximumRedirects; redirectCount++) {
    const validated = validateUrl(target);
    if (!validated.ok) return { ok: false, reason: validated.reason };
    const { url } = validated;
    if (options.allowUrl && !options.allowUrl(url)) return { ok: false, reason: "that source requires separate authorization." };

    if (await resolveIsPrivate(url.hostname)) {
      return { ok: false, reason: "that address points to a private or internal network." };
    }

    const timeoutSignal = AbortSignal.timeout(fetchTimeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

    let response: UndiciResponse;
    try {
      response = await undiciFetch(url, {
        redirect: "manual",
        signal,
        dispatcher: guardedDispatcher,
        headers: { Accept: "text/html,application/xhtml+xml,text/plain,application/json" },
      });
    } catch {
      return { ok: false, reason: "the request failed or timed out." };
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return { ok: false, reason: `the server returned a redirect with no destination.` };
      target = new URL(location, url).toString();
      continue;
    }

    if (!response.ok) {
      return { ok: false, reason: `the server responded with status ${response.status}.` };
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!allowedContentTypePrefixes.some((prefix) => contentType.startsWith(prefix))) {
      return { ok: false, reason: `unsupported content type (${contentType || "unknown"}).` };
    }

    const body = await readBodyWithCap(response);
    if (body === null) return { ok: false, reason: "the page was too large to read." };

    const rawText = body.toString("utf-8");
    const text = contentType.startsWith("text/html") || contentType.startsWith("application/xhtml+xml")
      ? extractReadableText(rawText)
      : rawText.trim();

    if (!text) return { ok: false, reason: "no readable text was found on that page." };
    return { ok: true, finalUrl: url.toString(), text: truncate(text) };
  }
  return { ok: false, reason: "too many redirects." };
}
