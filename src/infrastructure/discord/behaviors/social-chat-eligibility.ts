import { discordMemoryMode } from "./discord-memory-mode.js";
import { allowsDurableWrites } from "../../../application/memory/memory-channel-policy.js";
import { hashContent } from "../../../application/assets/content-hash.js";
import { PermissionFlagsBits, type GuildMember, type Message } from "discord.js";
import { characterSettings } from "../../../application/chat/character-settings.js";
import type { MessageOriginRecord, MessageOriginStore } from "../../../application/chat/message-origin-store.js";
import { ChatPolicy, isExplicitInteraction, isInteraction, type ChatPurpose } from "../../../application/chat/chat-policy.js";
import type { ApplicationConfiguration } from "../../../config/configuration.js";
import type { GuildConfigurationProvider } from "../../../config/guild-configuration-provider.js";
import { isInGameChannel, type IsGameChannel } from "./game-channel-guard.js";
import { mapWithConcurrency } from "../../../application/concurrency/map-with-concurrency.js";
import type { CitedSource } from "../../../application/chat/guarded-conversation-context.js";
import type { MessageRevocationStore } from "../../../application/chat/message-revocation-store.js";
import type { ProvenanceAdmissionGate } from "../../../application/provenance/provenance-admission.js";

export interface SocialEligibility { eligible: boolean; reason: string }

