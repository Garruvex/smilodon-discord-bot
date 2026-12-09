import { Application, createDiscordClient } from "./application.js";
import { createDependencies } from "./dependencies.js";
import { loadConfiguration } from "../config/environment.js";
import { createLogger } from "../infrastructure/logging/logger.js";
import { attachDiagnosticStore, currentDiagnosticTraceSequence } from "../application/diagnostics/chat-diagnostics.js";
import { FileChatTraceStore } from "../infrastructure/persistence/file-chat-trace-store.js";
import { LavalinkPlayerGateway } from "../infrastructure/lavalink/lavalink-player-gateway.js";
import { MediaServiceClient } from "../infrastructure/media-service/media-service-client.js";
import { NativeMusicGateway } from "../infrastructure/native-music/native-music-gateway.js";
import { SyncedLyricsResolver } from "../infrastructure/lyrics/synced-lyrics-resolver.js";
import type { MusicPlayerGateway } from "../application/music/music-player-gateway.js";
import { MusicEventBus } from "../application/music/music-event-bus.js";
import { ControlChannelService } from "../application/control-panel/control-channel-service.js";
import { AdminPanelComponentHandler } from "../infrastructure/discord/components/admin-panel-component-handler.js";
import { AdminPanelService } from "../infrastructure/discord/settings/panel/admin-panel-service.js";
import { DeferredGuildSetupService } from "../application/setup/guild-setup-service.js";
import { LocalGuildSetupService } from "../application/setup/local-guild-setup-service.js";
import { DiscordGuildResourceGateway } from "../infrastructure/discord/setup/discord-guild-resource-gateway.js";
import { DiscordGuildCommandDeploymentService } from "../infrastructure/discord/commands/discord-guild-command-deployment-service.js";
import { createPersistenceServices } from "../infrastructure/persistence/persistence-factory.js";
import { MusicPresenceService } from "../application/music/music-presence-service.js";
import { AuditLogService } from "../application/audit/audit-log-service.js";
import { BirthdayAnnouncer } from "../application/birthdays/birthday-announcer.js";
import { safeFailure } from "../application/diagnostics/chat-diagnostics.js";
import { backfillProvenanceGraph, type LegacyReplyProofSource } from "../application/provenance/provenance-backfill.js";
import type { MessageOriginStore } from "../application/chat/message-origin-store.js";
import { MemberDepartureService } from "../application/members/member-departure-service.js";
import { MemberWelcomeService } from "../application/members/member-welcome-service.js";
import { BoostTrackingService } from "../application/members/boost-tracking-service.js";
import { createActivityServer } from "../infrastructure/activity/activity-server.js";

const configuration = loadConfiguration();
const logger = createLogger(configuration);
const diagnosticTraces = new FileChatTraceStore(configuration.runtimeDataDirectory, logger.child({ component: "diagnostic-retention" }));
await diagnosticTraces.initialize();
attachDiagnosticStore(logger, diagnosticTraces);
let activityServer: ReturnType<typeof createActivityServer> | null = null;
const persistence = await createPersistenceServices(configuration);
const guildConfigurationProvider = persistence.guildConfigurationProvider;
const discordClient = createDiscordClient();
const musicEventBus = new MusicEventBus();
// MUSIC_BACKEND=native plays through the shared media service
// (docs/music-backend-replacement-plan.md); lavalink stays the default.
const musicPlayerGateway: MusicPlayerGateway = configuration.music?.backend === "native"
  ? new NativeMusicGateway(
    discordClient,
    new MediaServiceClient(
      { baseUrl: configuration.music.mediaUrl, token: configuration.music.mediaToken },
      logger.child({ component: "media-service" }),
    ),
    logger.child({ component: "native-music" }),
    musicEventBus,
    guildConfigurationProvider,
    { lyricsResolver: new SyncedLyricsResolver(logger.child({ component: "lyrics" }), persistence.lyricsCacheStore) },
  )
  : new LavalinkPlayerGateway(
    discordClient,
    configuration.lavalink,
    logger.child({ component: "lavalink" }),
    musicEventBus,
    guildConfigurationProvider,
    persistence.lyricsCacheStore,
  );
