# Replacing Lavalink with a native music backend

Status: built, 2026-12-09, on `feat/native-music-backend`. Lavalink is
removed: each bot keeps voice and its queues, and one shared, locked-down
media container (`media/`, Go) does all resolving, downloading and
transcoding. §3 is the design, §6 the build order, §8 the layout, and §9
says what was and wasn't verified, with the live checklist that still has
to pass before release. Stage 5's two-week side-by-side soak was skipped on
this branch; the rollback is the `v0.3.0` release, the last one with
Lavalink.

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

The goal: send audio from each bot with `@discordjs/voice`, resolve sources
with `yt-dlp` and transcode with `ffmpeg` in one small, locked-down media
container shared by both bots, prefetch queued tracks so there is no gap,
keep Spotify links working through metadata matching, and drop the Lavalink
container. The design favours security and maintainability over the least
effort.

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
| Spotify/Apple Music links | LavaSrc: metadata from the Web API, then `ytsearch:"ISRC"`, `ytsearch:%QUERY%`, `scsearch:%QUERY%` | Same mirror model, done in the media container (§4.3) | Replaced | Refused with "nothing playable" |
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
behind the large `MusicPlayerGateway` interface, with yt-dlp and ffmpeg
running inside the bot. That proved the pieces work together, but it is not
the shape to keep. The target design optimises for security and
maintainability, not for the least effort:

- **Each bot keeps only what must be per-bot:** its voice connections, its
  queues, the features on top (autoqueue, lyrics, timers) and the panel.
- **One shared, locked-down media container does everything that touches
  user-supplied input:** routing and resolving links, yt-dlp, Spotify/KKBOX
  matching, downloading, the prefetch cache and ffmpeg transcoding. It
  returns ready-to-send Opus audio over the internal Docker network.
- **The media service is written in Go; the bots stay TypeScript.** The
  media service's job is many small concurrent tasks that need limits,
  sharing and prompt cancellation: streams, downloads and lookups for both
  bots. Goroutines, channels and `context` express that directly. It also
  makes a small image: one static binary next to ffmpeg and yt-dlp, at
  about 10–20 MB idle.

### 3.1 Principles

- **Untrusted input is handled in one place.** Pasted links, yt-dlp's
  site extractors (a large Python codebase that changes weekly) and ffmpeg
  parsing media files are the riskiest code in the music path. Discord
  attachments in particular are files an attacker chooses. All of it runs in
  the media container, which holds no Discord token, no database
  credentials and has no route to Postgres. If yt-dlp or ffmpeg is ever
  exploited, the attacker lands in a container with nothing valuable in it.
- **The bots run only code from this repo, plus `@discordjs/voice`.** No
  Python, no ffmpeg, and no outbound fetches except Discord, the lyrics
  providers (fixed hosts) and the media container.
- **The media container never joins voice and keeps no player state.** It
  doesn't know about queues, servers or who is listening; it answers
  requests like "Opus for track X from 1:23 at 80 % volume with nightcore".
  That's the line that keeps it from becoming Lavalink again.
- **One contract, two languages.** The HTTP API is defined once, in
  `media/api/openapi.yaml`. The Go server types are generated from it with
  `oapi-codegen`; the bot's TypeScript types and zod validators are
  generated from it too. CI regenerates both and fails if either is out of
  date, so the two sides can't drift. Both live in this repo and ship from
  one commit.
- **Follow the repo's layers.** On the bot side: pure logic in
  `src/domain/music`; orchestration, interfaces and features in
  `src/application/music`; HTTP and voice in `src/infrastructure`. Imports
  only go downward. The media service is a separate Go module in `media/`,
  with its packages under `media/internal/`.
- **One owner per piece of state.** The queue owns order and history, the
  bot's playback session owns the voice connection and position clock, and
  the media service owns its cache. Nothing keeps a second copy.
- **Features listen to events** instead of living inside the player class,
  which is what grew the Lavalink gateway to about 1,370 lines.

### 3.2 Module map

```
BOT CONTAINER (one per bot: Yohta, Pinecone)
  existing, unchanged: PlaybackService · commands · control panel · presence · MusicEventBus
        │  MusicPlayerGateway
  NativeMusicGateway (thin adapter)                     infrastructure
        │
  GuildPlayer (one per server, orchestrates)            application
   ├── MusicQueue                                       domain, pure
   ├── MediaService (interface) ─► MediaServiceClient   infrastructure, HTTP
   └── PlaybackSession (interface) ─► VoicePlaybackSession   @discordjs/voice
  Features on GuildPlayer events:
   AutoQueueService · PlaybackLyricsService · VoiceLifecycleService

        ║ internal "music" network, HTTP + bearer token
        ▼

MEDIA CONTAINER (one, shared by both bots; Go module media/)
  internal/server     routes, auth, limits (generated from openapi.yaml)
   ├── internal/sources   Registry ─ PlayableSources (yt-dlp: YouTube, SoundCloud,
   │                      Bilibili, Mixcloud, Discord files, …)
   │                    ─ MetadataSources (Spotify, later KKBOX) ─ internal/match
   ├── internal/cache     shared song cache: volume, size cap, LRU, prefetch workers
   ├── internal/ranged    full-speed range reads of YouTube media; the seek proxy
   ├── internal/transcode ffmpeg → Ogg Opus; seek, volume, filters
   └── internal/ytdlp     the only package (with transcode) that starts processes
```