// Discord adapter for the common boundary. No model/content heuristics:
// message origins, game ownership and effective access determine eligibility.
export class SocialChatEligibility {
  private readonly recentUtilitySources = new Set<string>();
  private readonly originCache = new Map<string, { expiresAt: number; value: Promise<MessageOriginRecord | null> }>();
  public readonly policy: ChatPolicy;
  private forgottenSource: ((message: Message) => Promise<boolean>) | null = null;
  private forgottenSources: ((messages: readonly Message[]) => Promise<readonly boolean[]>) | null = null;
  private forgottenCitations: ((guildId: string, channelId: string, sources: readonly CitedSource[]) => Promise<readonly boolean[]>) | null = null;
  public bindGuardedForgetPolicy(check: (message: Message) => Promise<boolean>, batch?: (messages: readonly Message[]) => Promise<readonly boolean[]>,
    cited?: (guildId: string, channelId: string, sources: readonly CitedSource[]) => Promise<readonly boolean[]>): void {
    this.forgottenSource = check; this.forgottenSources = batch ?? null; this.forgottenCitations = cited ?? null;
  }
  public get checksCitedSources(): boolean { return this.forgottenCitations !== null; }
  private revocationStore: MessageRevocationStore | null = null;
  public bindRevocations(store: MessageRevocationStore): void { this.revocationStore = store; }
  public get checksRevocations(): boolean { return this.revocationStore !== null; }
  // The graph admission gate for artifact readers; without it no stored artifact is admitted.
  private gate: ProvenanceAdmissionGate | null = null;
  public bindProvenanceGate(gate: ProvenanceAdmissionGate): void { this.gate = gate; }
  public get provenanceGate(): ProvenanceAdmissionGate | null { return this.gate; }
  // The channel's revocation revision; it rises with every committed revocation there.
  public revocationRevision(guildId: string, channelId: string): Promise<number> {
    return this.revocationStore ? this.revocationStore.revision(guildId, channelId) : Promise.reject(new Error("No revocation store bound."));
  }
  // Committed revocations by message ID in one channel. Throws when the store fails; callers fail closed.
  public async revokedMessages(guildId: string, channelId: string, messageIds: readonly string[]): Promise<readonly boolean[]> {
    if (!this.revocationStore || !messageIds.length) return messageIds.map(() => false);
    return this.revocationStore.revoked(messageIds.map((messageId) => ({ guildId, channelId, messageId })));
  }
  // Forget tombstones for messages a stored proof cites, by ID, author and time, without the message.
  // With no policy bound every source counts as forgotten.
  public async citedSourcesForgotten(guildId: string, channelId: string, sources: readonly CitedSource[]): Promise<readonly boolean[]> {
    if (!sources.length) return [];
    if (!this.forgottenCitations) return sources.map(() => true);
    const result: boolean[] = [];
    for (let index = 0; index < sources.length; index += 500) result.push(...await this.forgottenCitations(guildId, channelId, sources.slice(index, index + 500)));
    if (result.length !== sources.length || result.some((value) => typeof value !== "boolean")) throw new Error("Incomplete forget policy result.");
    return result;
  }
  // The collection opt-out for a cited message's author, by user and current roles.
  public canCollectAuthor(source: Message, userId: string, member: GuildMember | null): boolean {
    const profile = source.guildId ? this.profiles.find(source.guildId) : null;
    return !!profile && this.policy.canCollect(profile, { userId, member });
  }
  public async sourceForgotten(message: Message): Promise<boolean> { return !this.forgottenSource || await this.forgottenSource(message); }
  public async sourcesForgotten(messages: readonly Message[]): Promise<readonly boolean[]> {
    const result = this.forgottenSources ? await this.forgottenSources(messages) : await mapWithConcurrency(messages, 8, (message) => this.sourceForgotten(message));
    if (result.length !== messages.length || result.some((value) => typeof value !== "boolean")) throw new Error("Incomplete forget policy result.");
    return result;
  }
  public async checkBackgroundSource(message: Message, member: GuildMember | null = message.member): Promise<SocialEligibility> {
    if (this.forgottenSource && await this.forgottenSource(message)) return { eligible: false, reason: "forgotten_source" };
    return this.check(message, "background_observation", member);
  }
  public contextPolicyVersion(message: Message): string {
    const profile = message.guildId ? this.profiles.find(message.guildId) : null;
    return hashContent(JSON.stringify(profile ? { chatbot: profile.features.chatbot, history: profile.features.channelHistory,
      memoryMode: this.contextMemoryMode(message), contextEnabled: characterSettings(profile).channelOverrides[message.channelId]?.contextEnabled !== false } : null));
  }
  public contextMemoryMode(message: Message): string { return discordMemoryMode(this.profiles.find(message.guildId ?? "")?.chat.channelMemoryModes ?? {}, message); }
  public hasContextRoleExclusions(source: Message): boolean { return !!(source.guildId && this.profiles.find(source.guildId)?.chat.contextOptOutRoleIds?.length); }
  public async checkGuardedActor(source: Message, member: GuildMember, channelAuthorized = false): Promise<boolean> {
    const profile = source.guildId ? this.profiles.find(source.guildId) : null;
    return !!profile && this.policy.canCollect(profile, { userId: member.id, member }) && (channelAuthorized || await this.canReadHistory(source));
  }
  public canPersistContext(message: Message): boolean {
    const profile = message.guildId ? this.profiles.find(message.guildId) : null;
    return !!profile && allowsDurableWrites(discordMemoryMode(profile.chat.channelMemoryModes, message));
  }
  public canShareContext(message: Message): boolean {
    return this.canPersistContext(message) && !!message.guildId && this.profiles.find(message.guildId)?.chat.sharedMemoryEnabled === true;
  }
  public contextRetention(message: Message): "durable" | "session" | "none" {
    const profile = message.guildId ? this.profiles.find(message.guildId) : null;
    if (!profile) return "none";
    const mode = discordMemoryMode(profile.chat.channelMemoryModes, message);
    return allowsDurableWrites(mode) ? "durable" : mode === "session_only" ? "session" : "none";
  }
  public async checkGuardedSource(message: Message, member: GuildMember | null, current: boolean, channelAuthorized = false, forgotten?: boolean): Promise<SocialEligibility> {
    const reject = (reason: string): SocialEligibility => ({ eligible: false, reason });
    if (!this.forgottenSource) return reject("forget_policy_unavailable");
    if (!message.inGuild()) return reject("not_guild");
    const profile = this.profiles.find(message.guildId);
    if (!profile) return reject("chat_disabled");
    if (!message.author.bot && !this.policy.canCollect(profile, { userId: message.author.id, member })) return reject("context_opt_out");
    if (!channelAuthorized && !(current ? await this.canUseContextChannel(message) : await this.canReadHistory(message, member))) return reject("passive_scope_denied");
    if (!message.author.bot && (forgotten ?? await this.forgottenSource(message))) return reject("source_forgotten");
    if (!profile.features.chatbot) return reject("chat_disabled");
    if (this.recentUtilitySources.has(`${message.guildId}:${message.channelId}:${message.id}`)) return reject("utility_interaction");
    const origin = await this.findOrigin(message.guildId, message.channelId, message.id, true).catch(() => undefined);
    if (origin === undefined) return reject("origin_lookup_failed");
    if (origin && origin.origin !== "chat") return reject("utility_interaction");
    if (message.author.bot && !origin) return reject("utility_or_unknown_bot_output");
    const utilityReply = await this.repliesToUtilityOutput(message, true);
    if (utilityReply === undefined) return reject("origin_lookup_failed");
    if (utilityReply) return reject("utility_interaction");
    return { eligible: true, reason: "eligible" };
  }
  public constructor(
    configuration: ApplicationConfiguration,
    private readonly profiles: GuildConfigurationProvider,
    private readonly origins: MessageOriginStore,
    private readonly isGameChannel: IsGameChannel | null,
  ) { this.policy = new ChatPolicy(configuration); }