const auditLogService = new AuditLogService(
  discordClient,
  guildConfigurationProvider,
  logger.child({ component: "audit-log" }),
);
const deferredGuildSetupService = new DeferredGuildSetupService();
const dependencies = createDependencies(
  configuration,
  logger,
  musicPlayerGateway,
  guildConfigurationProvider,
  deferredGuildSetupService,
  discordClient,
  persistence.chatStateStore,
  persistence.userCustomizationStore,
  auditLogService,
  persistence.birthdayStore,
  persistence.boostHistoryStore,
  persistence.memoryRepository,
  persistence.channelSummaryCheckpointStore,
  persistence.personalMemoryExtractionQueueStore,
  persistence.reminderStore,
  persistence.roleMenuStore,
  persistence.messageReactionWatchStore,
  persistence.messageOriginStore,
  persistence.conversationEpisodeStore,
  persistence.messageRevocationStore,
  persistence.provenanceGraphStore,
);
// Imports everything written before the provenance graph existed, in the background, on every start. It is
// idempotent, so a restart only skips what is already imported.
{
  const origins = persistence.messageOriginStore;
  const backfillLogger = logger.child({ component: "provenance-backfill" });
  void backfillProvenanceGraph({ graph: persistence.provenanceGraphStore, memories: persistence.memoryRepository,
    origins: "pageReplyProofs" in origins ? origins as MessageOriginStore & LegacyReplyProofSource : null })
    .then((totals) => backfillLogger.info({ ...totals }, "Provenance graph backfill finished"))
    .catch((error: unknown) => backfillLogger.warn({ ...safeFailure(error, "operation_error") }, "Provenance graph backfill failed"));
  // Session-only replies' revisions, and anything built on them, stop counting the moment they expire;
  // this sweep deletes their rows. Hourly, and once at start.
  const purge = (): void => {
    void persistence.provenanceGraphStore.purgeExpired(Date.now())
      .then((purged) => { if (purged) backfillLogger.info({ purged }, "Expired provenance revisions purged"); })
      .catch((error: unknown) => backfillLogger.warn({ ...safeFailure(error, "operation_error") }, "Expired provenance purge failed"));
  };
  purge(); setInterval(purge, 60 * 60 * 1_000).unref();
}
const activityConfiguration = configuration.activity;
activityServer = activityConfiguration?.enabled === true
  ? createActivityServer(
      activityConfiguration,
      logger.child({ component: "activity" }),
      configuration.discord.applicationId,
      configuration.discord.clientSecret,
      dependencies.campaign.activity,
    )
  : null;
const controlPanelStateStore = persistence.controlPanelStateStore;
const controlChannelService = new ControlChannelService(
  discordClient,
  configuration,
  guildConfigurationProvider,
  controlPanelStateStore,
  musicPlayerGateway,
  dependencies.playbackService,
  dependencies.applicationEmojiCatalog,
  logger.child({ component: "control-panel" }),
  musicEventBus,
  dependencies.channelEditScheduler,
);
dependencies.settingsUpdater.bindControlChannelService(controlChannelService);
const adminPanelService = new AdminPanelService(
  discordClient,
  guildConfigurationProvider,
  dependencies.settingsEngine,
  dependencies.settingsUpdater,
  persistence.adminPanelStateStore,
  dependencies.adminPanelHealth,
  auditLogService,
  logger.child({ component: "admin-panel" }),
  dependencies.channelEditScheduler,
);
dependencies.componentRegistry.register(new AdminPanelComponentHandler(adminPanelService));
const commandDeploymentService = new DiscordGuildCommandDeploymentService(
  configuration,
  dependencies.commandRegistry,
);
const musicPresenceService = new MusicPresenceService(
  discordClient,
  guildConfigurationProvider,
  musicPlayerGateway,
  logger.child({ component: "music-presence" }),
  musicEventBus,
);
const birthdayAnnouncer = new BirthdayAnnouncer(
  discordClient,
  guildConfigurationProvider,
  persistence.birthdayStore,
  logger.child({ component: "birthdays" }),
);
const memberDepartureService = new MemberDepartureService(
  guildConfigurationProvider,
  { purge: async (guildId, userId): Promise<void> => {
    const results = await Promise.allSettled([
      diagnosticTraces.forgetGuild(guildId, currentDiagnosticTraceSequence()),
      persistence.memberDataPurger.purge(guildId, userId),
    ]);
    if (results.some((result) => result.status === "rejected")) throw new Error("Member cleanup did not complete for all stores");
  } },
);
const memberWelcomeService = new MemberWelcomeService(
  guildConfigurationProvider,
  logger.child({ component: "member-welcome" }),
);
const boostTrackingService = new BoostTrackingService(persistence.boostHistoryStore);
deferredGuildSetupService.setService(
  new LocalGuildSetupService(
    guildConfigurationProvider,
    commandDeploymentService,
    controlChannelService,
    new DiscordGuildResourceGateway(discordClient),
    logger.child({ component: "guild-setup" }),
    auditLogService,
  ),
);
const application = new Application(
  discordClient,
  configuration,
  dependencies,
  controlChannelService,
  adminPanelService,
  musicPresenceService,
  birthdayAnnouncer,
  memberDepartureService,
  memberWelcomeService,
  boostTrackingService,
  logger.child({ component: "application" }),
  (reason) => {
    void shutdown(reason, 1);
  },
);

let shuttingDown = false;

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;
  try {
    await activityServer?.stop();
    await application.stop(signal);
    const results = await Promise.allSettled([diagnosticTraces.close(), persistence.close()]);
    if (results.some((result) => result.status === "rejected")) throw new Error("Persistence shutdown did not complete for all stores");
  } catch (error) {
    logger.error({ error, signal }, "Shutdown did not complete cleanly");
    process.exit(exitCode === 0 ? 1 : exitCode);
  }
  process.exit(exitCode);
}

process.once("SIGINT", () => {
  void shutdown("SIGINT");
});

process.once("SIGTERM", () => {
  void shutdown("SIGTERM");
});

process.on("unhandledRejection", (error) => {
  logger.fatal({ error }, "Unhandled promise rejection");
  void shutdown("unhandledRejection", 1);
});

process.on("uncaughtException", (error) => {
  logger.fatal({ error }, "Uncaught exception");
  void shutdown("uncaughtException", 1);
});

await activityServer?.start();
await application.start();