### 3.3 The media service API

All endpoints are versioned under `/v1` and defined in
`media/api/openapi.yaml`. They take and return JSON validated on both sides
by code generated from that file (except the audio stream), and need
`Authorization: Bearer <token>`. Each bot has its own token, so logs say
which bot asked and one token can be revoked without the other.

| Endpoint | Request | Response |
|---|---|---|
| `POST /v1/resolve` | `{ query }`: a link or search text | `{ tracks: TrackRef[], playlistName? }` (one track, or a playlist capped at 6), or a typed refusal (`refused_site`, `needs_metadata_source`, `not_found`, `bot_check`) |
| `POST /v1/search` | `{ text, limit }` | `{ candidates: TrackRef[] }`, for autoqueue and its rerolls |
| `POST /v1/prefetch` | `{ refs: TrackRefId[] }` | `202`. Keeps exactly these warm for this bot (the next 1–2 queued items) and releases the rest |
| `GET /v1/stream/:ref` | `?startMs&volume&filter` | `audio/ogg` (Opus, 48 kHz, stereo) streamed until the track ends. `startMs` is ignored for livestreams. |
| `GET /healthz` | — | `200` when yt-dlp and ffmpeg are present. No auth, only reachable on the internal network. |

**`TrackRef`** is what the bot stores in its queue:
`{ ref, title, author, durationMs, isLive, artworkUrl, pageUrl, source }`.
`ref` is a **canonical source reference**, for example `youtube:dQw4w9WgXcQ`
or `bilibili:BV1xx411c7mD`, never the URL the user pasted. The media service
checks it against the registry again on every request, and it can always
re-resolve a ref on its own. So the service needs no stored state to serve a
stream: expired media URLs, a cache miss or a restart of the service are all
handled inside it, and the bot never sees a raw media URL. For a Spotify or
KKBOX link, the ref is the matched YouTube or SoundCloud recording, while the
title, author and artwork come from Spotify/KKBOX. That's what the panel
shows and what the lyrics lookup uses.

### 3.4 Bot-side modules

**`MusicQueue`** (`src/domain/music/music-queue.ts`, pure)

Owns the current item, the upcoming items, the previous stack, play history
and repeat mode. It has every queue control the bot has today: add, add
many, `next("finished" | "skipped")`, `previous()`, `skipTo`, `remove`,
`move`, `clear`, `shuffle(random)` (the random source is injected so tests
are deterministic) and `setRepeat`. It returns what plays next and never
starts playback itself. The repeat rules live here and nowhere else.

Tests: every method and repeat mode, plus today's edge cases (skip-to past
the end, previous with an empty stack, moving to the same position).

**`MediaService`** (interface in application; `MediaServiceClient` in
infrastructure)

```ts
interface MediaService {
  resolve(query: string, signal: AbortSignal): Promise<ResolveResult>;
  search(text: string, limit: number, signal: AbortSignal): Promise<TrackRef[]>;
  prefetch(refs: readonly string[]): void;            // fire and forget
  openStream(ref: string, options: StreamOptions, signal: AbortSignal): Promise<Readable>;
}
```

The client uses `undici` (already a dependency), with timeouts, the bearer
token and response validation through the zod validators generated from
`openapi.yaml`. A fake implementation backs every bot-side test. For local
development the media service runs with `go run ./media/cmd/media` (or the
same compose file), so there is no in-process stand-in that could
accidentally skip the isolation in a deployment.

**`PlaybackSession`** (interface in application; `VoicePlaybackSession` in
infrastructure)

One per server. It owns the `VoiceConnection`, the `AudioPlayer` and the
position clock (start offset × filter speed factor).

```ts
interface PlaybackSession {
  play(audio: Readable, clock: { startMs: number; speed: number }): void;
  pause(): void;
  resume(): void;
  stop(): void;
  destroy(): void;
  readonly positionMs: number;
  readonly status: "idle" | "playing" | "paused";
  on(event: "ended", listener: (reason: "finished" | "error") => void): this;
  on(event: "disconnected", listener: () => void): this;
}
```

It passes the Ogg Opus stream to Discord unchanged and knows nothing about
tracks, queues or the media service. It runs a stall watchdog: no audio
data for 10 s counts as "error". A stream that ends before the track's
duration also counts as "error", not "finished".

Tests: a fake `AudioPlayer` checks the end-reason mapping, that replacing a
stream (seek, volume, filter) doesn't count as "finished", and the position
clock with speed-changing filters.

**`GuildPlayer`** (`src/application/music/player`)

The orchestrator for one server, and the only bot module that knows the
others.

- **Track ends with "finished":** asks the queue for the next item, opens its
  stream from the media service, and hands it to the session.
- **Seek, volume and filter changes:** open a new stream at the current
  position with the new options.
- **"error":** reopens at the current position, up to 3 times with backoff.
  This covers a dropped livestream and a media container restart alike;
  the media service re-resolves the ref on its own. After that the player
  skips to the next item and reports the failure.
- **After every queue change:** tells the media service which refs to
  prefetch.
- **Events:** emits the player events in §3.6, translated into today's
  `MusicEventBus` reasons.

Tests: all of it runs against fakes. For example: "track ends → next plays",
"media service down → 3 retries, then skip", "skip while a stream is
opening".

**Features** (`src/application/music/features`)

