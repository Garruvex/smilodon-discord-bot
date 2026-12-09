import { Client, Events, GatewayIntentBits, MessageFlags, Partials, type Message } from "discord.js";
import type { Logger } from "pino";

import type { ApplicationDependencies } from "./dependencies.js";
import type { ApplicationConfiguration } from "../config/configuration.js";
import type { ControlChannelService } from "../application/control-panel/control-channel-service.js";
import type { AdminPanelService } from "../infrastructure/discord/settings/panel/admin-panel-service.js";
import { BehaviorEvent } from "../application/behaviors/behavior.js";
import type { MusicPresenceService } from "../application/music/music-presence-service.js";
import type { BirthdayAnnouncer } from "../application/birthdays/birthday-announcer.js";
import type { MemberDepartureService } from "../application/members/member-departure-service.js";
import type { MemberWelcomeService } from "../application/members/member-welcome-service.js";
import type { BoostTrackingService } from "../application/members/boost-tracking-service.js";
import { diagnosticPolicyVersion, traceGateway } from "../application/diagnostics/gateway-diagnostics.js";
import { DiscordRateLimitDiagnostics, withDiscordCaller } from "../application/diagnostics/discord-diagnostics.js";

export class Application {
  // Flips true once Lavalink and the control-panel (emoji catalog +
  // control-channel) have finished initializing after ClientReady. Until
  // then, interactions are rejected with a "still starting up" reply instead
  // of reaching a music/control-panel handler that isn't ready yet.
  private ready = false;
  private readonly rateLimitDiagnostics: DiscordRateLimitDiagnostics;

  public constructor(
    private readonly client: Client,
    private readonly configuration: ApplicationConfiguration,
    private readonly dependencies: ApplicationDependencies,
    private readonly controlChannelService: ControlChannelService,
    private readonly adminPanelService: AdminPanelService,
    private readonly musicPresenceService: MusicPresenceService,
    private readonly birthdayAnnouncer: BirthdayAnnouncer,
    private readonly memberDepartureService: MemberDepartureService,
    private readonly memberWelcomeService: MemberWelcomeService,
    private readonly boostTrackingService: BoostTrackingService,
    private readonly logger: Logger,
    private readonly onFatalError?: (reason: string) => void,
  ) {
    this.rateLimitDiagnostics = new DiscordRateLimitDiagnostics(logger);
    this.registerDiscordEvents();
  }

  public async start(): Promise<void> {
    const profiles = this.dependencies.guildConfigurationProvider.getAll();
    this.logger.info({
      instanceName: this.configuration.instanceName ?? "default",
      environment: this.configuration.environment,
      persistenceDriver: this.configuration.persistence.driver,
      chat: this.configuration.chat
        ? {
            configured: true,
            provider: this.configuration.chat.provider,
            models: this.configuration.chat.models,
            maxOutputTokens: this.configuration.chat.maxOutputTokens,
            ...(this.configuration.chat.provider === "openai-responses"
              ? { reasoningEffort: this.configuration.chat.reasoningEffort, verbosity: this.configuration.chat.verbosity }
              : {}),
            ...(this.configuration.chat.provider === "gemini"
              ? { thinkingBudget: this.configuration.chat.thinkingBudget }
              : {}),
          }
        : { configured: false },
      decision: { primary: this.configuration.decision ? { provider: "openai-compatible", model: this.configuration.decision.model } :
        (this.configuration.utilityChat ?? this.configuration.chat) ? { provider: (this.configuration.utilityChat ?? this.configuration.chat)!.provider, models: (this.configuration.utilityChat ?? this.configuration.chat)!.models } : null,
        fallback: this.configuration.decision && (this.configuration.utilityChat ?? this.configuration.chat) ?
          { provider: (this.configuration.utilityChat ?? this.configuration.chat)!.provider, models: (this.configuration.utilityChat ?? this.configuration.chat)!.models } : null },
      guilds: profiles.map((profile) => ({
        guildId: profile.guildId,
        guildName: profile.guildName,
        features: Object.entries(profile.features)
          .filter(([, enabled]) => enabled)
          .map(([feature]) => feature),
        chat: {
          enabled: profile.features.chatbot,
          personalityConfigured: Boolean(profile.chat.personalityAsset ?? profile.chat.personalityFile),
          webSearchMode: profile.chat.webSearchMode,
          imageInputEnabled: profile.chat.imageInputEnabled,
          includeSources: profile.chat.includeSources,
          maxImagesPerRequest: profile.chat.maxImagesPerRequest,
        },
      })),
    }, "Application configuration loaded");
    this.logger.info("Starting Discord client");
    await this.client.login(this.configuration.discord.token);
  }

