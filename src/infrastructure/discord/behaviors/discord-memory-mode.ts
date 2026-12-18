import type { Message } from "discord.js";
import { resolveChannelMemoryMode, type ChannelMemoryMode } from "../../../application/memory/memory-channel-policy.js";

export function discordMemoryMode(modes: Readonly<Record<string, ChannelMemoryMode>>, message: Message): ChannelMemoryMode {
  const parent = message.channel?.isThread?.() ? message.channel.parentId : null;
  return resolveChannelMemoryMode(modes, message.channelId, parent);
}
