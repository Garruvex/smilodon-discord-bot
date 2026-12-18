import type { Message } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolvesReplyToBot } from "../../src/infrastructure/discord/behaviors/direct-reply-resolver.js";
import type { MessageOriginRecord, MessageOriginStore } from "../../src/application/chat/message-origin-store.js";
afterEach(() => vi.useRealTimers());
function source(fetch: ReturnType<typeof vi.fn>): Message {
  return { guildId: "guild", channelId: "channel", reference: { messageId: "target", channelId: "channel" }, mentions: {}, channel: { messages: { cache: new Map(), fetch } } } as unknown as Message;
}
describe("bounded direct reply resolution", () => {
  it("does not infer chat from an uncached bot author or a failed lookup", async () => {
    const fetch = vi.fn().mockResolvedValue({ guildId: "guild", channelId: "channel", author: { id: "bot" } });
    const store: MessageOriginStore = { find: vi.fn().mockRejectedValue(new Error("unavailable")), record: vi.fn(), forgetCitingMessages: vi.fn() };
    expect(await resolvesReplyToBot(source(fetch), "bot", null)).toBe(false);
    expect(await resolvesReplyToBot(source(fetch), "bot", store)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("checks a cached bot author's origin so utility output is not a direct reply", async () => {
    const fetch = vi.fn(); const message = source(fetch);
    Object.assign(message, { mentions: { repliedUser: { id: "bot", bot: true } } });
    const origins = (origin: string | null): MessageOriginStore => ({ record: vi.fn(), forgetCitingMessages: vi.fn().mockResolvedValue(0),
      find: () => Promise.resolve(origin ? { messageId: "target", guildId: "guild", channelId: "channel", origin, sourceMessageId: null, createdAt: 1 } as MessageOriginRecord : null) });
    expect(await resolvesReplyToBot(message, "bot", origins("link_fix"))).toBe(false);
    expect(await resolvesReplyToBot(message, "bot", origins("chat"))).toBe(true);
    expect(await resolvesReplyToBot(message, "bot", origins(null))).toBe(false);
    expect(await resolvesReplyToBot(message, "bot", null)).toBe(false);
    expect(await resolvesReplyToBot(message, "other", origins("chat"))).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("bounds a stalled target request and ignores its eventual result", async () => {
    vi.useFakeTimers(); let release!: (value: MessageOriginRecord | null) => void;
    const store: MessageOriginStore = { find: () => new Promise((resolve) => { release = resolve; }), record: vi.fn(), forgetCitingMessages: vi.fn() };
    const result = resolvesReplyToBot(source(vi.fn()), "bot", store, 50);
    await vi.advanceTimersByTimeAsync(50); expect(await result).toBe(false);
    release({ guildId: "guild", channelId: "channel", messageId: "target", origin: "chat", createdAt: 1, sourceMessageId: null }); await Promise.resolve();
  });
});