- **`AutoQueueService`:** the vote (tally, lock window, rerolls) and
  candidate discovery from `LavalinkAutoQueue`: the YouTube mix playlist,
  text search and recent-track exclusion, now through
  `MediaService.search`. It hooks into "queue running out" and queues the
  winner.
- **`PlaybackLyricsService`:** lookup, bounded retries, in-flight sharing,
  the lyrics cache and line windowing (`selectLyricLines`). It reads the
  position from the player and stays in the bot, because it only talks to
  fixed lyrics hosts.
- **`VoiceLifecycleService`:** the empty-queue and empty-channel timers,
  auto-pause and resume, and 24/7 mode.

This logic is **moved, not rewritten**. It is copied out of
`LavalinkPlayerGateway` with its existing tests and adjusted to the
player's events. The Lavalink gateway stays frozen (bug fixes only) until it
is deleted.

**`NativeMusicGateway`** (`src/infrastructure/native-music`)

A thin adapter implementing `MusicPlayerGateway` for the existing
commands, panel and presence. It finds or creates the `GuildPlayer`,
forwards each call to it or to a feature, and builds `MusicPlayerSnapshot`
from their state. It holds no state of its own.

### 3.5 Media-side modules (Go)

**`internal/sources`**: the registry, with **`PlayableSource`** and
**`MetadataSource`**

```go
type PlayableSource interface {
    ID() string                                   // "youtube", "bilibili", "discord"
    Accepts(u *url.URL) (SourceKey, bool)         // exact host rules → canonical key
    Resolve(ctx context.Context, key SourceKey) ([]ResolvedMedia, error)
}

type Searcher interface {                         // optional, for search and matching
    Search(ctx context.Context, text string, limit int) ([]TrackRef, error)
}

type MetadataSource interface {
    ID() string                                   // "spotify", "kkbox"
    Accepts(u *url.URL) bool
    Lookup(ctx context.Context, u *url.URL) ([]SongInfo, error)
}
```

The registry is built at startup from the sources switched on in
`MUSIC_SOURCES`. Its `Route(query)` returns playable, metadata, search or
refused. A link whose host no enabled source accepts is refused, so the
allowed-site list is derived from the enabled sources rather than kept as a
separate list, and turning a source off also stops its links from being
fetched. Startup fails if `MUSIC_SEARCH_ORDER` or `MUSIC_MATCH_ORDER` names a
source that isn't enabled or can't search.

Tests: table-driven routing and canonical-key tests for every source,
refusal of unknown and disabled hosts, config validation. The PoC's
TypeScript cases (`tests/music/native-music-backend.test.ts`) are the
starting table.

**`internal/match`** turns a `SongInfo` into a playable ref by walking
`MUSIC_MATCH_ORDER`. Its scoring is a pure function: duration tolerance,
cleaned title and artist, and a preference for official audio (§4.3). The
title and artist cleaning is a Go port of `cleanArtistName` and the title
cleaning in `synced-lyrics-client.ts`, which the bot keeps for lyrics. Both
versions run the same cases from shared JSON fixture files
(`media/testdata/cleaning/*.json`), so they can't quietly diverge. Tests use
recorded real search results, including covers, live versions, lyric videos
and "Topic" uploads.

**`internal/ytdlp`**: the yt-dlp client (a port of the PoC's
`yt-dlp-resolver.ts`), run with `exec.CommandContext` and an argument list,
never a shell.

**`internal/cache`** owns the shared song cache (§4.4): one directory for
every bot and server, bounded by size alone, with the least recently
played songs deleted first. Songs arrive from `/v1/prefetch` (add-only) and
from streams that played a song to its end. It survives restarts and is
tested against a temporary directory with a fake downloader.

**`internal/transcode`** runs ffmpeg with input-side seek, the volume
filter and the preset filter chains (§4.5), reading from a cached file when
there is one and from the resolved media URL otherwise. It writes Ogg Opus
to the HTTP response. Its tests cover argument building, as the PoC's
tests already do.

**`internal/server`** handles auth (`crypto/subtle` constant-time token
comparison), request validation, limits and logging. Tokens, cookies and
query strings are never logged.

**Concurrency** is where Go earns its place:

| Need | Go mechanism |
|---|---|
| At most 2 yt-dlp processes, shared by both bots | A buffered channel of 2 used as a semaphore |
| Prefetch downloads without unbounded work | A fixed pool of worker goroutines reading jobs from a channel; one bot queuing a long playlist can't starve the other |
| Both bots asking for the same song at once | `golang.org/x/sync/singleflight`: the second request waits for the first one's result instead of downloading twice |
| A bot skips or disconnects mid-stream | The request's `context` is cancelled; `exec.CommandContext` kills that ffmpeg, so no process is left behind |
| Limits | At most 20 concurrent streams, a per-bot request rate, a 30 s resolve timeout (`context.WithTimeout`), a 200 MB maximum download per item |
| Restart or deploy | One root `context` cancelled on SIGTERM; every stream and download stops, and partial cache files are removed before exit |

Every package is tested with `go test -race`, so data races between those
goroutines fail CI.

### 3.6 Player events (bot side)