  public markUtilitySource(message: Message): void {
    this.originCache.delete(`${message.guildId}:${message.channelId}:${message.id}`);
    if (this.recentUtilitySources.size >= 10_000) this.recentUtilitySources.delete(this.recentUtilitySources.values().next().value!);
    this.recentUtilitySources.add(`${message.guildId}:${message.channelId}:${message.id}`);
  }

  private findOrigin(guildId: string, channelId: string, messageId: string, fresh = false): Promise<MessageOriginRecord | null> {
    if (fresh) return this.origins.find(guildId, channelId, messageId);
    const key = `${guildId}:${channelId}:${messageId}`;
    const cached = this.originCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    if (this.originCache.size >= 10_000) this.originCache.delete(this.originCache.keys().next().value!);
    const value = this.origins.find(guildId, channelId, messageId);
    this.originCache.set(key, { expiresAt: Date.now() + 15_000, value });
    void value.catch(() => this.originCache.delete(key));
    return value;
  }

  public canReadBackground(guildId: string, channelId: string): boolean {
    const profile = this.profiles.find(guildId);
    return !!profile && this.policy.canReadBackground(profile, channelId);
  }

  public async canReadHistory(message: Message, member: GuildMember | null = message.member): Promise<boolean> {
    void member;
    if (!message.inGuild()) return false;
    const profile = this.profiles.find(message.guildId);
    return !!profile?.features.chatbot && profile.features.channelHistory &&
      discordMemoryMode(profile.chat.channelMemoryModes, message) !== "disabled" && characterSettings(profile).channelOverrides[message.channelId]?.contextEnabled !== false &&
      await this.canUseContextChannel(message, true);
  }

  public async canUseContextChannel(message: Message, history = false): Promise<boolean> {
    return !!message.guildId && this.profiles.find(message.guildId)?.features.chatbot === true && this.botCanReadChannel(message, history) &&
      !await isInGameChannel(message, this.isGameChannel);
  }

  public botCanReadChannel(message: Message, history = true): boolean {
    if (!message.inGuild()) return false;
    const me = message.guild?.members.me;
    const permissions = me && message.channel && "permissionsFor" in message.channel ? message.channel.permissionsFor(me) : null;
    return !!permissions?.has(PermissionFlagsBits.ViewChannel) && (!history || permissions.has(PermissionFlagsBits.ReadMessageHistory));
  }