  public async stop(reason: string): Promise<void> {
    this.logger.info({ reason }, "Stopping application");
    this.controlChannelService.stop();
    this.adminPanelService.stop();
    this.musicPresenceService.stop();
    this.birthdayAnnouncer.stop();
    this.dependencies.channelSummaryScheduler?.stop();
    this.dependencies.reactionReplyScheduler?.stop();
    this.dependencies.chatConversationService?.stopScheduling();
    this.dependencies.channelEditScheduler.stop();
    this.dependencies.reminderScheduler.stop();
    this.dependencies.pollService.stop();
    this.dependencies.deletedMessageRevocations?.stop();
    // Before the client is destroyed: an in-flight campaign pass still needs Discord to finish its delivery.
    await this.dependencies.campaign.stop().catch((error: unknown) => {
      this.logger.error({ error }, "Campaign runtime failed to stop cleanly");
    });
    // Destroyed before draining, not after — this stops new Discord
    // messages (and so new chat turns) from arriving while we wait for
    // whatever background memory writes (dedicated extraction,
    // dropped-exchange consolidation) are still in flight from turns that
    // already replied. Without this drain, a SIGTERM right after a reply
    // was delivered could kill one of those writes mid-flight with nothing
    // having waited for it — see ChatConversationService.drain.
    await this.client.destroy();
    await Promise.all([
      this.adminPanelService.drain(),
      this.dependencies.chatConversationService?.drain(),
      // .stop() above only clears the interval — a tick already in flight
      // (now potentially long, see ChannelSummaryScheduler.drain's own
      // comment) keeps running until this resolves.
      this.dependencies.channelSummaryScheduler?.drain(),
      this.dependencies.reactionReplyScheduler?.drain(),
      this.dependencies.deletedMessageRevocations?.drain(),
    ]).finally(() => this.rateLimitDiagnostics.stop());
  }

  private forgetDeletedMessages(guildId: string, channelId: string, messageIds: readonly string[]): void {
    // Durable path: commit a revocation that readers enforce at once; the cleanup worker removes copies.
    const revocations = this.dependencies.deletedMessageRevocations;
    if (revocations) {
      void revocations.intake(guildId, channelId, messageIds).catch((error: unknown) => {
        this.logger.error({ error, guildId, channelId, messages: messageIds.length }, "Unable to record deleted messages");
      });
      return;
    }
    void this.dependencies.deletedMessageMemory?.handle(guildId, channelId, messageIds).then((removed) => {
      if (removed) this.logger.info({ guildId, channelId, messages: messageIds.length, removed }, "Forgot memories learned from deleted messages");
    }).catch((error: unknown) => {
      this.logger.error({ error, guildId, channelId }, "Unable to forget memories learned from deleted messages");
    });
  }

