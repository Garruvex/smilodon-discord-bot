import { ChatToolRegistry } from "../application/chat/tools/chat-tool-registry.js";
import { DiscordServerLookupTool } from "../infrastructure/discord/discord-server-lookup-tool.js";
import { DiceRollTool } from "../application/chat/tools/dice-tool.js";
import { EightBallTool } from "../application/chat/tools/eightball-tool.js";
import { BooruSearchTool } from "../application/chat/tools/booru-search-tool.js";
import { MemoryLookupTool } from "../application/chat/tools/memory-lookup-tool.js";
import { BirthdayLookupTool } from "../application/chat/tools/birthday-lookup-tool.js";
import { BirthdaySetTool } from "../application/chat/tools/birthday-set-tool.js";
import { BirthdayMemberSetTool } from "../application/chat/tools/birthday-member-set-tool.js";
import { ReadLinkTool } from "../application/chat/tools/read-link-tool.js";
import { webLinkReader } from "../infrastructure/net/link-reader.js";
import { booruClient } from "../infrastructure/booru/booru-client.js";
import { GenerateSelfImageTool } from "../application/chat/tools/generate-self-image-tool.js";
import { ReviewedMusicTool } from "../infrastructure/discord/commands/music/reviewed-music-tool.js";
import type { RevocationCleanupStep } from "../application/chat/deleted-message-revocations.js";
import { graphArtifactCleanup } from "../application/provenance/provenance-cleanup.js";
import { withSessionMessageOrigins } from "../application/chat/session-message-origins.js";
import type { GuildConfigurationProvider } from "../config/guild-configuration-provider.js";
import type { BirthdayStore } from "../application/birthdays/birthday-store.js";
import type { ChatProvider } from "../application/chat/chat-provider.js";
import type { MemoryRepository } from "../application/memory/memory.js";
import type { MemoryEngine } from "../application/memory/memory.js";
import type { MessageOriginStore } from "../application/chat/message-origin-store.js";
import type { PersonalMemoryExtractionQueueStore } from "../application/context/personal-memory-extraction-queue.js";
import type { ProvenanceGraphStore } from "../application/provenance/provenance-graph.js";
import type { Client } from "discord.js";
import type { GuildAssetStore } from "../application/assets/guild-asset-store.js";
import type { PersonaDriftStore } from "../application/chat/persona-drift-store.js";
import type { CommandRegistry } from "../application/commands/command-registry.js";
import type { FileMemoryRelevanceTraceCollector } from "../infrastructure/persistence/file-memory-relevance-trace-collector.js";

// What the chat character may call. Commands that set a toolBinding are offered too, so a command's
// exposure to the model is declared once, in the command file.
export function createChatToolRegistry(deps: {
  readonly commandRegistry: CommandRegistry;
  readonly discordClient: Client;
  readonly guildConfigurationProvider: GuildConfigurationProvider;
  readonly birthdayStore: BirthdayStore;
  readonly memoryEngine: MemoryEngine;
  readonly guildAssetStore: GuildAssetStore;
  readonly chatProvider: ChatProvider | null;
}): ChatToolRegistry {
  const { commandRegistry, discordClient, guildConfigurationProvider, birthdayStore, memoryEngine, guildAssetStore, chatProvider } = deps;
  const commandToolBindings = commandRegistry.getAll().flatMap((command) =>
    command.toolBinding ? [ReviewedMusicTool.from(command) ?? command.toolBinding] : []);
  return new ChatToolRegistry([
    new DiceRollTool(),
    new EightBallTool(),
    new BooruSearchTool(booruClient),
    new MemoryLookupTool(memoryEngine),
    new DiscordServerLookupTool(discordClient, guildConfigurationProvider),
    new BirthdayLookupTool(birthdayStore, guildConfigurationProvider),
    new BirthdaySetTool(birthdayStore, guildConfigurationProvider),
    new BirthdayMemberSetTool(birthdayStore, guildConfigurationProvider, async (guildId, userId) => {
      const guild = discordClient.guilds.cache.get(guildId);
      if (!guild) return null;
      const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
      return member ? [...member.roles.cache.keys()] : null;
    }),
    new ReadLinkTool(webLinkReader),
    // Needs a real ChatProvider to make its own isolated image-generation
    // request (see ChatProvider.generateReferenceImage) — omitted entirely
    // when no chat provider is configured, same as chatConversationService
    // below being skipped in that case.
    ...(chatProvider ? [new GenerateSelfImageTool(guildAssetStore, guildConfigurationProvider, chatProvider)] : []),
    ...commandToolBindings,
  ]);
}

// What forgetting a deleted message removes, store by store.
export function createRevocationCleanupSteps(deps: {
  readonly memoryRepository: MemoryRepository;
  readonly messageOriginStore: MessageOriginStore;
  readonly personalMemoryExtractionQueueStore: PersonalMemoryExtractionQueueStore;
  readonly personaDriftStore: PersonaDriftStore;
  readonly relevanceTraceCollector: FileMemoryRelevanceTraceCollector | null;
  readonly provenanceGraphStore?: ProvenanceGraphStore;
}): RevocationCleanupStep[] {
  const { memoryRepository, messageOriginStore, personalMemoryExtractionQueueStore, personaDriftStore, relevanceTraceCollector, provenanceGraphStore } = deps;
  return [
    { name: "memories", run: (guildId, channelId, messageIds): Promise<number> => memoryRepository.forgetCitingMessages({ guildId, channelId, messageIds }) },
    { name: "origins", run: (guildId, channelId, messageIds): Promise<number> => withSessionMessageOrigins(messageOriginStore).forgetCitingMessages({ guildId, channelId, messageIds }) },
    // Deleting the job row stops a worker already holding it; waiting on each member's queue then
    // makes sure no such worker is still running when this pass completes.
    { name: "extraction jobs", run: async (guildId, channelId, messageIds): Promise<number> => {
      const subjects = await personalMemoryExtractionQueueStore.deleteCitingMessages(guildId, channelId, messageIds);
      for (const subjectId of subjects) await personalMemoryExtractionQueueStore.runForSubject(guildId, subjectId, () => Promise.resolve());
      return subjects.length;
    } },
    { name: "persona drift", run: (guildId, channelId, messageIds): Promise<number> => personaDriftStore.forgetCitingMessages(guildId, channelId, messageIds) },
    ...(relevanceTraceCollector ? [{ name: "relevance traces", run: (guildId: string, channelId: string, messageIds: readonly string[]): Promise<number> =>
      relevanceTraceCollector.forgetCitingMessages(guildId, channelId, messageIds) }] : []),
    // Artifacts whose ancestry only the graph holds: their proofs cite no revoked message to find them by.
    ...(provenanceGraphStore ? [graphArtifactCleanup({ memories: memoryRepository,
      forgetDrift: (guildId, channelId, versions) => personaDriftStore.forgetVersions(guildId, channelId, versions) })] : []),
  ];
}