  public collectionPolicyCurrent(message: Message, authorIds: readonly string[], history: boolean, memoryMode: string): boolean {
    const profile = message.guildId ? this.profiles.find(message.guildId) : null;
    if (!profile?.features.chatbot || discordMemoryMode(profile.chat.channelMemoryModes, message) !== memoryMode || !this.botCanReadChannel(message, history)) return false;
    if (history && (!profile.features.channelHistory || characterSettings(profile).channelOverrides[message.channelId]?.contextEnabled === false)) return false;
    return authorIds.every((id) => this.policy.canCollect(profile, { userId: id,
      member: message.guild?.members.cache?.get(id) ?? (id === message.author.id ? message.member : null) }));
  }

  // Discord adapter over the common ChatPolicy. Gateway caches carry current
  // roles/permissions; origin, game ownership and source admission are async.
  public admission(message: Message, purpose: ChatPurpose = "direct_mention", member: GuildMember | null = message.member): SocialEligibility {
    if (!message.inGuild()) return { eligible: false, reason: "not_guild" };
    const profile = this.profiles.find(message.guildId);
    if (!profile) return { eligible: false, reason: "chat_disabled" };
    if (!(isInteraction(purpose) && isExplicitInteraction(purpose)) && discordMemoryMode(profile.chat.channelMemoryModes, message) === "disabled")
      return { eligible: false, reason: "memory_disabled" };
    const admission = this.policy.admit(profile, message.channelId, purpose, { userId: message.author.id, bot: message.author.bot, member });
    return admission.admitted ? { eligible: true, reason: "eligible" } : { eligible: false, reason: admission.reason };
  }

  public async check(message: Message, purpose: ChatPurpose = "direct_mention", member: GuildMember | null = message.member): Promise<SocialEligibility> {
    const policy = this.admission(message, purpose, member);
    if (!policy.eligible) return policy;
    const reject = (reason: string): SocialEligibility => ({ eligible: false, reason });
    if (!message.inGuild()) return reject("not_guild");
    if (await isInGameChannel(message, this.isGameChannel)) return reject("game_channel");
    if (this.recentUtilitySources.has(`${message.guildId}:${message.channelId}:${message.id}`)) return reject("utility_interaction");
    const origin = await this.findOrigin(message.guildId, message.channelId, message.id).catch(() => undefined);
    if (origin === undefined) return reject("origin_lookup_failed");
    if (origin && origin.origin !== "chat") return reject("utility_interaction");
    if (message.author.bot && !origin) return reject("utility_or_unknown_bot_output");
    const utilityReply = await this.repliesToUtilityOutput(message);
    if (utilityReply === undefined) return reject("origin_lookup_failed");
    if (utilityReply) return reject("utility_interaction");
    return { eligible: true, reason: "eligible" };
  }

  // A reply to the bot's own non-chat output (link fixes, game narration,
  // panels) belongs to that utility, not to chat: no reaction, no context.
  // A typed mention can still ask chat directly. Unknown bot output cannot.
  private async repliesToUtilityOutput(message: Message, fresh = false): Promise<boolean | undefined> {
    const target = message.reference?.messageId;
    if (message.author.bot || !target || message.reference?.channelId && message.reference.channelId !== message.channelId ||
        message.reference?.guildId && message.reference.guildId !== message.guildId) return false;
    const botId = message.client?.user?.id;
    if (botId && (message.content.includes(`<@${botId}>`) || message.content.includes(`<@!${botId}>`))) return false;
    const origin = await this.findOrigin(message.guildId!, message.channelId, target, fresh).catch(() => undefined);
    if (origin === undefined) return undefined;
    // Discord may omit both the reply ping and the cached target author.
    // A recorded utility origin remains authoritative in either case.
    if (origin) return origin.origin !== "chat";
    return !!(message.mentions?.repliedUser ?? message.channel?.messages?.cache?.get(target)?.author)?.bot;
  }
}
