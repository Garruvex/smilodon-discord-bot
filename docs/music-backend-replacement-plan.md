# Replacing Lavalink with an in-process music backend

Status: design plus proof of concept (PoC), 2026-12-09. The PoC is behind
`MUSIC_BACKEND=native`, and `lavalink` stays the default. Section 8 says what
was and wasn't verified.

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
| Text search | `spsearch:` first, `ytsearch:` as fallback (`searchWithFallback`) | `yt-dlp ytsearch1:<q>`. Spotify-first search moves to the Web API matcher (§3.3). | Replaced | YouTube search only |
| Direct URLs (YouTube, SoundCloud, Bandcamp, Twitch, Vimeo, Nico) | youtube-source plus Lavaplayer's built-in sources | yt-dlp extractors, restricted to a host allowlist | Replaced | Yes |
| New sources: Bilibili, Mixcloud, files uploaded to Discord | Not available today (Discord attachments only through the generic `http` source) | yt-dlp extractors. Discord files only from `cdn.discordapp.com`/`media.discordapp.net` `/attachments/` paths over https. See §3.2a. | New | Yes (allowlist) |
| Generic `http` source (any URL) | Lavaplayer `http: true` | **Dropped on purpose.** Letting yt-dlp or ffmpeg fetch any URL a user pastes is SSRF into the compose network (Postgres, the Docker host, cloud metadata). Unlisted hosts are refused. | Dropped | Enforced |
| Playlists/albums | Lavalink `loadType: "playlist"`, capped at 6 by `*LoadLimit` | `yt-dlp --flat-playlist -J` with the same cap, plus Spotify Web API for Spotify playlists and albums | Replaced | No (`--no-playlist`) |
| Spotify/Apple Music links | LavaSrc: metadata from the Web API, then `ytsearch:"ISRC"`, `ytsearch:%QUERY%`, `scsearch:%QUERY%` | Same mirror model, done in-process (§3.3) | Replaced | Refused with "nothing playable" |
| Play/queue/skip/skipTo/previous | `lavalink-client` queue | In-process queue per guild | Replaced | Yes |
| Pause/resume | Lavalink player | `AudioPlayer.pause/unpause` | Replaced | Yes |
| Seek/replay | Lavalink seek | Restart ffmpeg with input-side `-ss` (an HTTP range request) | Replaced | Yes |
| Volume (0–`maximum`) | Lavalink volume filter | ffmpeg `volume=` filter, applied by restarting at the current position. A later option is `inlineVolume` with a JS Opus encoder (§3.5). | Replaced | Yes |
| Repeat off/track/queue | `setRepeatMode` | Handled in `advance()` | Replaced | Yes |
| Shuffle/remove/move/clear | `player.queue.*` | Array operations | Replaced | Yes |
| Filter presets (nightcore, vaporwave, bassboost, pop, 8D, karaoke, vibrato, tremolo) | `filterManager` | ffmpeg `-af` chains (§3.5). Speed-changing presets also scale the position clock. | Replaced | Only `off`. Others throw `MusicBackendUnsupportedError`. |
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

## 3. Design

```
/play query
  → PlaybackService (unchanged)
  → NativePlayerGateway
      ├─ SourceResolver ── yt-dlp -J ──────────────┐   (YouTube/SoundCloud/…)
      │                └─ SpotifyMetadata → match ─┘   (Spotify links: metadata only)
      ├─ PrefetchCache (temp dir, TTL + size cap)  ← yt-dlp download of next 1–2
      ├─ ffmpeg (file or URL → Opus/Ogg, filters, volume, -ss)
      └─ @discordjs/voice AudioPlayer → VoiceConnection (DAVE, AES-GCM)
```

### 3.1 Process and encoding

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

### 3.2 Resolution with yt-dlp (YouTube, SoundCloud, others)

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

### 3.2a Sources in scope

