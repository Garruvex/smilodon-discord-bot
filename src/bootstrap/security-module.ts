import { SpamGuardBehavior } from "../infrastructure/discord/behaviors/spam-guard-behavior.js";
import { TrapChannelBehavior } from "../infrastructure/discord/behaviors/trap-channel-behavior.js";
import { LinkGuardService } from "../infrastructure/discord/security/link-guard-service.js";
import { RaidService } from "../infrastructure/discord/security/raid-service.js";
import { SpamService } from "../infrastructure/discord/security/spam-service.js";
import { TrapService } from "../infrastructure/discord/security/trap-service.js";
import type { Logger } from "pino";
import type { GuildConfigurationProvider } from "../config/guild-configuration-provider.js";
import type { BehaviorRegistry } from "../application/behaviors/behavior-registry.js";

// Server protection: spam and link guards, the trap channel, and raid detection. The behaviors are
// registered where the caller places this call, which keeps their place in the dispatch order.
export function registerSecurityBehaviors(
  behaviorRegistry: BehaviorRegistry,
  guildConfigurationProvider: GuildConfigurationProvider,
  logger: Logger,
): { linkGuardService: LinkGuardService; raidService: RaidService } {
  const linkGuardService = new LinkGuardService(guildConfigurationProvider, logger.child({ component: "link-guard" }));
  behaviorRegistry.register(new SpamGuardBehavior(
    new SpamService(guildConfigurationProvider, logger.child({ component: "spam-guard" })),
    linkGuardService,
  ));
  behaviorRegistry.register(new TrapChannelBehavior(
    guildConfigurationProvider,
    new TrapService(guildConfigurationProvider, logger.child({ component: "trap-channel" })),
  ));
  return { linkGuardService, raidService: new RaidService(guildConfigurationProvider, logger.child({ component: "raid-guard" })) };
}