  private registerDiscordEvents(): void {
    this.client.once(Events.ClientReady, (readyClient) => {
      this.logger.info(
        {
          botUserId: readyClient.user.id,
          botUsername: readyClient.user.username,
          guildCount: readyClient.guilds.cache.size,
        },
        "Discord client ready",
      );

      const configuredGuildIds = new Set(
        this.dependencies.guildConfigurationProvider
          .getAll()
          .map((profile) => profile.guildId),
      );
      const unconfiguredGuildIds = readyClient.guilds.cache
        .filter((guild) => !configuredGuildIds.has(guild.id))
        .map((guild) => guild.id);

      if (unconfiguredGuildIds.length > 0) {
        this.logger.warn(
          { unconfiguredGuildIds },
          "Bot is present in guilds without local profiles; commands will be denied there",
        );
      }

      // Required for music features: on failure this rethrows (after
      // triggering shutdown/onFatalError) so the Promise.all below rejects
      // instead of quietly treating a failed Lavalink connection as
      // successful critical initialization.
      const musicInitPromise = this.dependencies.musicPlayerGateway
        .initialize({
          id: readyClient.user.id,
          username: readyClient.user.username,
        })
        .catch((error: unknown) => {
          this.logger.fatal({ error }, "Lavalink initialization failed");
          if (this.onFatalError) {
            this.onFatalError("lavalink-init-failed");
          } else {
            void this.stop("lavalink-init-failed").catch((stopError: unknown) => {
              this.logger.error({ error: stopError }, "Failed to stop application after fatal Lavalink error");
            });
          }
          throw error;
        });

      // Optional/degradable: a failure here is logged but still resolves —
      // non-music commands and chat should still work with a degraded
      // control panel, so this must not fail the Promise.all below.
      const controlPanelInitPromise = (async (): Promise<void> => {
        try {
          await this.dependencies.applicationEmojiCatalog.initialize();
        } catch (error) {
          this.logger.error({ error }, "Application emoji catalog initialization failed");
        }
        try {
          await this.controlChannelService.initialize();
        } catch (error) {
          this.logger.error({ error }, "Control-channel initialization failed — control panel may be degraded");
        }
      })();

      void Promise.all([musicInitPromise, controlPanelInitPromise])
        .then(() => {
          this.ready = true;
          this.logger.info("Critical startup initialization complete; accepting interactions");

          // Started only on successful critical init — starting these
          // unconditionally would let them fire (and even restart) while
          // stop() is tearing persistence down after a fatal Lavalink error.
          this.musicPresenceService.start();
          this.adminPanelService.initialize();
          this.birthdayAnnouncer.start();
          this.dependencies.channelSummaryScheduler?.start();
          this.dependencies.reactionReplyScheduler?.start();
          this.dependencies.reminderScheduler.start();
          // Picks up cleanup committed before a restart, as well as new deletes.
          this.dependencies.deletedMessageRevocations?.start();
          // After the client is ready: recovery after a restart may need to redraw cards.
          this.dependencies.campaign.start().catch((error: unknown) => {
            this.logger.error({ error }, "Campaign runtime failed to start; /dnd games will not advance");
          });
        })
        .catch(() => {
          // musicInitPromise already logged fatal and triggered shutdown
          // above — `ready` intentionally stays false so nothing gets
          // dispatched to a handler backed by an uninitialized Lavalink
          // manager while the process is stopping.
        });
    });

    this.client.on(Events.Raw, (payload) => {
      this.dependencies.musicPlayerGateway.acceptDiscordGatewayPayload(payload);
    });

    this.client.on(Events.InteractionCreate, (interaction) => {
      if (
        !this.ready &&
        (interaction.isButton() ||
          interaction.isAnySelectMenu() ||
          interaction.isModalSubmit() ||
          interaction.isChatInputCommand() ||
          interaction.isMessageContextMenuCommand())
      ) {
        if (interaction.isRepliable()) {
          void interaction
            .reply({
              content: "I'm still starting up — please try again in a moment.",
              flags: MessageFlags.Ephemeral,
            })
            .catch((error: unknown) => {
              this.logger.error({ error }, "Failed to reply during startup gate");
            });
        }
        return;
      }

      if (interaction.isButton()) {
        void (async (): Promise<void> => {
          if (await this.controlChannelService.handleButton(interaction)) return;
          await this.dependencies.componentDispatcher.dispatch(interaction);
        })().catch((error: unknown) => {
          this.logger.error({ error }, "Button dispatch failed");
        });
        return;
      }

      if (interaction.isAnySelectMenu()) {
        void this.dependencies.componentDispatcher.dispatch(interaction).catch((error: unknown) => {
          this.logger.error({ error }, "Select menu dispatch failed");
        });
        return;
      }

      if (interaction.isModalSubmit()) {
        void this.dependencies.componentDispatcher.dispatchModal(interaction).catch((error: unknown) => {
          this.logger.error({ error }, "Modal submit dispatch failed");
        });
        return;
      }

      if (!interaction.isChatInputCommand() && !interaction.isMessageContextMenuCommand()) {
        return;
      }

      void this.dependencies.commandDispatcher.dispatch(interaction).catch((error: unknown) => {
        this.logger.error({ error }, "Interaction dispatch failed");
      });
    });

    this.client.on(Events.MessageCreate, (message) => {
      void traceGateway(this.logger, { guildId: message.guildId ?? undefined, channelId: message.channelId,
        sourceMessageId: message.id, kind: "message_created", policyVersion: diagnosticPolicyVersion(message.guildId ? this.dependencies.guildConfigurationProvider.find(message.guildId) : null) }, async () => {
        if (!this.ready) { await this.replyStartingUpIfControlChannelMessage(message); return "startup_gate"; }
        if (await withDiscordCaller("control_panel", () => this.controlChannelService.handleMessage(message))) return "control_channel";
        await this.dependencies.behaviorDispatcher.dispatch(BehaviorEvent.MessageCreated, message);
        return "dispatched";
      }).catch((error: unknown) => {
        this.logger.error({ error }, "Message behavior dispatch failed");
      });
    });

    // A message can be posted clean and edited to carry the link afterwards, so
    // link inspection looks at edits too. Edits that leave the text alone (an
    // embed appearing, a pin) are skipped.
    this.client.on(Events.MessageUpdate, (oldMessage, newMessage) => {
      if (!this.ready) return;
      if (newMessage.guildId && (newMessage.partial || oldMessage.content !== newMessage.content))
        this.dependencies.chatConversationService?.excludeInteraction(newMessage.guildId, newMessage.channelId, newMessage.id);
      void (async (): Promise<void> => {
        const message = newMessage.partial ? await newMessage.fetch() : newMessage;
        if (!message.inGuild() || message.author.bot) return;
        if (oldMessage.content !== null && oldMessage.content === message.content) return;
        await this.dependencies.linkGuardService.handle(message);
      })().catch((error: unknown) => {
        this.logger.error({ error }, "Message edit link check failed");
      });
    });

    this.client.on(Events.MessageReactionAdd, (reaction, user) => {
      const message = reaction.message;
      void traceGateway(this.logger, { guildId: message.guildId ?? undefined, channelId: message.channelId,
        sourceMessageId: message.id, kind: "reaction_added", policyVersion: diagnosticPolicyVersion(message.guildId ? this.dependencies.guildConfigurationProvider.find(message.guildId) : null) }, async () => {
        if (!this.ready) return "startup_gate";
        const fullReaction = reaction.partial ? await reaction.fetch() : reaction;
        if (fullReaction.message.partial) await fullReaction.message.fetch();
        const fullUser = user.partial ? await user.fetch() : user;
        if (!fullReaction.message.guildId) return "out_of_scope";
        await this.dependencies.behaviorDispatcher.dispatch(BehaviorEvent.ReactionAdded, { reaction: fullReaction, user: fullUser });
        return "dispatched";
      }).catch((error: unknown) => {
        this.logger.error({ error }, "Reaction behavior dispatch failed");
      });
    });

    this.client.on(Events.VoiceStateUpdate, (oldState, newState) => {
      const guildId = newState.guild.id;
      if (newState.id === this.client.user?.id) {
        // Invariant-based, not transition-based: check the bot's *current*
        // voice state against the Lavalink player regardless of what
        // oldState.channelId was (it can legitimately be null on a cache
        // miss, which previously let a real disconnect slip past uncleaned).
        void this.dependencies.musicPlayerGateway
          .reconcileVoiceState(guildId)
          .catch((error: unknown) => {
            this.logger.error({ error, guildId }, "Unable to reconcile voice state after update");
          });
      }

      const playerChannelId = this.dependencies.musicPlayerGateway.getVoiceChannelId(guildId);
      if (!playerChannelId) return;
      if (oldState.channelId !== playerChannelId && newState.channelId !== playerChannelId) return;
      const channel = newState.guild.channels.cache.get(playerChannelId);
      if (!channel?.isVoiceBased()) return;
      const humanMemberCount = channel.members.filter((member) => !member.user.bot).size;
      this.dependencies.musicPlayerGateway.handleVoiceChannelOccupancy(
        guildId,
        humanMemberCount,
      );
    });

    // The admin panel repairs itself when its messages or channel go away.
    this.client.on(Events.MessageDelete, (message) => {
      if (message.guildId) this.dependencies.chatConversationService?.excludeInteraction(message.guildId, message.channelId, message.id);
      this.adminPanelService.handleMessagesDeleted(message.guildId, message.channelId, [message.id]);
      if (message.guildId !== null) this.dependencies.campaign.handleMessagesDeleted(message.guildId, message.channelId, [message.id]);
      if (message.guildId !== null) this.forgetDeletedMessages(message.guildId, message.channelId, [message.id]);
    });
    this.client.on(Events.MessageBulkDelete, (messages, channel) => {
      for (const id of messages.keys()) this.dependencies.chatConversationService?.excludeInteraction(channel.guildId, channel.id, id);
      this.adminPanelService.handleMessagesDeleted(channel.guildId, channel.id, [...messages.keys()]);
      this.dependencies.campaign.handleMessagesDeleted(channel.guildId, channel.id, [...messages.keys()]);
      this.forgetDeletedMessages(channel.guildId, channel.id, [...messages.keys()]);
    });
    this.client.on(Events.ChannelDelete, (channel) => {
      if (channel.isDMBased()) return;
      this.dependencies.campaign.handleChannelDeleted(channel.guildId, channel.id);
      void this.adminPanelService.handleChannelDeleted(channel.guildId, channel.id).catch((error: unknown) => {
        this.logger.error({ error, guildId: channel.guildId, channelId: channel.id }, "Unable to handle a deleted admin panel channel");
      });
    });

    // A Games or Parties forum post is a thread; it is made again too.
    this.client.on(Events.ThreadDelete, (thread) => {
      this.dependencies.campaign.handleChannelDeleted(thread.guildId, thread.id);
    });

    this.client.on(Events.GuildDelete, (guild) => {
      this.controlChannelService.handleGuildRemoved(guild.id);
      void this.dependencies.musicPlayerGateway.handleGuildRemoved(guild.id).catch((error: unknown) => {
        this.logger.error({ error, guildId: guild.id }, "Unable to clean up music player after leaving guild");
      });
    });

    this.client.on(Events.GuildMemberAdd, (member) => {
      void this.memberWelcomeService.handleMemberJoin(member).catch((error: unknown) => {
        this.logger.error({ error, guildId: member.guild.id, userId: member.id }, "Unable to process member join");
      });
      void this.dependencies.raidService.handleJoin(member).catch((error: unknown) => {
        this.logger.error({ error, guildId: member.guild.id, userId: member.id }, "Unable to check a join for a raid");
      });
    });

    this.client.on(Events.GuildMemberRemove, (member) => {
      void this.memberDepartureService.handleMemberLeave(member.guild.id, member.id).catch((error: unknown) => {
        this.logger.error({ error, guildId: member.guild.id, userId: member.id }, "Unable to process member departure");
      });
      void this.memberWelcomeService.handleMemberLeave(member).catch((error: unknown) => {
        this.logger.error({ error, guildId: member.guild.id, userId: member.id }, "Unable to process leave announcement");
      });
    });

    this.client.on(Events.GuildMemberUpdate, (oldMember, newMember) => {
      void this.boostTrackingService.handleMemberUpdate(oldMember, newMember).catch((error: unknown) => {
        this.logger.error({ error, guildId: newMember.guild.id, userId: newMember.id }, "Unable to process member update");
      });
    });

    this.client.on(Events.Error, (error) => {
      this.logger.error({ error }, "Discord client error");
    });

    this.client.on(Events.Warn, (message) => {
      this.logger.warn({ message }, "Discord client warning");
    });

    // Proactive waits and actual 429 responses are separate counters; both
    // are aggregated by caller/target rather than logging every retry.
    this.client.rest.on("rateLimited", (info) => {
      this.rateLimitDiagnostics.observe({ kind: "proactive_wait", method: info.method, path: info.url, waitMs: Math.max(info.timeToReset, info.retryAfter, info.sublimitTimeout) });
    });

    // Capture unexpected 429s as well as the proactive REST wait signal.
    this.client.rest.on("response", (request, response) => {
      if (response.status !== 429) return;
      this.rateLimitDiagnostics.observe({ kind: "response_429", method: request.method, path: request.path,
        waitMs: Number(response.headers.get("retry-after")) * 1000 });
    });
  }

