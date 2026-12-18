import type { Message } from "discord.js";
import type { MessageOriginStore } from "../../../application/chat/message-origin-store.js";

// Discord's author cache and automatic reply ping cannot distinguish a chat
// reply from a panel or link conversion. Only a same-channel chat record can.
export async function resolvesReplyToBot(message: Message, botId: string, origins: MessageOriginStore | null, timeoutMs = 1500): Promise<boolean> {
  const { guildId, channelId, reference } = message;
  if (!guildId || !origins || !reference?.messageId || reference.channelId && reference.channelId !== channelId ||
      reference.guildId && reference.guildId !== guildId) return false;
  const targetId = reference.messageId;
  const cached = message.channel.messages.cache?.get(targetId)?.author;
  const replied = message.mentions.repliedUser;
  if (cached && cached.id !== botId || replied && replied.id !== botId) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const origin = await Promise.race([origins.find(guildId, channelId, targetId),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); })]);
    return origin?.origin === "chat" && origin.guildId === guildId && origin.channelId === channelId && origin.messageId === targetId;
  } catch { return false; }
  finally { if (timer) clearTimeout(timer); }
}
