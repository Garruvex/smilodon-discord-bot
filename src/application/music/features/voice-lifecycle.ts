import type { GuildConfigurationProvider } from "../../../config/guild-configuration-provider.js";

// The parts of a GuildPlayer the lifecycle rules act on.
export interface LifecyclePlayer {
  readonly guildId: string;
  readonly current: unknown;
  readonly upcoming: readonly unknown[];
  readonly paused: boolean;
  pause(): void;
  resume(): void;
  destroy(reason: string): void;
}

interface GuildState {
  twentyFourSeven: boolean;
  autoPaused: boolean;
  emptyQueueTimer: NodeJS.Timeout | null;
  emptyChannelTimer: NodeJS.Timeout | null;
}

// When the bot leaves, pauses or stays (plan §3.4): the empty-queue and
// empty-channel timers, auto-pause and resume, and 24/7 mode, following
// each server's music settings. Moved from the old Lavalink gateway.
export class VoiceLifecycleService {
  private readonly guilds = new Map<string, GuildState>();

  public constructor(private readonly guildConfigurationProvider: GuildConfigurationProvider) {}

  public isTwentyFourSeven(guildId: string): boolean {
    return this.guilds.get(guildId)?.twentyFourSeven ?? false;
  }

  public toggleTwentyFourSeven(player: LifecyclePlayer): boolean {
    const state = this.state(player.guildId);
    state.twentyFourSeven = !state.twentyFourSeven;
    if (state.twentyFourSeven) this.clearTimer(state, "emptyQueueTimer");
    else this.queueEnded(player);
    return state.twentyFourSeven;
  }

  public trackStarted(guildId: string): void {
    const state = this.guilds.get(guildId);
    if (state) this.clearTimer(state, "emptyQueueTimer");
  }

  // Leaves after the configured delay once nothing is left to play, unless
  // 24/7 is on or the server stays connected.
  public queueEnded(player: LifecyclePlayer): void {
    const state = this.state(player.guildId);
    const profile = this.guildConfigurationProvider.find(player.guildId);
    if (!profile || player.current || player.upcoming.length > 0 || state.twentyFourSeven) return;
    if (profile.music.emptyQueueAction === "stay_connected") return;
    this.clearTimer(state, "emptyQueueTimer");
    state.emptyQueueTimer = setTimeout(() => player.destroy("Queue remained empty"), profile.music.emptyQueueDelayMs);
    state.emptyQueueTimer.unref();
  }

  public channelOccupancy(player: LifecyclePlayer, humanMemberCount: number): void {
    const profile = this.guildConfigurationProvider.find(player.guildId);
    if (!profile) return;
    const state = this.state(player.guildId);
    if (humanMemberCount > 0) {
      this.clearTimer(state, "emptyChannelTimer");
      if (profile.music.resumeWhenOccupied && state.autoPaused) {
        state.autoPaused = false;
        player.resume();
      }
      return;
    }
    if (state.twentyFourSeven || profile.music.emptyChannelAction === "continue") return;
    this.clearTimer(state, "emptyChannelTimer");
    state.emptyChannelTimer = setTimeout(() => {
      state.emptyChannelTimer = null;
      if (profile.music.emptyChannelAction === "pause") {
        if (player.paused) return;
        state.autoPaused = true;
        player.pause();
      } else {
        player.destroy("Voice channel became empty");
      }
    }, profile.music.emptyChannelGracePeriodMs);
    state.emptyChannelTimer.unref();
  }

  public clear(guildId: string): void {
    const state = this.guilds.get(guildId);
    if (state) {
      this.clearTimer(state, "emptyQueueTimer");
      this.clearTimer(state, "emptyChannelTimer");
    }
    this.guilds.delete(guildId);
  }

  private state(guildId: string): GuildState {
    let state = this.guilds.get(guildId);
    if (!state) {
      state = { twentyFourSeven: false, autoPaused: false, emptyQueueTimer: null, emptyChannelTimer: null };
      this.guilds.set(guildId, state);
    }
    return state;
  }

  private clearTimer(state: GuildState, key: "emptyQueueTimer" | "emptyChannelTimer"): void {
    const timer = state[key];
    if (timer) clearTimeout(timer);
    state[key] = null;
  }
}