| Source | Links accepted | Notes |
|---|---|---|
| YouTube / YouTube Music | `youtube.com` (incl. `music.`), `youtu.be` | Main source, also the default for text search |
| SoundCloud | `soundcloud.com` (incl. `on.` short links) | Some major-label tracks are 30-second previews only |
| Bandcamp, Twitch, Vimeo, Niconico | their domains | Carried over from Lavalink |
| **Bilibili** | `bilibili.com` | Chinese, anime, VOCALOID and cover music. The `b23.tv` short links stay off the list until yt-dlp's handling of them has been checked, because yt-dlp follows redirects without re-checking the list. |
| **Mixcloud** | `mixcloud.com` | DJ mixes and radio shows. Long items (often 1–2 h) are resolved but never buffered to the cache (§3.4). |
| **Discord attachments** | `https://cdn.discordapp.com/attachments/…`, `https://media.discordapp.net/attachments/…` | A file someone uploaded to a channel. Discord's signed links expire after about a day, so these are played from the link (resolved when queued) and never re-resolved. Only audio/video files decode; anything else fails as "nothing playable". |

Not in the first version, but each is one more allowlist entry plus a test
when people ask for it: NetEase Cloud Music (free tracks only), Internet
Archive, TikTok/X/Instagram/Reddit clips, podcasts (direct mp3 links), and
internet radio (Icecast/SHOUTcast streams, played by ffmpeg directly, which
suits 24/7 mode). Each extra site is another yt-dlp extractor that can
break, so they are added on demand.

### 3.3 Spotify and other metadata-only services, then a mirror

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

### 3.4 Prefetch with no gap (temporary cache)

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

### 3.5 Filters as ffmpeg chains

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

### 3.6 Livestreams

The yt-dlp media URL for a live YouTube stream is an HLS manifest, and ffmpeg
follows it natively (it keeps reloading the playlist), so playback isn't
limited by youtube-source's segment handling. **We expect this to avoid the
known youtube-source livestream cutoff, but that hasn't been verified (§8).**
The remaining limit is that the manifest URL itself expires after about
6 h. The full implementation must treat an ffmpeg exit on a live item as a
"re-resolve and restart" event instead of "track ended" (and give up after
3 failures in 5 minutes). The PoC does not do this yet. A live item also
never seeks, never prefetches, and reports `durationMs: 0` and
`isStream: true`, which the panel already handles.

### 3.7 Keeping yt-dlp current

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

### 3.8 YouTube bot checks and cookies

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

### 3.9 Expected memory and CPU

**These are estimates. Nothing in this table was measured on the host.**

| | Lavalink today | Native (estimate) |
|---|---|---|
| Idle, per host | ~660 MB (Lavalink JVM) + 2 × 165 MB bots | 0 MB backend + 2 × ~175–185 MB bots (`@discordjs/voice`, `davey`, a queue per guild) |
| Per playing guild | Inside the JVM (Lavaplayer buffers, Opus encoder) | One ffmpeg process at ~15–30 MB RSS and ~1–3 % of one core (decode + libopus at 128 kbps). Node adds ~1 % for Ogg demux, encryption and UDP. |
| Per resolve | HTTP call to Lavalink | One short-lived yt-dlp process (Python, plus Node for JS challenges) at ~60–120 MB for 1–5 s. With a semaphore of 2, the transient peak is about 250 MB. |
| Prefetch disk | n/a | ≤ 512 MB tmpfs per instance (this counts as memory on tmpfs, so size the cap with that in mind) |

Expected net result: about **640 MB saved while idle**, and while playing
roughly 30 MB per active guild plus short yt-dlp spikes. To confirm, measure
`docker stats` and per-process RSS during stage 2 below.

## 4. Configuration