| Event | Emitted when | Used by |
|---|---|---|
| `trackStarted(item)` | A new item starts (not on seek, volume or filter changes) | Lyrics, presence, the panel (`track_started`) |
| `queueChanged` | Anything changes the queue | Prefetch, the panel (`queue_changed`) |
| `queueRunningOut(item)` | The last queued item starts | Autoqueue (opens the vote, queues the winner) |
| `queueEnded` | Nothing is left to play | Voice lifecycle (empty-queue timer) |
| `paused` / `resumed` / `volumeChanged` | Those controls | The panel |
| `mediaUnavailable` | Retries to the media service ran out | The panel shows "music service unavailable"; the queue is kept |
| `destroyed(reason)` | Stop, disconnect, server removed | All features clear their per-server state |

### 3.7 Deployment and lockdown

**Images.** Two runtime images built from the same commit: the existing
Dockerfile builds the bot, and `media/Dockerfile` builds the media service.
The media image can't be fully minimal ("distroless") because ffmpeg and
yt-dlp need their libraries.

| Target | Contains | Doesn't contain |
|---|---|---|
| `bot` | Node, the bot | Python, ffmpeg, yt-dlp |
| `media` | The Go binary (built in a `golang` stage), pinned `yt-dlp`, `ffmpeg`, on Alpine | Node, the bot, the Discord library, database credentials, and a shell for the service user |

**Networks** (`compose.yaml`):

| Network | Members | Purpose |
|---|---|---|
| `data` (internal) | Postgres, both bots | Database. The media container is not on it, so it has no route to Postgres. |
| `music` (internal) | Media container, both bots | Bot → media HTTP |
| default (egress) | Both bots, media container | Discord, lyrics providers, and the media sites |

The media container publishes no ports. Anything a bot listens on is
reachable from the media container over `music`. Today that's only the
Activity server (`ACTIVITY_HOST: 0.0.0.0`), which is public through the
tunnel anyway, so this adds no new exposure. No internal-only endpoint may
be added to the bots while they share that network.

**Media container hardening:**

- runs as a non-root user with a read-only root filesystem;
- `cap_drop: [ALL]` and `security_opt: [no-new-privileges:true]`;
- the song cache is a named volume (`media-audio`) capped by
  `MUSIC_CACHE_MAX_MB`, with hashed file names; HOME and yt-dlp's cache are
  a small `noexec` tmpfs;
- memory and pids limits;
- holds only its secrets: the Spotify (later KKBOX) keys, the two bot
  tokens, and optionally the YouTube cookies file as a Docker secret (§4.8);
- has no Discord token, no `DATABASE_URL` and no instance config.

**Startup.** The bots don't wait for the media container to be healthy.
Like today with a failed Lavalink connection, chat and other features
start anyway, and music reports "music service unavailable" until the
media container answers.

### 3.8 Configuration

| Variable | Container | Example | Meaning |
|---|---|---|---|
| `MUSIC_MEDIA_URL` | bot | `http://media:8080` | Where the media service is. |
| `MUSIC_MEDIA_TOKEN` | bot | (secret) | This bot's token. |
| `MEDIA_TOKENS` | media | `yohta:…,pinecone:…` | Accepted tokens, named per bot for logs. |
| `MUSIC_SOURCES` | media | `youtube,soundcloud,bilibili,mixcloud,discord,spotify` | Enabled sources; also the allowed sites. |
| `MUSIC_SEARCH_ORDER` | media | `spotify,youtube` | Services a typed search tries, in order. |
| `MUSIC_MATCH_ORDER` | media | `youtube-isrc,youtube,soundcloud` | Where song-info links are matched to a playable copy. |

These are deployment-wide settings, not per-server: which sites the bots
fetch from is a security decision for whoever runs them. A per-server search
order could be added later, passed in the `/v1/resolve` request.

### 3.9 What happens on `/play`

1. `PlaybackService` checks the voice channel, the rate limit and DJ rules,
   as today.
2. `NativeMusicGateway` gets the server's `GuildPlayer`, creating it (and
   joining voice) if needed.
3. The bot calls `POST /v1/resolve`. The media service routes the query:
   - a playable link goes to its source;
   - a song-info link goes to its metadata source and then the matcher;
   - text goes through the search order;
   - an unknown site is refused.
   It returns `TrackRef`s.
4. The refs go into `MusicQueue`. If nothing was playing, the player opens
   `GET /v1/stream/:ref` for the first one. Either way it sends
   `POST /v1/prefetch` for the next 1–2.
5. The media service streams Opus from its cache, or straight from the
   source while caching. The bot's session sends it to Discord. When the
   track ends, the session reports "finished" and the player moves on.

### 3.10 What happens to the PoC code

| PoC file | Becomes |
|---|---|
| `yt-dlp-resolver.ts` | Ported to Go as `internal/ytdlp` and the yt-dlp-based `PlayableSource`s. Its host list is replaced by each source's `Accepts`. Then deleted. |
| `ffmpeg-opus-stream.ts` | Ported to Go as the core of `internal/transcode`, plus the filter chains. Then deleted. |
| `native-player-gateway.ts` | Split into `MusicQueue`, `VoicePlaybackSession`, `GuildPlayer` and `NativeMusicGateway` (all TypeScript), then deleted. |
| `MUSIC_BACKEND` | Kept as the rollback switch, removed together with Lavalink. |
| `YT_DLP_PATH`, `FFMPEG_PATH` | Move to the media service's settings. |
| PoC unit tests | Their cases become the Go table tests. |

### 3.11 Dependency rules (enforced by a test)

- `src/domain/music` imports nothing outside the domain.
- `src/application/music/**` never imports `@discordjs/voice`,
  `node:child_process`, `lavalink-client` or anything under
  `src/infrastructure`.
