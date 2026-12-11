import { PlaybackService } from "../application/music/playback-service.js";
import { PlayCommand } from "../infrastructure/discord/commands/music/play-command.js";
import { PlayNextCommand } from "../infrastructure/discord/commands/music/playnext-command.js";
import { PauseCommand } from "../infrastructure/discord/commands/music/pause-command.js";
import { ResumeCommand } from "../infrastructure/discord/commands/music/resume-command.js";
import { StopCommand } from "../infrastructure/discord/commands/music/stop-command.js";
import { SkipCommand } from "../infrastructure/discord/commands/music/skip-command.js";
import { SkipToCommand } from "../infrastructure/discord/commands/music/skipto-command.js";
import { PreviousCommand } from "../infrastructure/discord/commands/music/previous-command.js";
import { ShuffleCommand } from "../infrastructure/discord/commands/music/shuffle-command.js";
import { QueueCommand } from "../infrastructure/discord/commands/music/queue-command.js";
import { QueuePageComponentHandler } from "../infrastructure/discord/components/queue-page-component-handler.js";
import { LoopCommand } from "../infrastructure/discord/commands/music/loop-command.js";
import { VolumeCommand } from "../infrastructure/discord/commands/music/volume-command.js";
import { AutoplayCommand } from "../infrastructure/discord/commands/music/autoplay-command.js";
import { TwentyFourSevenCommand } from "../infrastructure/discord/commands/music/twenty-four-seven-command.js";
import { FiltersCommand } from "../infrastructure/discord/commands/music/filters-command.js";
import { SaveCommand } from "../infrastructure/discord/commands/music/save-command.js";
import { SeekCommand } from "../infrastructure/discord/commands/music/seek-command.js";
import { ReplayCommand } from "../infrastructure/discord/commands/music/replay-command.js";
import { MoveCommand } from "../infrastructure/discord/commands/music/move-command.js";
import type { MusicPlayerGateway } from "../application/music/music-player-gateway.js";
import type { GuildConfigurationProvider } from "../config/guild-configuration-provider.js";
import type { CommandRegistry } from "../application/commands/command-registry.js";
import type { ComponentRegistry } from "../application/components/component-registry.js";

// The music commands and the queue pager, in the order they are listed in /help and registered with Discord.
export function registerMusicCommands(
  commandRegistry: CommandRegistry,
  componentRegistry: ComponentRegistry,
  musicPlayerGateway: MusicPlayerGateway,
  guildConfigurationProvider: GuildConfigurationProvider,
): PlaybackService {
  const playbackService = new PlaybackService(musicPlayerGateway);
  commandRegistry.register(new PlayCommand(playbackService, guildConfigurationProvider));
  commandRegistry.register(new PlayNextCommand(playbackService, guildConfigurationProvider));
  commandRegistry.register(new PauseCommand(playbackService, guildConfigurationProvider));
  commandRegistry.register(new ResumeCommand(playbackService, guildConfigurationProvider));
  commandRegistry.register(new StopCommand(playbackService, guildConfigurationProvider));
  commandRegistry.register(new SkipCommand(playbackService, guildConfigurationProvider));
  commandRegistry.register(new SkipToCommand(playbackService));
  commandRegistry.register(new PreviousCommand(playbackService, guildConfigurationProvider));
  commandRegistry.register(new ShuffleCommand(playbackService, guildConfigurationProvider));
  commandRegistry.register(new QueueCommand(playbackService, guildConfigurationProvider));
  componentRegistry.register(new QueuePageComponentHandler(playbackService, guildConfigurationProvider));
  commandRegistry.register(new LoopCommand(playbackService));
  commandRegistry.register(new VolumeCommand(playbackService, guildConfigurationProvider));
  commandRegistry.register(new AutoplayCommand(playbackService));
  commandRegistry.register(new TwentyFourSevenCommand(playbackService));
  commandRegistry.register(new FiltersCommand(playbackService));
  commandRegistry.register(new SaveCommand(playbackService));
  commandRegistry.register(new SeekCommand(playbackService));
  commandRegistry.register(new ReplayCommand(playbackService));
  commandRegistry.register(new MoveCommand(playbackService));
  return playbackService;
}