| Variable | Default | Notes |
|---|---|---|
| `MUSIC_BACKEND` | `lavalink` | `lavalink` or `native`. Implemented. |
| `LAVALINK_PASSWORD` | — | Now required only when `MUSIC_BACKEND=lavalink`. Implemented. |
| `YT_DLP_PATH` | `yt-dlp` | Implemented. |
| `FFMPEG_PATH` | `ffmpeg` | Implemented. |
| `MUSIC_CACHE_DIRECTORY`, `MUSIC_CACHE_MAX_MB`, `MUSIC_CACHE_TTL_MINUTES` | tmp, 512, 120 | Planned (§3.4). |
| `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` | — | Move from the Lavalink container to the bots. Planned (§3.3). |
| `YOUTUBE_COOKIES_FILE`, `YT_DLP_POT_PROVIDER_URL` | — | Optional. Planned (§3.8). |

## 5. Migration plan

Each stage can be rolled back by flipping `MUSIC_BACKEND` back to `lavalink`
and restarting that bot. Lavalink keeps running until the last stage.

1. **PoC (this change).** The flag, `NativePlayerGateway`, yt-dlp resolver,
   ffmpeg pipeline and unit tests. Lavalink stays the default everywhere.
2. **Live trial on one bot.** Install `ffmpeg` and pinned `yt-dlp` in the
   runtime image, then set `MUSIC_BACKEND=native` for **one** instance (for
   example Pinecone) on a test guild. The other bot stays on Lavalink, which
   is still in compose. Check: join, play URL and search, queue, skip,
   seek, volume, a 2-hour livestream, disconnect/move cleanup, panel
   rendering, and RSS/CPU measurements.
3. **Parity work.** Spotify matcher behind the `MetadataSource` interface
   (§3.3), playlists, prefetch cache
   (§3.4), filters (§3.5), autoqueue and vote (port `LavalinkAutoQueue`
   onto the resolver), lyrics wiring (reuse `resolveSyncedLyrics` and the
   cache), live re-resolve (§3.6), empty-channel/queue timers, stage
   unsuppress. Move the shared pieces (play history, timers, lyrics
   selection, vote state) out of `LavalinkPlayerGateway` into backend-neutral
   helpers so both gateways use the same code instead of copies.
4. **Both bots on native** for at least two weeks. Keep the Lavalink service
   in compose, but make the bots' `depends_on: lavalink` conditional on the
   flag, or move it to a compose profile.
5. **Remove Lavalink:** the `lavalink` service, `lavalink/application.yml`,
   the `local:lavalink` scripts, the `lavalink-client` dependency,
   `src/infrastructure/lavalink/`, the `LAVALINK_*` variables, and the
   `YOUTUBE_REFRESH_TOKEN` and remote-cipher configuration.
6. **Later, on demand:** the KKBOX adapter for the matcher (§3.3), then
   other sources from the "not in the first version" list in §3.2a.

## 6. Risks

- **yt-dlp breakage** is the same kind of risk as youtube-source breakage,
  but yt-dlp releases are faster and stable, and the update path is a
  one-line build argument (§3.7).
- **The PoC runs ffmpeg once per guild:** with many concurrent guilds,
  processes add up. Two bots in a few guilds is far below any limit, but the
  number to watch is concurrent playing guilds × ~25 MB.
- **Event-loop stalls** in the bot (chat, D&D, database) can now cause audio
  jitter, because Opus packets are sent from Node. `@discordjs/voice` keeps
  about one second of buffer. Watch for "audio stutters during heavy chat"
  in stage 2. If it shows up, the fix is to move the player into a
  `worker_thread`.
- **Spotify API access** can change under us (§3.3).

## 7. PoC layout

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

## 8. What was and wasn't verified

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
- **The livestream claim** (§3.6) is reasoning from how ffmpeg handles HLS,
  not a test.
- **All memory and CPU figures** in §3.9 are estimates.
- The yt-dlp JS-runtime and PO-token details (§3.7, §3.8) must be checked
  against the release that actually gets pinned.
- The runtime Docker image doesn't yet install `ffmpeg` or `yt-dlp`, so
  `MUSIC_BACKEND=native` will fail to play inside the current image until
  stage 2 adds them.