- Only `VoicePlaybackSession` imports `@discordjs/voice`, and no bot code
  spawns processes once the PoC is gone.
- On the Go side, only `internal/ytdlp` and `internal/transcode` import
  `os/exec`, and nothing outside `media/` imports `media/internal`.
- The two sides share nothing but `openapi.yaml` and the JSON test
  fixtures.

An architecture test in `tests/architecture/` checks the TypeScript rules,
in the same style as the existing domain-boundary tests. A small Go test
(walking the imports with `go list -deps`) checks the Go rules.

### 3.12 Slimming the interface once Lavalink is gone

`MusicPlayerGateway` was shaped around Lavalink. After Lavalink is removed
(§6 stage 6), `acceptDiscordGatewayPayload` goes away (discord.js routes
voice packets itself), the Lavalink wording in its comments goes, and the
autoqueue and lyrics calls can point at their feature services directly.
That cleanup waits until then, because both backends implement the
interface until then.

## 4. Mechanics

How the modules in §3 do their work: encoding, yt-dlp, the sources in scope,
Spotify matching, the cache, filters, livestreams, keeping yt-dlp current,
bot checks, and resource use. Everything here except voice (§4.1, first
point) runs in the media container.

### 4.1 Process and encoding

- **In the bot:** one `AudioPlayer` and one `VoiceConnection` per server.
  `@discordjs/voice` demuxes the Ogg stream from the media service in
  JavaScript (prism-media) and sends the Opus packets unchanged, so **no Opus
  encoder runs in the bot**, and neither `@discordjs/opus` nor `opusscript`
  is needed.
- **In the media container:** one ffmpeg process per playing stream. It
  writes **Ogg Opus at 48 kHz, stereo, 128 kbps**
  (`-c:a libopus -f ogg -page_duration 20000`) to the HTTP response, about
  16 KB/s per stream over the internal network.
- The one cost of this choice: volume and filter changes open a new stream at
  the current position (about 100–300 ms of re-buffering). Lavalink also
  rebuilds its pipeline on filter changes. Mixing volume in the bot instead
  would need PCM and a JavaScript Opus encoder in the bot (roughly 2–5 % of
  a core per stream), so it is not the default.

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
- Concurrency: at most 2 yt-dlp processes in the media container (a
  semaphore), shared by both bots, so a 6-track playlist or an autoqueue vote
  doesn't fork 10 Python processes.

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

This is the same model LavaSrc uses, run in the media service. Spotify is in scope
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
   tracks) and the cleaned title and artist match. The cleaning is the Go
   port described in §3.5, checked against the same fixtures as the bot's
   TypeScript version.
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

### 4.4 The shared song cache

People replay the same songs, so the media service keeps songs' audio on
disk and plays them from there. **One cache serves every bot and every
server:** a file is a song, whoever played or queued it.

- **How songs get in:**
  - **Prefetch.** On every track start and queue change, the bot asks for
    the next two items (`/v1/prefetch`). The request only adds: it never
    replaces or withdraws another bot's or server's songs. The download
    reads the media URL the resolve already found (the same one the stream
    will use) with full-speed range requests, so it doesn't run yt-dlp a
    second time or hold one of its two slots while it downloads. Sources
    without such URLs fall back to `yt-dlp --no-part`.
  - **While playing.** A song streamed from YouTube's media hosts from its
    start is written to the cache as it streams, and kept only if the whole
    file was read (a skipped or failed song is dropped). So the second play
    of any song starts from disk.
- **What is never kept:** livestreams; items over 60 minutes or 200 MB;
  sources marked not cacheable (DJ mixes, signed Discord uploads).
- **Location:** a named volume (`media-audio` at `/cache/audio`), kept
  across restarts and deploys. A file only gets its final name once it is
  complete, so at startup every final-named file is a whole song;
  anything else (`*.partial`, strays) is deleted. File names are a hash of
  the ref, so the directory can't be browsed as a library.
- **Eviction:** by size alone, `MUSIC_CACHE_MAX_MB` (2 GB by default, a few
  hundred songs): when over the cap, the least recently played files go
  first. Every play from the cache refreshes the file's time, so the order
  survives restarts. There is no age limit: a song played often stays.
- **Seek:** a cached song seeks in the file. Otherwise a stream that starts
  part-way (a seek, a volume or filter change, a reopen after a drop) reads
  YouTube's media through a loopback proxy in the media service: ffmpeg
  can't seek in a pipe, but it can send range requests to the proxy, which
  serves each from the asked offset in full-speed chunks. Before, a seek
  read and discarded everything up to the target.
- **Gap at the boundary:** the bot opens the next stream when the current
  one ends; from a cached file the first Ogg page arrives within about one
  20 ms frame. True crossfade or gapless playback is out of scope.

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
6 h. In the target design a stream that ends early reaches the bot as
"error", and `GuildPlayer` reopens it at the live edge. The media service
re-resolves the ref, which gets a fresh manifest. It gives up after 3
failures in 5 minutes. The PoC does not do this yet. A live item also
never seeks, never prefetches, and reports `durationMs: 0` and
`isStream: true`, which the panel already handles.

### 4.7 Keeping yt-dlp current

YouTube breaks extractors every few weeks. This is the same problem as the
pinned youtube-source snapshot, but yt-dlp ships fixes within days and has
stable releases.

