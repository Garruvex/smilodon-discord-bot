# Replacing Lavalink with an in-process music backend

Status: design plus proof of concept (PoC), 2026-12-09. The PoC is behind
`MUSIC_BACKEND=native`, and `lavalink` stays the default. §3 is the module
design the real implementation follows, §6 the build order, and §9 says
what was and wasn't verified.

## 1. Why

Measured on the live host, each bot (Yohta, Pinecone) uses about **165 MB**
and the shared Lavalink 4 container uses about **660 MB while idle**
(`_JAVA_OPTIONS: -Xms256m -Xmx768m` in `compose.example.yaml`). Lavalink is
also the hardest part of the stack to run:

- The youtube-source plugin has to stay pinned to a snapshot build because
  stable releases fall behind YouTube changes. Old snapshots get pruned and
  start returning 404 on startup (see the comment in `lavalink/application.yml`).
- It depends on a third-party remote cipher server (`cipher.kikkia.dev`) and
  a YouTube OAuth refresh token.
- An upstream youtube-source bug cuts livestreams off. The fix (PR #214) is
  still unmerged.
- Three plugins (youtube-source, LavaSrc, LavaLyrics) ship on their own
  release schedules.

The goal: play audio from inside each bot process with `@discordjs/voice`,
resolve sources with `yt-dlp`, transcode with `ffmpeg`, prefetch queued
tracks so there is no gap, keep Spotify links working through metadata
matching, and drop the Lavalink container.

Hard constraints:

- **No audio from Spotify's own streams.** Spotify links resolve through the
  Web API to metadata only, then get matched to a playable YouTube or
  SoundCloud source. This is the model LavaSrc uses today. No librespot, no
  DRM workaround, nothing that touches Spotify CDN audio. The same applies to
  Apple Music and Deezer.
- **Temporary cache only.** Prefetched audio lives in a short-lived temp
  directory with a TTL and a size cap, and it is wiped on startup. There is
  no persistent library of copyrighted audio.

## 2. What the bot uses from Lavalink today

The application layer only talks to `MusicPlayerGateway`
(`src/application/music/music-player-gateway.ts`). `PlaybackService`, the
control panel, presence and chat use that interface and `MusicEventBus`,
never `lavalink-client` directly. Because of that, the replacement is a
second implementation of the same interface, and nothing above it changes.
Everything Lavalink-specific is in `src/infrastructure/lavalink/`
(`lavalink-player-gateway.ts`, about 1,370 lines, and
`lavalink-auto-queue.ts`) and `lavalink/application.yml`.

Legend: **Kept** means the behaviour stays the same in the native backend.
**Replaced** means the same behaviour is reimplemented without Lavalink.
**Dropped** means it is not carried over.

| Capability | How Lavalink does it today | Native backend | Verdict | In PoC? |
|---|---|---|---|---|
| Voice connection | `LavalinkManager` and `sendToShard`. Raw `VOICE_*` packets are forwarded through `acceptDiscordGatewayPayload`. | `joinVoiceChannel` with `guild.voiceAdapterCreator`. discord.js routes voice packets itself, so `acceptDiscordGatewayPayload` becomes a no-op. Includes DAVE E2EE (`@snazzah/davey`) and AES-GCM from Node crypto. | Replaced | Yes |
| Permission/stage checks | `assertBotCanJoinVoiceChannel`, `prepareStageChannel` | Same code. Stage unsuppress is not ported yet. | Kept | Permission check only |
| Text search | `spsearch:` first, `ytsearch:` as fallback (`searchWithFallback`) | `yt-dlp ytsearch1:<q>`. Spotify-first search moves to the Web API matcher (§4.3). | Replaced | YouTube search only |
| Direct URLs (YouTube, SoundCloud, Bandcamp, Twitch, Vimeo, Nico) | youtube-source plus Lavaplayer's built-in sources | yt-dlp extractors, restricted to a host allowlist | Replaced | Yes |
| New sources: Bilibili, Mixcloud, files uploaded to Discord | Not available today (Discord attachments only through the generic `http` source) | yt-dlp extractors. Discord files only from `cdn.discordapp.com`/`media.discordapp.net` `/attachments/` paths over https. See §4.2a. | New | Yes (allowlist) |
| Generic `http` source (any URL) | Lavaplayer `http: true` | **Dropped on purpose.** Letting yt-dlp or ffmpeg fetch any URL a user pastes is SSRF into the compose network (Postgres, the Docker host, cloud metadata). Unlisted hosts are refused. | Dropped | Enforced |
| Playlists/albums | Lavalink `loadType: "playlist"`, capped at 6 by `*LoadLimit` | `yt-dlp --flat-playlist -J` with the same cap, plus Spotify Web API for Spotify playlists and albums | Replaced | No (`--no-playlist`) |
| Spotify/Apple Music links | LavaSrc: metadata from the Web API, then `ytsearch:"ISRC"`, `ytsearch:%QUERY%`, `scsearch:%QUERY%` | Same mirror model, done in-process (§4.3) | Replaced | Refused with "nothing playable" |
| Play/queue/skip/skipTo/previous | `lavalink-client` queue | In-process queue per guild | Replaced | Yes |
| Pause/resume | Lavalink player | `AudioPlayer.pause/unpause` | Replaced | Yes |
| Seek/replay | Lavalink seek | Restart ffmpeg with input-side `-ss` (an HTTP range request) | Replaced | Yes |
| Volume (0–`maximum`) | Lavalink volume filter | ffmpeg `volume=` filter, applied by restarting at the current position. A later option is `inlineVolume` with a JS Opus encoder (§4.5). | Replaced | Yes |
| Repeat off/track/queue | `setRepeatMode` | Handled in `advance()` | Replaced | Yes |
| Shuffle/remove/move/clear | `player.queue.*` | Array operations | Replaced | Yes |
| Filter presets (nightcore, vaporwave, bassboost, pop, 8D, karaoke, vibrato, tremolo) | `filterManager` | ffmpeg `-af` chains (§4.5). Speed-changing presets also scale the position clock. | Replaced | Only `off`. Others throw `MusicBackendUnsupportedError`. |
| Autoqueue and vote | `LavalinkAutoQueue`: YouTube `RD<id>` mix playlist, or a text search through spsearch/ytsearch | The same queries through yt-dlp (`--flat-playlist` on the `RD` mix URL) | Replaced | Throws unsupported |
| Synced lyrics, primary source | Our own LRCLIB, then NetEase (`synced-lyrics-client.ts`), already independent of Lavalink | Unchanged. It only needs title, author and duration. | Kept | Not wired yet |
| Synced lyrics, fallback | LavaLyrics plugin pushing `LyricsLine`/`LyricsNotFound`, sourced from YouTube | Dropped at first. If it turns out to be needed, YouTube's timed captions can be fetched with `yt-dlp --write-subs`. | Dropped | — |
| Lyrics cache | `LyricsCacheStore` (database) | Unchanged | Kept | — |
| Events (`trackStart`, `queueEnd`, `playerDestroy`, `trackError`) | `lavalink-client` events, mapped to `MusicEventBus` | `AudioPlayer` Idle/error and `VoiceConnection` Disconnected, mapped to the same `MusicEventBus` reasons | Replaced | Yes |
| Empty-queue / empty-channel timers, 24/7, auto-pause when alone | Gateway timers | Port the same timer code | Replaced | 24/7 flag only. Timers not ported. |
| Voice reconciliation (`reconcileVoiceState`, disconnect cleanup) | Gateway | Same logic | Kept | Yes |
| Play history | Gateway map | Same | Kept | Yes |
| Node health/reconnect | `nodeManager` connect/disconnect/error | Not needed, since there is no node | Dropped | — |
| `trackStuckThresholdMs`, `useSeekGhosting` | Lavalink | ffmpeg `-reconnect*` options, plus a watchdog on stdout stalls | Replaced | `-reconnect` only |

## 3. Module design

The proof of concept copied the Lavalink gateway's shape: one large class
behind the large `MusicPlayerGateway` interface. That proved the pieces
(voice, yt-dlp, ffmpeg) work together, but it is not the shape to keep.
Since Lavalink is being removed, the native backend is built as a proper
music module: small parts that each own one job, can be tested on their
own, and only touch Discord, ffmpeg or the network where they have to.

### 3.1 Principles

- **Follow the repo's layers.** Pure logic lives in `src/domain/music`.
  Orchestration, the source interfaces and the features (autoqueue, lyrics,
  timers) live in `src/application/music`. Anything that spawns a process,
  opens a socket or calls a web API lives in `src/infrastructure/native-music`.
  Imports only go downward: infrastructure may import application and
  domain, application may import domain, never the reverse.
- **One owner per piece of state.** The queue owns order and history. The
  playback session owns the voice connection, ffmpeg and the position clock.
  The cache owns temp files. No other module keeps its own copy.
- **Features listen to events.** Autoqueue, lyrics and the voice-channel
  timers subscribe to player events and call player methods. They don't
  live inside the player class, which is what made the Lavalink gateway
  grow to about 1,370 lines.
- **Serializable boundaries where a split is possible.** The resolver and
  cache interfaces only pass plain data (JSON-safe), so either can move to
  its own container later (§3.8) without changing their callers.
- **Everything except the session and the yt-dlp/HTTP clients is testable
  without Discord, ffmpeg or the network.**

### 3.2 Module map

```
src/application/music  (existing, unchanged)
  PlaybackService · commands · control panel · presence · MusicEventBus
        │  MusicPlayerGateway
        ▼
src/infrastructure/native-music
  NativeMusicGateway (thin adapter: maps calls, builds snapshots)
        │
src/application/music/player
  GuildPlayer (one per server: orchestrates the parts below)
   ├── MusicQueue            src/domain/music        pure
   ├── TrackResolver         interface ──► InProcessTrackResolver (now)
   │     └── SourceRegistry  + Matcher               HttpTrackResolver (later)
   ├── TrackCache            interface ──► TempFileTrackCache
   └── PlaybackSession       interface ──► VoicePlaybackSession
                                           (@discordjs/voice + ffmpeg)
  Features, subscribed to GuildPlayer events:
   AutoQueueService · PlaybackLyricsService · VoiceLifecycleService
```

### 3.3 The modules

**`MusicQueue`** (`src/domain/music/music-queue.ts`, pure)

Owns the current item, the upcoming items, the previous stack (for
`previous`), play history and repeat mode. Every queue control the bot has
today is a method here: add, add many, `next("finished" | "skipped")`,
`previous()`, `skipTo`, `remove`, `move`, `clear`, `shuffle(random)` (random
source injected, so tests are deterministic), `setRepeat`. It returns the
item to play next and never starts playback itself. Repeat rules (track
repeats only on "finished", queue repeat appends the finished item) live
here and nowhere else.

Tests: unit tests for every method and repeat mode, including the edge
cases the Lavalink gateway handles today (skip-to past the end, previous
with an empty stack, move to the same position).

**`SourceRegistry`** (interfaces in `src/application/music/sources`,
implementations in infrastructure)

```ts
interface PlayableSource {
  readonly id: string;                       // "youtube", "bilibili", "discord"
  accepts(url: URL): boolean;                // exact host rules
  resolve(url: URL, signal: AbortSignal): Promise<ResolvedTrack[]>;
  search?(text: string, limit: number, signal: AbortSignal): Promise<TrackCandidate[]>;
}

interface MetadataSource {
  readonly id: string;                       // "spotify", "kkbox"
  accepts(url: URL): boolean;
  lookup(url: URL, signal: AbortSignal): Promise<SongInfo[]>;     // 1 song, or ≤ the playlist cap
  search?(text: string, limit: number, signal: AbortSignal): Promise<SongInfo[]>;
}

type Route =
  | { kind: "playable"; source: PlayableSource; url: URL }
  | { kind: "metadata"; source: MetadataSource; url: URL }
  | { kind: "search"; text: string }
  | { kind: "refused"; host: string };
```

The registry is built at startup from the sources switched on in
`MUSIC_SOURCES` and has one main method, `route(query) → Route`. A link
whose host no enabled source accepts is refused. That is how the allowed-site
list is derived from the enabled sources rather than kept as a separate,
hand-written list, so turning off a source also stops its links from being
fetched. Startup fails if the search or match order names a source that
isn't enabled, or one that can't search.

Tests: routing for every source, refusal of unknown and disabled hosts,
config validation.

**`Matcher`** (`src/application/music/sources/matcher.ts`)

Turns a `SongInfo` from a metadata source into a playable candidate by
walking `MUSIC_MATCH_ORDER` (for example ISRC search on YouTube, then
title search on YouTube, then SoundCloud). The scoring is a pure function:
duration tolerance, cleaned title and artist (reusing `cleanArtistName` and
the title cleaning in `synced-lyrics-client.ts`), and a preference for
official audio uploads (§4.3). The searches themselves go through the
`PlayableSource.search` methods it is given.

Tests: the scoring against recorded real search results, including covers,
live versions, lyric videos and "Topic" uploads.

**`TrackResolver`** (interface in application; `InProcessTrackResolver` in
infrastructure)

```ts
interface TrackResolver {
  // A /play query or link → the tracks to queue (one, or a capped playlist).
  resolveQuery(query: string, signal: AbortSignal): Promise<ResolvedQuery>;
  // A fresh playable input for an item whose media URL expired or dropped.
  refresh(item: QueueItemRef, signal: AbortSignal): Promise<PlaybackInput>;
  // Search only (autoqueue candidates, rerolls).
  search(text: string, limit: number, signal: AbortSignal): Promise<TrackCandidate[]>;
}

type PlaybackInput =
  | { kind: "file"; path: string }                                  // from the cache
  | { kind: "url"; url: string; headers: Record<string, string>; isLive: boolean };
```

The in-process version uses the registry, the matcher and yt-dlp, with a
semaphore of 2 yt-dlp processes. The PoC's `yt-dlp-resolver.ts` becomes the
shared yt-dlp client that the YouTube, SoundCloud, Bilibili, Mixcloud and
Discord sources use. Every input and output is plain data, so an
`HttpTrackResolver` that calls a resolver container (§3.8) can replace it
without the player noticing.

**`TrackCache`** (interface in application; `TempFileTrackCache` in
infrastructure)

```ts
interface TrackCache {
  prefetch(items: readonly QueueItemRef[]): void;   // keeps only these warm (the next 1–2)
  input(item: QueueItemRef): PlaybackInput | null;  // a finished file, or null
  release(item: QueueItemRef): void;                // done with it (respects repeat/previous)
}
```

It owns the temp directory, the TTL, the size cap and the startup/shutdown
wipe (§4.4). It never plays anything. If the resolver moves to its own
container, the cache moves with it, and `input` returns an internal URL
instead of a file path.

Tests: eviction by TTL, size and release; partial files never returned;
startup wipe. These run against a temporary directory, with a fake
downloader.

**`PlaybackSession`** (interface in application; `VoicePlaybackSession` in
infrastructure)

One per server. It owns the `VoiceConnection`, the `AudioPlayer`, the
running ffmpeg process and the position clock (start offset × filter speed
factor).

```ts
interface PlaybackSession {
  play(input: PlaybackInput, options: { startMs: number; volume: number; filter: MusicFilterPreset }): Promise<void>;
  pause(): void;
  resume(): void;
  restart(options: Partial<{ startMs: number; volume: number; filter: MusicFilterPreset }>): Promise<void>; // seek / volume / filter
  stop(): void;
  destroy(): void;
  readonly positionMs: number;
  readonly status: "idle" | "playing" | "paused";
  on(event: "ended", listener: (reason: "finished" | "error" | "stream-dropped") => void): this;
  on(event: "disconnected", listener: () => void): this;
}
```

It knows nothing about queues or tracks. It reports why audio stopped:
"stream-dropped" (a livestream's ffmpeg exited early) is a separate reason
from "finished", so the player can re-resolve instead of skipping. It also
runs the stall watchdog (no audio data for 10 s means "error").

Tests: a fake `AudioPlayer` and a fake ffmpeg process check the
end-reason mapping, that a restart doesn't count as "finished", and the
position clock with speed-changing filters. Real audio is only checked
live (§6 stage 2).

**`GuildPlayer`** (`src/application/music/player`)

The orchestrator for one server, and the only module that knows all the
others. On "ended" it asks the queue for the next item. For that item it
takes the cache's file or asks the resolver for a fresh input, then tells
the session to play. After every queue change it tells the cache which items
to keep warm. For a livestream "stream-dropped" it re-resolves and restarts,
giving up after 3 failures in 5 minutes. It emits the player events in
§3.5 and translates them into today's `MusicEventBus` reasons.

Tests: all of it runs against the fakes above, for example "track ends →
next plays from cache", "cache miss → resolver refresh", "live drop →
re-resolve, then give up", "skip during resolve".

**Features** (`src/application/music/features`)

- **`AutoQueueService`**: the vote state (tally, lock window, rerolls) and
  candidate discovery from `LavalinkAutoQueue` (YouTube mix playlist, text
  search, recent-track exclusion), now searching through
  `TrackResolver.search`. It hooks into the player's "queue about to run
  out" event and queues the winner.
- **`PlaybackLyricsService`**: lookup, the bounded retries, the in-flight
  sharing, the cache and the line windowing (`selectLyricLines`), all
  existing code. It reads the position from the player.
- **`VoiceLifecycleService`**: the empty-queue and empty-channel timers,
  auto-pause when the channel empties and resume when someone returns, and
  24/7 mode.

This logic is **moved, not rewritten**. It is copied out of
`LavalinkPlayerGateway` together with its existing tests, then adjusted to
the player's events. The Lavalink gateway itself stays frozen (bug fixes
only) until it is deleted, so the rewrite doesn't also have to refactor
code that is going away.

**`NativeMusicGateway`** (`src/infrastructure/native-music`)

A thin adapter that implements `MusicPlayerGateway` for the existing
commands, panel and presence. It finds or creates the `GuildPlayer`,
forwards each call to it or to a feature, and builds `MusicPlayerSnapshot`
from the player, lyrics and vote state. It holds no state of its own.

### 3.4 Dependency rules (enforced by a test)

- `src/domain/music` imports nothing outside the domain.
- `src/application/music/**` never imports `@discordjs/voice`,
  `node:child_process`, `lavalink-client` or anything under
  `src/infrastructure`.
- Only `src/infrastructure/native-music` imports `@discordjs/voice` or
  spawns processes.

An architecture test in `tests/architecture/` checks these rules, in the
same style as the existing domain-boundary tests.

### 3.5 Player events

| Event | Emitted when | Used by |
|---|---|---|
| `trackStarted(item)` | A new item starts (not on seek, volume or filter restarts) | Lyrics, presence, the panel (`track_started`) |
| `queueChanged` | Anything changes the queue | Cache prefetch, the panel (`queue_changed`) |
| `queueRunningOut(item)` | The last queued item starts, or is about to end | Autoqueue (opens the vote, queues the winner) |
| `queueEnded` | Nothing is left to play | Voice lifecycle (empty-queue timer) |
| `paused` / `resumed` / `volumeChanged` | Those controls | The panel |
| `destroyed(reason)` | Stop, disconnect, server removed | All features clear their per-server state |

### 3.6 Configuration for the registry

| Variable | Example | Meaning |
|---|---|---|
| `MUSIC_SOURCES` | `youtube,soundcloud,bilibili,mixcloud,discord,spotify` | Which sources are switched on. Also defines the allowed sites. |
| `MUSIC_SEARCH_ORDER` | `spotify,youtube` | Which services a typed search tries, in order. |
| `MUSIC_MATCH_ORDER` | `youtube-isrc,youtube,soundcloud` | Where song-info links are matched to a playable copy. |
| `MUSIC_RESOLVER` | `in-process` | `in-process`, or `http` together with `MUSIC_RESOLVER_URL` and a shared token (§3.8). |

These are bot-wide environment settings, not per-server settings: which
sites the bot fetches from is a security decision for whoever runs it. A
per-server search order could be added later if servers want different
defaults.

### 3.7 What happens on `/play`

1. `PlaybackService` checks voice channel, rate limit and DJ rules, as
   today.
2. `NativeMusicGateway` gets the server's `GuildPlayer`, creating it and
   the session (joining voice) if needed.
3. `TrackResolver.resolveQuery`: the registry routes the query, and then:
   - a playable link goes to its source;
   - a song-info link goes to its metadata source and then the matcher;
   - text goes through the search order;
   - an unknown site is refused.
4. The items go into `MusicQueue`. If nothing was playing, the player
   starts the first one. Either way the cache is told to prefetch the next
   1–2 items.
5. The session plays from the cached file if there is one, or from the
   resolved URL. When the track ends, it reports "finished" and the player
   moves to the next item.

### 3.8 The resolver as its own container (optional, later)

The `TrackResolver` and `TrackCache` interfaces can be served over HTTP by
a small resolver container that both bots share. Its endpoints are
`POST /resolve`, `POST /refresh`, `POST /search`, `POST /prefetch` and
`GET /cache/:key`, protected by a shared token.

Network layout: Postgres is only on a `data` network; the resolver is only
on a `music` network (plus internet egress); the bots are on both. Even a
link that gets past the site list can't reach Postgres, because the
process fetching it has no route there.

Gains: one yt-dlp install to update, one cache and one Spotify token for
both bots, and yt-dlp's Python processes out of the bot containers. Cost:
one more small container and a few milliseconds per lookup. This is a
config change (`MUSIC_RESOLVER=http`) plus the container, not a redesign,
so it can wait until the isolation is wanted.

### 3.9 What happens to the PoC code

| PoC file | Becomes |
|---|---|
| `yt-dlp-resolver.ts` | The shared yt-dlp client used by the yt-dlp-based `PlayableSource`s. Its host list is replaced by each source's `accepts`. |
| `ffmpeg-opus-stream.ts` | Used as-is by `VoicePlaybackSession`, plus the filter chains. |
| `native-player-gateway.ts` | Split into `MusicQueue`, `VoicePlaybackSession`, `GuildPlayer` and `NativeMusicGateway`, then deleted. |
| `MUSIC_BACKEND`, `YT_DLP_PATH`, `FFMPEG_PATH` | Kept. `MUSIC_BACKEND` is removed together with Lavalink. |
| PoC unit tests | Kept, moved next to the modules they test. |

### 3.10 Slimming the interface once Lavalink is gone

`MusicPlayerGateway` was shaped around Lavalink. After Lavalink is removed
(§6 stage 6), `acceptDiscordGatewayPayload` goes away (discord.js routes
voice packets itself), the Lavalink wording in its comments goes, and the
autoqueue and lyrics calls can point at their feature services directly
instead of passing through the gateway. That cleanup waits until then,
because both backends implement the interface until then.

## 4. Mechanics

How the modules in §3 do their work: encoding, yt-dlp, the sources in scope,
Spotify matching, the cache, filters, livestreams, keeping yt-dlp current,
bot checks, and resource use.

### 4.1 Process and encoding

- There is one `AudioPlayer` and one `VoiceConnection` per guild, inside the
  bot process.
- There is one ffmpeg child process per playing track. It writes **Ogg Opus
  at 48 kHz, stereo, 128 kbps** (`-c:a libopus -f ogg -page_duration 20000`).
  `@discordjs/voice` demuxes Ogg in JavaScript (prism-media) and sends the
  Opus packets unchanged, so **no Opus encoder runs in Node**, and neither
  `@discordjs/opus` nor `opusscript` is needed. ffmpeg's libopus does the
  encoding outside the Node event loop.
- The one cost of this choice: volume and filter changes restart ffmpeg at
  the current position (about 100–300 ms of re-buffering). Lavalink also
  rebuilds its pipeline on filter changes. If restarting on volume changes
  feels bad in practice, switch to PCM output (`-f s16le`) with
  `inlineVolume: true` and `opusscript`. That costs roughly 2–5 % of a core
  per stream in JavaScript, so it is not the default.

### 4.2 Resolution with yt-dlp (YouTube, SoundCloud, others)

- Text queries become `ytsearch1:<query>`. SoundCloud (`scsearch1:`) is the
  fallback for Spotify matches only.
- URLs are accepted only for allowlisted hosts (§2). Every call uses
  `--ignore-config`, passes the target after `--`, and runs through
  `execFile` with an argument array, never a shell.
- `-J --format "bestaudio[acodec=opus]/bestaudio/best[height<=480]/best"`
  returns metadata and a deciphered media URL with its required headers in
  one call. Livestreams only offer muxed HLS, so `best[height<=480]` avoids
  downloading 1080p video just to throw it away.
- Resolved media URLs expire (about 6 h on YouTube). An item is resolved
  again before it plays if it is older than 3 h. This is in the PoC.
- Concurrency: allow at most 2 yt-dlp processes per instance (a semaphore),
  so a 6-track playlist or an autoqueue vote doesn't fork 10 Python
  processes.

### 4.2a Sources in scope

| Source | Links accepted | Notes |
|---|---|---|
| YouTube / YouTube Music | `youtube.com` (incl. `music.`), `youtu.be` | Main source, also the default for text search |
| SoundCloud | `soundcloud.com` (incl. `on.` short links) | Some major-label tracks are 30-second previews only |
| Bandcamp, Twitch, Vimeo, Niconico | their domains | Carried over from Lavalink |
| **Bilibili** | `bilibili.com` | Chinese, anime, VOCALOID and cover music. The `b23.tv` short links stay off the list until yt-dlp's handling of them has been checked, because yt-dlp follows redirects without re-checking the list. |
| **Mixcloud** | `mixcloud.com` | DJ mixes and radio shows. Long items (often 1–2 h) are resolved but never buffered to the cache (§4.4). |
| **Discord attachments** | `https://cdn.discordapp.com/attachments/…`, `https://media.discordapp.net/attachments/…` | A file someone uploaded to a channel. Discord's signed links expire after about a day, so these are played from the link (resolved when queued) and never re-resolved. Only audio/video files decode; anything else fails as "nothing playable". |

Not in the first version, but each is one more allowlist entry plus a test
when people ask for it: NetEase Cloud Music (free tracks only), Internet
Archive, TikTok/X/Instagram/Reddit clips, podcasts (direct mp3 links), and
internet radio (Icecast/SHOUTcast streams, played by ffmpeg directly, which
suits 24/7 mode). Each extra site is another yt-dlp extractor that can
break, so they are added on demand.

### 4.3 Spotify and other metadata-only services, then a mirror

This is the same model LavaSrc uses, run in-process. Spotify is in scope
for the first version. The matcher is written once, behind a small
`MetadataSource` interface (parse a link → a list of `{title, artists,
durationMs, isrc?, artworkUrl}`), so other services that only provide song
information can be added as adapters without copying the matching logic.
**KKBOX** is the first planned adapter after Spotify: it is the main
streaming service in Taiwan, its Open API gives song, album and playlist
metadata, and its listings for Mandarin, Cantonese and Taiwanese songs are
often cleaner than Spotify's. It isn't confirmed that the KKBOX API returns
ISRC codes, so its matches may rely on title, artist and duration only.
KKBOX links are already recognised and refused with "needs the metadata
matcher" instead of "not playable". Apple Music and Deezer would be further
adapters.

The Spotify steps:

1. Parse the link (track, album, playlist or artist top tracks).
2. **Spotify Web API, Client Credentials flow**, with the
   `SPOTIFY_CLIENT_ID`/`SPOTIFY_CLIENT_SECRET` the Lavalink container already
   uses. Read name, artists, duration and `external_ids.isrc`. Apply the same
   6-item cap as today's `playlistLoadLimit`/`albumLoadLimit`. Cache the
   access token until it expires.
3. Match in this order, stopping at the first acceptable result:
   `ytsearch5:"<ISRC>"`, then `ytsearch5:<artist> - <title>`, then
   `scsearch5:<artist> - <title>`. These are LavaSrc's `providers`. A
   candidate is accepted when its duration is within ±5 s (±10 % for long
   tracks) and the cleaned title and artist match. Reuse
   `cleanArtistName` and the title cleaning in `synced-lyrics-client.ts`.
   Among acceptable candidates, prefer YouTube Music's official audio
   uploads (the auto-generated "Artist - Topic" channels and label
   channels). They have no music-video intros, and their clean titles also
   help the lyrics lookup.
4. The queue item keeps the **Spotify metadata** (title, artist, artwork) for
   display and lyrics lookup, and the matched YouTube/SoundCloud URL for
   playback. That matches what users see today.
5. Text search: today's default is `spsearch` first. Keep that by searching
   the Web API `/v1/search?type=track&limit=1` and then matching. Without
   credentials, go straight to `ytsearch1:`.

**Not done, by design:** no librespot or any Spotify Connect/streaming
protocol, no Widevine, no Spotify CDN URLs, no Apple, Deezer or KKBOX stream URLs
(the Deezer `arl` path in today's config stays unused). Spotify's developer
terms and API access rules change, and some endpoints are closed to new apps
since late 2024. Before building this, check that the endpoints listed above
(tracks, albums, playlists, search) are still available to the bot's app.
Note that Spotify-owned editorial playlists may be refused.

### 4.4 Prefetch with no gap (temporary cache)

Each queue item goes through these states: `queued` → `resolving` →
`resolved` (metadata plus media URL) → `buffering` → `buffered` (local
file).

- **When to prefetch:** on every `track_started`, and whenever the queue
  changes, the first **two** items after the current one are resolved, and
  their audio is downloaded with
  `yt-dlp -f <selector> --no-part -o <tmp>/<key>.partial` and renamed to
  `<key>.<ext>` when complete. A partial file is never played. Without a
  finished file, playback falls back to streaming the resolved URL. That
  already removes the slow step (2–5 s of yt-dlp startup and extraction),
  since ffmpeg starting on a URL takes about 300–800 ms and on a local file
  about 50 ms.
- **What is not prefetched:** livestreams; tracks over 60 minutes (resolve
  only); anything while the cache is over its cap.
- **Cache location:** `$MUSIC_CACHE_DIRECTORY`, defaulting to
  `os.tmpdir()/fntu-music/<instance>`. In Docker this should be a **tmpfs
  mount with a size limit**, for example
  `tmpfs: /tmp/fntu-music:size=512m`, never a volume.
- **Eviction:** a file is deleted when its track finishes, unless it is
  still needed by repeat-track, repeat-queue, or the `previous` stack within
  the TTL. Otherwise eviction is LRU with a **TTL of 2 h** and a **size cap
  of 512 MB per instance** (configurable). A sweep runs every 10 minutes,
  and the whole directory is **emptied on startup and on shutdown**. The
  cache key is `sha256(source id + format id)`. File names never contain
  titles, so the directory can't be browsed as a library.
- **Gap at the boundary:** start ffmpeg for the next track when the current
  resource reaches Idle. From a local file the first Ogg page arrives within
  one 20 ms frame budget. True crossfade or gapless playback is out of scope.

The PoC includes only the resolve-ahead refresh of the next item. The
download-to-temp step is not built.

### 4.5 Filters as ffmpeg chains

| Preset | `-af` chain (starting point; tune by ear) | Clock factor |
|---|---|---|
| nightcore | `asetrate=48000*1.25,aresample=48000` | 1.25 |
| vaporwave | `asetrate=48000*0.8,aresample=48000` | 0.8 |
| bassboost | `bass=g=8:f=110:w=0.6` | 1 |
| pop | `equalizer=f=250:t=q:w=1:g=-2,equalizer=f=1000:t=q:w=1:g=2,equalizer=f=4000:t=q:w=1:g=3` | 1 |
| eightD | `apulsator=hz=0.125` | 1 |
| karaoke | `stereotools=mlev=0.015625` (centre cut) | 1 |
| vibrato | `vibrato=f=4:d=0.5` | 1 |
| tremolo | `tremolo=f=4:d=0.5` | 1 |

Position = `startOffsetMs + playbackDuration × clockFactor`. The autoqueue
vote's "closes in" countdown already takes the playback rate into account,
so it needs the same factor.

### 4.6 Livestreams

The yt-dlp media URL for a live YouTube stream is an HLS manifest, and ffmpeg
follows it natively (it keeps reloading the playlist), so playback isn't
limited by youtube-source's segment handling. **We expect this to avoid the
known youtube-source livestream cutoff, but that hasn't been verified (§9).**
The remaining limit is that the manifest URL itself expires after about
6 h. The full implementation must treat an ffmpeg exit on a live item as a
"re-resolve and restart" event instead of "track ended" (and give up after
3 failures in 5 minutes). The PoC does not do this yet. A live item also
never seeks, never prefetches, and reports `durationMs: 0` and
`isStream: true`, which the panel already handles.

### 4.7 Keeping yt-dlp current

YouTube breaks extractors every few weeks. This is the same problem as the
pinned youtube-source snapshot, but yt-dlp ships fixes within days and has
stable releases.

- **Pin** the version in the Dockerfile:
  `ARG YT_DLP_VERSION=<YYYY.MM.DD>`, then install that release's
  `yt-dlp_musllinux` binary (Alpine) and check its published SHA-256.
  Install `ffmpeg` from Alpine packages, which includes libopus.
- **Scheduled update:** a weekly GitHub Actions job (or a Renovate rule on
  the `ARG`) opens a PR that bumps `YT_DLP_VERSION`, builds the image and
  runs a smoke test: `yt-dlp -J` against a fixed, long-lived Creative Commons
  video and one SoundCloud track, plus a 5-second ffmpeg decode. A human
  merges it.
- **Emergency path** for when YouTube breaks mid-week: rebuild with
  `--build-arg YT_DLP_VERSION=<new>` and restart. There is no self-update
  inside the running container (`yt-dlp -U` is not used), so the image stays
  reproducible.
- **JavaScript runtime:** recent yt-dlp releases need an external JS runtime
  to solve YouTube's player challenges. The image already contains Node, so
  pass `--js-runtimes node` (and install yt-dlp's EJS challenge-solver
  component if the pinned release needs it). Check this against the pinned
  release's notes when pinning.
- **Monitoring:** count resolve failures by extractor and error class, and
  log a warning once there are more than 3 failures in 10 minutes. That is
  the signal to bump.

### 4.8 YouTube bot checks and cookies

Datacenter IPs get "Sign in to confirm you're not a bot". Today Lavalink
works around this with an OAuth refresh token and a third-party remote
cipher server. yt-dlp removed YouTube OAuth support, so the options, in the
order to try them, are:

1. **Nothing extra.** It works more often than not on residential or small
   VPS IPs.
2. **PO tokens through a provider plugin** (for example the bgutil
   `yt-dlp` POT provider, run as a small sidecar). This is the closest
   replacement for today's setup and needs no account.
3. **A cookies file** (`--cookies /run/secrets/youtube-cookies.txt`, mounted
   read-only) exported from a **throwaway** Google account, never a personal
   one. Accounts used this way can be rate-limited or banned. The file must
   never be logged, committed or copied into the image.

In every case: keep request volume low (resolve on demand plus 2-item
prefetch, a semaphore of 2, no bulk playlist expansion past the cap), and
surface "bot check" errors as their own log class so they aren't confused
with "nothing found".

### 4.9 Expected memory and CPU

**These are estimates. Nothing in this table was measured on the host.**

| | Lavalink today | Native (estimate) |
|---|---|---|
| Idle, per host | ~660 MB (Lavalink JVM) + 2 × 165 MB bots | 0 MB backend + 2 × ~175–185 MB bots (`@discordjs/voice`, `davey`, a queue per guild) |
| Per playing guild | Inside the JVM (Lavaplayer buffers, Opus encoder) | One ffmpeg process at ~15–30 MB RSS and ~1–3 % of one core (decode + libopus at 128 kbps). Node adds ~1 % for Ogg demux, encryption and UDP. |
| Per resolve | HTTP call to Lavalink | One short-lived yt-dlp process (Python, plus Node for JS challenges) at ~60–120 MB for 1–5 s. With a semaphore of 2, the transient peak is about 250 MB. |
| Prefetch disk | n/a | ≤ 512 MB tmpfs per instance (this counts as memory on tmpfs, so size the cap with that in mind) |

Expected net result: about **640 MB saved while idle**, and while playing
roughly 30 MB per active guild plus short yt-dlp spikes. To confirm, measure
`docker stats` and per-process RSS during §6 stage 2.

## 5. Configuration

| Variable | Default | Notes |
|---|---|---|
| `MUSIC_BACKEND` | `lavalink` | `lavalink` or `native`. Implemented. |
| `LAVALINK_PASSWORD` | — | Now required only when `MUSIC_BACKEND=lavalink`. Implemented. |
| `YT_DLP_PATH` | `yt-dlp` | Implemented. |
| `FFMPEG_PATH` | `ffmpeg` | Implemented. |
| `MUSIC_CACHE_DIRECTORY`, `MUSIC_CACHE_MAX_MB`, `MUSIC_CACHE_TTL_MINUTES` | tmp, 512, 120 | Planned (§4.4). |
| `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` | — | Move from the Lavalink container to the bots. Planned (§4.3). |
| `YOUTUBE_COOKIES_FILE`, `YT_DLP_POT_PROVIDER_URL` | — | Optional. Planned (§4.8). |
| `MUSIC_SOURCES`, `MUSIC_SEARCH_ORDER`, `MUSIC_MATCH_ORDER` | see §3.6 | Planned (§3.6). |
| `MUSIC_RESOLVER`, `MUSIC_RESOLVER_URL`, resolver token | `in-process` | Planned (§3.8). |

## 6. Migration plan

The new player is built in layers. Each layer is tested before the next one
is built on it, and everything lands on one branch. `MUSIC_BACKEND` stays as
a one-line rollback switch until both bots have run on the native player for
two weeks. After that, Lavalink and the switch are deleted together. The
Lavalink gateway is frozen (bug fixes only) for the whole time.

| Stage | Builds | Tested by | Done when |
|---|---|---|---|
| **0. PoC** (done) | The flag, the PoC gateway, the yt-dlp and ffmpeg helpers | Unit tests | Builds and tests pass |
| **1. Foundations** | `MusicQueue`, the source interfaces and `SourceRegistry` with the three config settings, `Matcher` scoring, the `TrackResolver` interface and its in-process version (the PoC resolver split into per-site sources), and the dependency-rule test | Unit tests only; no Discord, ffmpeg or network | Every queue control and route is covered, config mistakes fail at startup, and the boundary test passes |
| **2. Playback core** | `VoicePlaybackSession`, `TempFileTrackCache`, `GuildPlayer`, `NativeMusicGateway` replacing the PoC gateway. The runtime image gets `ffmpeg` and pinned `yt-dlp`. | Unit tests against fakes, then **a live test on one bot** (e.g. Pinecone) in a test server, with the other bot still on Lavalink | The live checklist passes: join, link and search, queue controls, seek, volume, a 2-hour livestream, gapless next track from the cache, disconnect/move cleanup, panel rendering, no stutter while the bot is busy chatting, and RSS/CPU measured |
| **3. Spotify and playlists** | The Spotify `MetadataSource` with the matcher wired in, playlist and album loading with today's 6-item cap, Spotify-first text search | Matcher tests on recorded results, then a live run of about 50 real Spotify links | At least 95 % of the sample plays the right recording; misses fall back cleanly |
| **4. Features and parity** | `AutoQueueService`, `PlaybackLyricsService` and `VoiceLifecycleService` (moved from the Lavalink gateway with their tests), filter presets, stage channels, livestream re-resolve | The moved unit tests, then a live run of each feature | Everything in the §2 table works on native, and `MusicBackendUnsupportedError` is gone |
| **5. Both bots on native** | No new code: both bots switch to `MUSIC_BACKEND=native` | Two weeks of normal use. Lavalink stays in compose (behind a compose profile) as the rollback. | No rollback needed; yt-dlp bot-check and failure counts are acceptable |
| **6. Remove Lavalink** | Delete the `lavalink` service, `lavalink/application.yml`, the `local:lavalink` scripts, `lavalink-client`, `src/infrastructure/lavalink/`, the `LAVALINK_*` variables, `MUSIC_BACKEND`, and the `YOUTUBE_REFRESH_TOKEN` and remote-cipher setup. Slim `MusicPlayerGateway` (§3.10). | `npm run check` and a short live smoke test | Lavalink is gone |
| **7. Later, on demand** | The KKBOX adapter (§4.3), more sources from the list in §4.2a, the resolver container (§3.8) | Per item | As needed |

## 7. Risks

- **yt-dlp breakage** is the same kind of risk as youtube-source breakage,
  but yt-dlp releases are faster and stable, and the update path is a
  one-line build argument (§4.7).
- **The PoC runs ffmpeg once per guild:** with many concurrent guilds,
  processes add up. Two bots in a few guilds is far below any limit, but the
  number to watch is concurrent playing guilds × ~25 MB.
- **Event-loop stalls** in the bot (chat, D&D, database) can now cause audio
  jitter, because Opus packets are sent from Node. `@discordjs/voice` keeps
  about one second of buffer. Watch for "audio stutters during heavy chat"
  in §6 stage 2. If it shows up, the fix is to move the player into a
  `worker_thread`.
- **Spotify API access** can change under us (§4.3).
- **Rewrite scope.** Building it properly touches more code than patching the
  PoC. The layered order in §6 keeps that in check: each layer is tested
  before the next is built, the feature logic is moved with its tests rather
  than rewritten, and the rollback switch stays until the end.

## 8. PoC layout

What the proof of concept contains today. §3.9 says what each part becomes.

- `src/infrastructure/native-music/yt-dlp-resolver.ts`: query
  classification (search vs. allowlisted URL; refuses Spotify, Apple and
  Deezer), yt-dlp arguments, JSON parsing.
- `src/infrastructure/native-music/ffmpeg-opus-stream.ts`: ffmpeg arguments
  (reconnect, headers, input seek, volume, Ogg Opus) and the spawn call.
- `src/infrastructure/native-music/native-player-gateway.ts`:
  `MusicPlayerGateway` implementation. Unsupported controls throw
  `MusicBackendUnsupportedError`.
- `src/bootstrap/start.ts`: picks the gateway based on `MUSIC_BACKEND`.
- `src/config/environment.ts`, `configuration.ts`: the flag, binary paths,
  and `LAVALINK_PASSWORD` required only for Lavalink.
- Tests: `tests/music/native-music-backend.test.ts`, plus the flag cases in
  `tests/config/environment.test.ts`.
- New dependency: `@discordjs/voice@0.19.2`, which brings in
  `@snazzah/davey` for DAVE and `prism-media`.

## 9. What was and wasn't verified

**Verified (in the dev worktree, Windows, Node 22):**

- With the PoC in place, typecheck, migration checks and the full test suite
  pass (409 test files and 5,253 tests passed, 7 skipped). ESLint passes on
  every file this change adds or touches. `npm run lint` over the whole
  repo still fails with about 1,100 errors that were there before this
  change, in files it doesn't touch (`src/activity/*.js` browser globals and
  some campaign files). Because `npm run check` chains its steps with `&&`,
  the full command still exits 1 because of those.
- `@snazzah/davey` ships a `linux-x64-musl` prebuilt, so the Alpine runtime
  image doesn't need a compiler for DAVE.
- Unit tests cover query classification (search vs. URL, host allowlist
  including Bilibili, Mixcloud and Discord attachment links, refusal of
  Spotify, KKBOX, Apple Music and Deezer links, option injection
  through `--`), parsing of yt-dlp JSON for a single video, a search result,
  a livestream and an empty search, the ffmpeg arguments (input-side seek,
  volume, header CR/LF stripping, no seek on livestreams), and the
  `MUSIC_BACKEND` config rules.
- `@discordjs/voice`'s `generateDependencyReport()` finds native AES-256-GCM
  and `@snazzah/davey` 0.1.12, and needs no Opus library for the Ogg Opus
  passthrough path.

**Not verified:**

- **Nothing was played in a real voice channel.** `yt-dlp` and `ffmpeg` are
  not installed on the dev machine, and no bot was started against Discord
  with `MUSIC_BACKEND=native`. The gateway compiles and its pure helpers are
  tested, but the live voice path (join → resolve → ffmpeg → audio heard)
  is the first thing stage 2 has to prove.
- **The livestream claim** (§4.6) is reasoning from how ffmpeg handles HLS,
  not a test.
- **All memory and CPU figures** in §4.9 are estimates.
- The yt-dlp JS-runtime and PO-token details (§4.7, §4.8) must be checked
  against the release that actually gets pinned.
- The runtime Docker image doesn't yet install `ffmpeg` or `yt-dlp`, so
  `MUSIC_BACKEND=native` will fail to play inside the current image until
  stage 2 adds them.