  // Mirrors ControlChannelService.handleMessage's own "is this message
  // meant for a music control panel" check — that's what a message typed
  // during startup would otherwise silently fall into (e.g. a play command
  // reaching PlaybackService.enqueue() before Lavalink finishes
  // initializing). Silently dropping such a message would look like the bot
  // ignored the user, so it gets an explicit reply instead. Any other
  // message during startup is dropped without a reply.
  private async replyStartingUpIfControlChannelMessage(message: Message): Promise<void> {
    if (!message.inGuild() || message.author.bot || message.webhookId) return;
    const profile = this.dependencies.guildConfigurationProvider.find(message.guildId);
    if (!profile?.features.music || profile.channels.controlPanel !== message.channelId) return;
    await message.reply("I'm still starting up — please try again in a moment.");
  }
}

export function createDiscordClient(): Client {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildExpressions,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.MessageContent,
      // Privileged intent, needed to receive GuildMemberRemove (member
      // departure cleanup). Must be enabled for this bot application in the
      // Discord Developer Portal, or the gateway connection will be rejected.
      GatewayIntentBits.GuildMembers,
      // Non-privileged — needed for MessageReactionAdd (see the
      // reaction-reply feature). Still must be toggled on for this bot
      // application in the Discord Developer Portal like any other intent.
      GatewayIntentBits.GuildMessageReactions,
    ],
    // Reaction/message/user data for a reaction on an uncached message
    // otherwise arrives as a partial stub with most fields null — these let
    // the MessageReactionAdd handler below call .fetch() on each to get the
    // real data instead of silently operating on missing content.
    partials: [Partials.Message, Partials.Reaction, Partials.User],
    // Discord limits how fast one channel's messages may be edited, and a request
    // waiting out that limit is held by the client. The default 15 s timeout gave
    // up on such an edit, so a card stayed stale while the game had moved on.
    rest: { timeout: 60_000 },
    // Safety net for every send that does not set its own allowedMentions:
    // model output or user-supplied text containing @everyone, @here or a role
    // mention must never ping the server. Role mentions in this codebase are
    // display references (settings, userinfo), not pings. A send that needs
    // more sets allowedMentions explicitly, which overrides this default.
    allowedMentions: { parse: ["users"], repliedUser: true },
  });
}