- **Pin** the version in `media/Dockerfile`:
  `ARG YT_DLP_VERSION=<YYYY.MM.DD>`, then install that release's
  `yt-dlp_musllinux` binary (Alpine) and check its published SHA-256.
  Install `ffmpeg` from Alpine packages, which includes libopus. The bot
  image has neither.
- **Daily update, on the server (built):** a PR per release was dropped:
  yt-dlp releases several times a week, every self-hosted server would have
  to pull and rebuild each time, and CI can't test against YouTube, which
  often blocks GitHub's runners. Instead `media/update/yt-dlp-update.sh` runs
  from cron (05:17 UTC on the live server) and, when a release is newer than
  the running one and at least 24 h old:
  1. verifies the release's `SHA2-256SUMS` against yt-dlp's signing key,
     pinned in `media/update/yt-dlp-signing-key.asc` and checked by
     fingerprint (`AC0CBBE6…3B5A7581`), and takes the zip's checksum from it;
  2. builds a candidate image with `YT_DLP_VERSION` and `YT_DLP_SHA256` as
     build args (the Dockerfile checks the download against the checksum);
  3. smoke-tests it in a container hardened like the real one: a YouTube
     resolve through the VisionOS client and through the default clients
     (Node), a search, and ffmpeg's libopus;
  4. waits until `/healthz` reports `"streams": 0`, so no song is cut;
  5. swaps the image in, writes the two pins to `.env` (compose passes them
     as build args, so later rebuilds keep them), and rolls back to the
     `:previous` image and old `.env` if the service doesn't come up on the
     new version.
  Nothing from the network is used before it is validated, and `.env` is
  never sourced. Three failed days in a row post to
  `YT_DLP_UPDATE_WEBHOOK_URL` (a Discord webhook) if it is set. The log is
  `~/.local/state/fntu-yt-dlp-update/update.log`. `--dry-run` checks the
  signature chain only; `--no-deploy` builds and tests without deploying.
- **Go dependencies:** Dependabot (or Renovate) on `media/go.mod`, and
  `govulncheck` in CI fails the build on a known vulnerability in code the
  service actually calls.
- **Emergency path** for when YouTube breaks: run
  `media/update/yt-dlp-update.sh --force` (skips the 24 h wait). It
  restarts only the media container, once nothing is playing. The bots keep running; songs playing at that moment drop for a
  few seconds and resume through the player's retry. There is no self-update
  inside the running container (`yt-dlp -U` is not used), so the image stays
  reproducible.
- **JavaScript runtime:** recent yt-dlp releases need an external JS runtime
  to solve YouTube's player challenges. The media image has no Node, so it
  adds the runtime the pinned release recommends (Deno, a single binary)
  and passes it with `--js-runtimes`. Install yt-dlp's EJS challenge-solver
  component too if the release needs it. Check both against the pinned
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
3. **A cookies file** (`--cookies /run/secrets/youtube-cookies.txt`, a Docker
   secret given only to the media container) exported from a **throwaway**
   Google account, never a personal
   one. Accounts used this way can be rate-limited or banned. The file must
   never be logged, committed or copied into the image.

In every case: keep request volume low (resolve on demand plus 2-item
prefetch, a semaphore of 2, no bulk playlist expansion past the cap), and
surface "bot check" errors as their own log class so they aren't confused
with "nothing found".

### 4.9 Expected memory and CPU

**These are estimates. Nothing in this table was measured on the host.**

| | Lavalink today | Target design (estimate) |
|---|---|---|
| Idle, per host | ~660 MB (Lavalink JVM) + 2 × 165 MB bots ≈ **990 MB** | Media container ~10–20 MB (Go binary, no streams) + 2 × ~170–180 MB bots (`@discordjs/voice`, `davey`, queues) ≈ **350–380 MB** |
| Per playing server | Inside the JVM (Lavaplayer buffers, Opus encoder) | In the media container: one ffmpeg at ~15–30 MB RSS and ~1–3 % of one core. In the bot: ~1 % for Ogg demux, encryption and UDP. |
| Per resolve | HTTP call to Lavalink | In the media container: one short-lived yt-dlp process (Python, plus Node for JS challenges) at ~60–120 MB for 1–5 s. With a semaphore of 2, the peak is about 250 MB. |
| Song cache | n/a | Disk, not memory: a volume capped at 2 GB by default, shared by both bots and kept across restarts. |

Expected net result: about **610–640 MB saved while idle**, and while
playing roughly 30 MB per active server plus short yt-dlp spikes, all in
the media container. Give the media container a memory limit of about
1 GB (yt-dlp peak plus a full cache plus a handful of streams). To confirm,
measure `docker stats` and per-process RSS during §6 stage 2.

## 5. Configuration

| Variable | Where | Default | Notes |
|---|---|---|---|
| `MUSIC_MEDIA_URL` | bot | `http://127.0.0.1:8080` | Compose sets `http://media:8080`. |
| `MUSIC_MEDIA_TOKEN` | bot (instance file) | — | Required to start the bot. Instance-owned, unique per bot, redacted from logs. |
| `MEDIA_TOKENS` | media | — | Required. `name:token` pairs, tokens at least 32 characters. |
| `MEDIA_ADDR` | media | `:8080` | `local:media` uses `127.0.0.1:8080`. |
| `MUSIC_SOURCES` | media | every site (§4.2) | Add `spotify` to enable Spotify links. |
| `MUSIC_SEARCH_ORDER`, `MUSIC_MATCH_ORDER` | media | `youtube`; `youtube-isrc,youtube,soundcloud` | Compose defaults search to `spotify,youtube`. |
| `MUSIC_CACHE_DIR`, `MUSIC_CACHE_MAX_MB` | media | `/cache/audio`, 2048 | Kept across restarts; least recently played deleted first (§4.4). |
| `MUSIC_PLAYLIST_LIMIT`, `MEDIA_MAX_STREAMS` | media | 100, 20 | |
| `YT_DLP_PATH`, `FFMPEG_PATH`, `YT_DLP_JS_RUNTIMES` | media | `yt-dlp`, `ffmpeg`, — | The image pins yt-dlp and sets `node` (QuickJS was 8 s per lookup). |
| `YT_DLP_COOKIES_FILE` | media | — | Optional (§4.8). |
| `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` | media | — | Needed only with `spotify` in `MUSIC_SOURCES`. |

`MUSIC_BACKEND`, the `LAVALINK_*` variables and `YOUTUBE_REFRESH_TOKEN` are
gone.

## 6. Migration plan

The new player is built in layers. Each layer is tested before the next one
is built on it, and everything lands on one branch. `MUSIC_BACKEND` stays as
a one-line rollback switch until both bots have run on the native player for
two weeks. After that, Lavalink and the switch are deleted together. The
Lavalink gateway is frozen (bug fixes only) for the whole time.

| Stage | Builds | Tested by | Done when |
|---|---|---|---|
| **0. PoC** (done) | The flag, the PoC gateway, the yt-dlp and ffmpeg helpers | Unit tests | Builds and tests pass |
| **1. Foundations** | `media/api/openapi.yaml` and both code generators, with the CI check that generated code is current; the Go module skeleton and its CI (`go test -race`, `go vet`, `golangci-lint`, `govulncheck`); `internal/sources` with its config, canonical refs and `internal/match` scoring (the PoC resolver ported into per-site sources); the shared cleaning fixtures; `MusicQueue` in TypeScript; both dependency-rule tests | Unit tests only; no Discord, ffmpeg or network | Every queue control, route and ref is covered, config mistakes fail at startup, the generated code is current, and both boundary tests pass |
| **2. Media container and playback core** | Media side: `internal/server`, `internal/cache`, `internal/transcode`, `media/Dockerfile`, the compose networks and hardening. Bot side: `MediaServiceClient`, `VoicePlaybackSession`, `GuildPlayer` and `NativeMusicGateway` replacing the PoC gateway. | Unit tests against fakes; an HTTP contract test that runs the real media server against the real client; a check that the media container can't reach Postgres; then **a live test on one bot** (e.g. Pinecone) in a test server, with the other bot still on Lavalink | The live checklist passes: join, link and search, queue controls, seek, volume, a 2-hour livestream, gapless next track from the cache, restarting the media container mid-song (audio resumes), disconnect/move cleanup, panel rendering, no stutter while the bot is busy chatting, and RSS/CPU measured for both containers |
| **3. Spotify and playlists** | The Spotify `MetadataSource` with the matcher wired in, playlist and album loading with today's 6-item cap, Spotify-first text search | Matcher tests on recorded results, then a live run of about 50 real Spotify links | At least 95 % of the sample plays the right recording; misses fall back cleanly |
| **4. Features and parity** | `AutoQueueService`, `PlaybackLyricsService` and `VoiceLifecycleService` (moved from the Lavalink gateway with their tests), filter presets, stage channels, livestream re-resolve | The moved unit tests, then a live run of each feature | Everything in the §2 table works on native, and `MusicBackendUnsupportedError` is gone |
| **5. Both bots on native** | No new code: both bots switch to `MUSIC_BACKEND=native` and share the media container | Two weeks of normal use. Lavalink stays in compose (behind a compose profile) as the rollback. | No rollback needed; yt-dlp bot-check and failure counts are acceptable |
| **6. Remove Lavalink** | Delete the `lavalink` service, `lavalink/application.yml`, the `local:lavalink` scripts, `lavalink-client`, `src/infrastructure/lavalink/`, the `LAVALINK_*` variables, `MUSIC_BACKEND`, and the `YOUTUBE_REFRESH_TOKEN` and remote-cipher setup. Slim `MusicPlayerGateway` (§3.12). | `npm run check` and a short live smoke test | Lavalink is gone |
| **7. Later, on demand** | The KKBOX adapter (§4.3), more sources from the list in §4.2a | Per item | As needed |

**Progress (2026-12-09):** stages 1 to 4 and 6 are built on
`feat/native-music-backend`, one commit each. Stage 5's soak was skipped at
the owner's request, so the live checks of stages 2 to 4 and 6 are gathered
into one checklist in §9, and `v0.3.0` is the rollback.

## 7. Risks

- **yt-dlp breakage** is the same kind of risk as youtube-source breakage,
  but yt-dlp releases are faster and stable, and the update path is a
  one-line build argument (§4.7).
- **The media container is shared:** if it goes down, music stops on both
  bots, including songs already playing. Docker restarts it, each bot's
  player reopens the stream at the same position (up to 3 tries), and the
  queue is kept. Expect a few seconds of silence, not a lost queue. Stage 2
  tests exactly this.
- **ffmpeg processes add up** in the media container, one per playing
  server, at about 25 MB each. A few servers is far below any limit, and the
  stream cap (20) bounds it.
- **Two languages.** The media service adds Go to a TypeScript repo: a second
  toolchain, a second dependency set to patch, and the title/artist
  cleaning in two languages. The single OpenAPI file with generated code on
  both sides, the shared JSON fixtures, `govulncheck`, one repo and one
  release for both sides, and the contract test in stage 2 keep that
  contained.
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

## 8. Layout

**Media service (`media/`, Go):** `api/openapi.yaml` (the contract; Go
models and the bot's zod schemas are generated from it), `cmd/media`
(wiring), and `internal/` packages: `config`, `server` (auth, rate limit,
handlers), `sources` (site registry, canonical refs), `spotify` (metadata
only), `match` (scoring), `resolve`, `ytdlp`, `transcode`, `cache`,
`textclean` (shares JSON fixtures with the TypeScript cleaners) and
`archtest` (only `ytdlp` and `transcode` may run processes). `Dockerfile`
builds the hardened image; `.github/workflows/media.yml` runs vet, race
tests, golangci-lint, govulncheck and the generated-code checks.

**Bot (TypeScript):**

- `src/domain/music/`: `MusicQueue`, title and artist cleaning, lyric lines.
- `src/application/music/`: the `MediaService` port, `player/GuildPlayer`
  (queue, retries, prefetch, position clock) and the `PlaybackSession` port,
  and `features/` (`AutoQueueService`, `PlaybackLyricsService`,
  `VoiceLifecycleService`, the `LyricsResolver` port).
- `src/infrastructure/media-service/`: `MediaServiceClient` and the
  generated `media-api.gen.ts`.
- `src/infrastructure/native-music/`: `NativeMusicGateway` and
  `VoicePlaybackSession` (the only importer of `@discordjs/voice`).
- `src/infrastructure/lyrics/synced-lyrics-resolver.ts`.
- `scripts/local-media.ps1` (`npm run local:media`); `local:setup` installs a
  pinned, hash-checked `yt-dlp.exe`.
- Tests: `tests/music/native/`, `tests/music/music-queue.test.ts`,
  `tests/architecture/music-boundaries.test.ts`, and the Go tests.

## 9. What was and wasn't verified

**Verified (dev worktree, Windows, Node 22, Go 1.26):**

- After every stage: `tsc`, the full vitest suite (443 files at stage 4),
  ESLint on every file the change adds or touches, and `go vet` plus
  `go test` for the media module. `npm run lint` over the whole repo still
  fails on about 1,000 errors that predate this work, in files it doesn't
  touch.
- Unit and contract tests cover: every queue control; routing, refs and
  refusals for each site; the match scoring; cache singleflight, TTL and
  LRU; the HTTP server's auth, rate limit and body limits; the client's zod
  validation and error mapping; `GuildPlayer` retries, early-end reopen,
  prefetch and filter clock; the autoqueue vote, rerolls and exclusions;
  lyrics retries and stale results; the lifecycle timers and 24/7; and the
  boundary rules on both sides.

**Verified live (2026-12-09, the production server, both bots):** the
media image builds and runs read-only as uid 10001 with every capability
dropped; it reaches the internet but not Postgres, and the bots reach it.
Search, YouTube links, mixes and playlists, Spotify tracks and albums
(matched to YouTube), SoundCloud tracks and sets, refusals and a wrong token
(401) all behave; streams are Ogg Opus with the first byte in about 50 ms,
with seek and filters too. Both bots start with "Native music backend
ready". Idle memory: media 7 MB against Lavalink's 662 MB. The run found
three bugs, fixed in the commit after stage 6 (yt-dlp's one-file build
can't unpack in the noexec container; mixes needed the watch-page URL;
playlists needed flat listing).

**Still to check live — needs someone in a voice channel.** Items 1 and 7
below are partly done (above); the rest are open. None of this has run against real
Discord, YouTube or Spotify yet. Before release, on one bot in a test server:

1. `docker compose build media` succeeds (the Docker daemon was off here),
   the container starts read-only as uid 10001, `/healthz` is healthy, and it
   can't reach Postgres.
2. yt-dlp (pinned 2026.12.06) with Node resolves and downloads a normal
   YouTube video; ffmpeg streams Ogg Opus that `@discordjs/voice` plays.
3. Join, link, search, queue controls, seek, volume and every filter preset
   sound right, and the panel tracks the position.
4. The next track starts from the cache with no gap.
5. A 2-hour livestream keeps playing (§4.6) and reopens if it drops.
6. Restarting the media container mid-song resumes audio at about the same
   position.
7. Spotify: about 50 real track, album and playlist links; at least 95 %
   play the right recording.
8. Autoqueue: the YouTube mix lookup (`playlist?list=RD…`) returns options,
   the vote and rerolls work, and the winner plays.
9. Synced lyrics appear and follow the song.
10. Stage channels: the bot becomes a speaker.
11. Disconnect and move cleanup, empty-channel pause and resume, empty-queue
    leave, and 24/7.
12. No stutter while the bot is busy chatting; RSS and CPU of both
    containers measured (§4.9 figures are estimates).
13. Native Windows: `npm run local:setup` then `local:start` brings up the
    media service (Go and ffmpeg installed) and the bot plays. yt-dlp on
    Windows may need a JS runtime such as Deno for YouTube.
