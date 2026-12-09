#!/usr/bin/env bash
# Keeps the media service's yt-dlp current, safely. Run it daily (cron); it
# does nothing on most days.
#
#   1. Find yt-dlp's latest release on GitHub. Stop unless it is newer than
#      the running one and at least YT_DLP_MIN_RELEASE_AGE_HOURS old (a bad
#      release is usually pulled within hours).
#   2. Download that release's SHA2-256SUMS and verify its signature against
#      the yt-dlp signing key pinned in this directory, by fingerprint. Take
#      the checksum for yt-dlp_musllinux.zip from it.
#   3. Build a candidate image with that version and checksum (the Dockerfile
#      checks the download against the checksum). The running service is
#      untouched.
#   4. Smoke-test the candidate in a throwaway container hardened like the
#      real one: resolve a YouTube video through both client paths, search,
#      and run ffmpeg. A failure stops here.
#   5. Wait until the media service has no active streams, so no song is cut.
#   6. Swap the image in, record the version in .env, and check it came up;
#      on any failure, put the previous image and .env back.
#
# Nothing from the network is used before it is validated: the tag and the
# checksum must match strict patterns, and the checksum must come from a
# signed file. .env is never sourced; only its two YT_DLP_* lines are
# rewritten (and YT_DLP_UPDATE_WEBHOOK_URL is read, if set, for alerts).
#
# Usage: yt-dlp-update.sh [--dry-run | --no-deploy] [--force]
#   --dry-run    steps 1-2 only (always checks the signature chain)
#   --no-deploy  steps 1-4: build and smoke-test, but don't swap it in
#   --force      go ahead even if the latest release is already running
set -Eeuo pipefail
umask 077

readonly SIGNING_FINGERPRINT="AC0CBBE6848D6A873464AF4E57CF65933B5A7581"
readonly ASSET="yt-dlp_musllinux.zip"
readonly VERSION_PATTERN='^[0-9]{4}\.[0-9]{2}\.[0-9]{2}(\.[0-9]{1,6})?$'
readonly SHA_PATTERN='^[0-9a-f]{64}$'
readonly WEBHOOK_PATTERN='^https://(discord\.com|discordapp\.com)/api/webhooks/[0-9]{1,30}/[A-Za-z0-9_-]{1,100}$'
readonly SMOKE_VIDEO="https://www.youtube.com/watch?v=dQw4w9WgXcQ"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="${REPO_DIR:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
STATE_DIR="${STATE_DIR:-$HOME/.local/state/fntu-yt-dlp-update}"
SERVICE="${MEDIA_SERVICE:-media}"
IMAGE="${MEDIA_IMAGE:-fntu-media:local}"
CANDIDATE="${IMAGE%%:*}:candidate"
PREVIOUS="${IMAGE%%:*}:previous"
MIN_AGE_HOURS="${YT_DLP_MIN_RELEASE_AGE_HOURS:-24}"
IDLE_WAIT_MINUTES="${YT_DLP_IDLE_WAIT_MINUTES:-360}"
ALERT_AFTER_FAILURES="${YT_DLP_ALERT_AFTER_FAILURES:-3}"
DRY_RUN=0 NO_DEPLOY=0 FORCE=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --no-deploy) NO_DEPLOY=1 ;;
    --force) FORCE=1 ;;
    *) echo "usage: $0 [--dry-run | --no-deploy] [--force]" >&2; exit 2 ;;
  esac
done

ENV_FILE="$REPO_DIR/.env"
WORK=""

log() { printf '%s yt-dlp-update: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

cleanup() { [[ -n "$WORK" && -d "$WORK" ]] && rm -rf -- "$WORK"; }
trap cleanup EXIT

# Reads one KEY=value line from .env without executing anything in it.
env_value() {
  local key="$1"
  [[ -f "$ENV_FILE" ]] || return 0
  { grep -E "^${key}=" "$ENV_FILE" || true; } | tail -n 1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

# Optional Discord webhook alert. The message is built only from validated
# values (versions, counts), never from raw network text.
notify() {
  local message="$1" url
  url="$(env_value YT_DLP_UPDATE_WEBHOOK_URL)"
  [[ -n "$url" ]] || return 0
  if [[ ! "$url" =~ $WEBHOOK_PATTERN ]]; then
    log "YT_DLP_UPDATE_WEBHOOK_URL isn't a Discord webhook URL; not alerting"
    return 0
  fi
  jq -n --arg content "$message" '{content: $content, allowed_mentions: {parse: []}}' |
    curl --proto '=https' --tlsv1.2 -fsS --max-time 15 -H 'Content-Type: application/json' --data @- "$url" >/dev/null ||
    log "webhook alert failed"
}

failures_file() { printf '%s/consecutive-failures' "$STATE_DIR"; }

record_failure() {
  local reason="$1" count=0
  [[ -f "$(failures_file)" ]] && count="$(tr -cd '0-9' <"$(failures_file)")"
  count=$(( ${count:-0} + 1 ))
  printf '%s\n' "$count" >"$(failures_file)"
  log "FAILED ($count in a row): $reason"
  if (( count == ALERT_AFTER_FAILURES )); then
    notify "Music: the automatic yt-dlp update has failed ${count} days in a row (${reason}). The bots still run the previous version. Check ${STATE_DIR}/update.log on the server."
  fi
  exit 1
}

fetch() { # url dest
  curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --max-time 60 --max-filesize 1048576 -o "$2" "$1"
}

compose() { docker compose "$@"; }

running_version() {
  compose exec -T "$SERVICE" yt-dlp --version </dev/null 2>/dev/null | tr -d '\r' | head -n 1
}

# How many songs are playing. Fails (so the caller waits) when it can't tell.
active_streams() {
  local body n
  body="$(compose exec -T "$SERVICE" wget -qO- http://127.0.0.1:8080/healthz </dev/null 2>/dev/null)" &&
    n="$(jq -er '.streams | numbers' <<<"$body" 2>/dev/null)" && { echo "$n"; return 0; }
  # A service too old to report it: count its ffmpeg processes.
  n="$(compose exec -T "$SERVICE" sh -c 'for p in /proc/[0-9]*; do cat "$p/comm"; done 2>/dev/null | grep -c "^ffmpeg$"; true' </dev/null 2>/dev/null)" &&
    [[ "$n" =~ ^[0-9]+$ ]] && { echo "$n"; return 0; }
  # Not running at all: nothing is playing.
  [[ -z "$(compose ps -q --status running "$SERVICE" 2>/dev/null)" ]] && { echo 0; return 0; }
  return 1
}

# Rewrites only the YT_DLP_VERSION and YT_DLP_SHA256 lines, atomically,
# keeping .env's permissions.
write_env_pins() { # version sha
  local tmp
  tmp="$(mktemp "$ENV_FILE.XXXXXX")"
  if [[ -f "$ENV_FILE" ]]; then
    chmod --reference="$ENV_FILE" "$tmp"
    grep -Ev '^YT_DLP_(VERSION|SHA256)=' "$ENV_FILE" >"$tmp" || true
  fi
  printf 'YT_DLP_VERSION=%s\nYT_DLP_SHA256=%s\n' "$1" "$2" >>"$tmp"
  mv -f -- "$tmp" "$ENV_FILE"
}

smoke_test() { # image
  local image="$1" run=(docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges:true
    --user 10001:10001 --memory 768m --pids-limit 256
    --tmpfs /cache:size=256m,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700
    --tmpfs /tmp:size=16m,noexec,nosuid,nodev)
  local json
  # The fast path the service tries first, then yt-dlp's default clients
  # (the fallback, which needs the JS runtime).
  for client in "youtube:player_client=visionos" ""; do
    local args=(--ignore-config --no-warnings --no-playlist --dump-single-json --js-runtimes node
      -f "bestaudio[acodec=opus]/bestaudio/best[height<=480]/best")
    [[ -n "$client" ]] && args+=(--extractor-args "$client")
    json="$(timeout 120 "${run[@]}" --entrypoint yt-dlp "$image" "${args[@]}" -- "$SMOKE_VIDEO" </dev/null)" || return 1
    jq -e '(.url | type == "string" and startswith("https://")) and (.duration > 0)' <<<"$json" >/dev/null || return 1
  done
  json="$(timeout 120 "${run[@]}" --entrypoint yt-dlp "$image" --ignore-config --no-warnings \
    --flat-playlist --dump-single-json -- "ytsearch3:never gonna give you up" </dev/null)" || return 1
  jq -e '.entries | length > 0' <<<"$json" >/dev/null || return 1
  # Capture first: grep -q would close the pipe early, which pipefail reports
  # as a failure.
  local encoders
  encoders="$(timeout 30 "${run[@]}" --entrypoint ffmpeg "$image" -hide_banner -encoders </dev/null 2>/dev/null)" || return 1
  grep -q libopus <<<"$encoders" || return 1
}

main() {
  cd "$REPO_DIR" # docker compose reads compose.yaml and .env from here
  mkdir -p -m 700 "$STATE_DIR"
  exec 9>"$STATE_DIR/lock"
  if ! flock -n 9; then
    log "another run is in progress; exiting"
    exit 0
  fi
  for tool in docker curl jq gpg gpgv flock timeout sha256sum; do
    command -v "$tool" >/dev/null || record_failure "$tool is not installed"
  done
  [[ "$MIN_AGE_HOURS" =~ ^[0-9]{1,4}$ && "$IDLE_WAIT_MINUTES" =~ ^[0-9]{1,5}$ && "$ALERT_AFTER_FAILURES" =~ ^[0-9]{1,3}$ ]] ||
    record_failure "a YT_DLP_* setting isn't a whole number"

  WORK="$(mktemp -d)"

  # 1. Latest release, validated.
  fetch "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest" "$WORK/release.json" ||
    record_failure "couldn't reach GitHub"
  local latest published
  latest="$(jq -r '.tag_name // empty' "$WORK/release.json")"
  published="$(jq -r '.published_at // empty' "$WORK/release.json")"
  [[ "$latest" =~ $VERSION_PATTERN ]] || record_failure "GitHub returned an unexpected release tag"

  local current
  current="$(running_version || true)"
  [[ "$current" =~ $VERSION_PATTERN ]] || current="$(env_value YT_DLP_VERSION)"
  [[ "$current" =~ $VERSION_PATTERN ]] ||
    current="$(grep -Eo 'YT_DLP_VERSION:-[0-9.]+' "$REPO_DIR/media/Dockerfile" | head -n 1 | cut -d- -f2)"
  [[ "$current" =~ $VERSION_PATTERN ]] || record_failure "couldn't tell which yt-dlp is running (is the media service up?)"

  if [[ "$latest" == "$current" ]] || [[ "$(printf '%s\n%s\n' "$current" "$latest" | sort -V | tail -n 1)" != "$latest" ]]; then
    log "up to date ($current)"
    if (( ! FORCE && ! DRY_RUN )); then
      rm -f -- "$(failures_file)"
      exit 0
    fi
  fi
  local published_epoch age_hours
  published_epoch="$(date -u -d "$published" +%s 2>/dev/null)" || record_failure "release has no valid publish time"
  age_hours=$(( ($(date -u +%s) - published_epoch) / 3600 ))
  if (( age_hours < MIN_AGE_HOURS && ! FORCE && ! DRY_RUN )); then
    log "$latest is out but only ${age_hours}h old (waiting for ${MIN_AGE_HOURS}h); staying on $current"
    exit 0
  fi
  if [[ "$latest" == "$current" ]]; then
    log "checking $latest again (--force or --dry-run)"
  else
    log "update available: $current -> $latest"
  fi

  # 2. Signed checksums.
  local base="https://github.com/yt-dlp/yt-dlp/releases/download/$latest"
  fetch "$base/SHA2-256SUMS" "$WORK/SHA2-256SUMS" || record_failure "couldn't download SHA2-256SUMS for $latest"
  fetch "$base/SHA2-256SUMS.sig" "$WORK/SHA2-256SUMS.sig" || record_failure "couldn't download the signature for $latest"
  gpg --batch --quiet --dearmor <"$SCRIPT_DIR/yt-dlp-signing-key.asc" >"$WORK/keyring.gpg"
  local status
  status="$(gpgv --status-fd 1 --keyring "$WORK/keyring.gpg" "$WORK/SHA2-256SUMS.sig" "$WORK/SHA2-256SUMS" 2>/dev/null)" ||
    record_failure "the signature on SHA2-256SUMS for $latest did not verify"
  grep -Eq "^\[GNUPG:\] VALIDSIG .* ${SIGNING_FINGERPRINT}\$|^\[GNUPG:\] VALIDSIG ${SIGNING_FINGERPRINT} " <<<"$status" ||
    record_failure "SHA2-256SUMS for $latest wasn't signed by the pinned yt-dlp key"
  local sha
  sha="$(awk -v asset="$ASSET" '$2 == asset { print $1 }' "$WORK/SHA2-256SUMS" | head -n 1)"
  [[ "$sha" =~ $SHA_PATTERN ]] || record_failure "SHA2-256SUMS for $latest has no valid entry for $ASSET"
  log "signature verified (key $SIGNING_FINGERPRINT); $ASSET sha256 $sha"

  if (( DRY_RUN )); then
    log "dry run: would build, test and deploy $latest"
    exit 0
  fi

  # 3. Candidate image.
  local revision
  revision="$(git -C "$REPO_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  docker build --quiet -t "$CANDIDATE" --build-arg "YT_DLP_VERSION=$latest" --build-arg "YT_DLP_SHA256=$sha" \
    --build-arg "BUILD_SHA=$revision" "$REPO_DIR/media" >/dev/null || record_failure "building the $latest image failed"

  # 4. Smoke test.
  smoke_test "$CANDIDATE" || record_failure "$latest failed the smoke test (YouTube resolve, search or ffmpeg)"
  log "candidate passed the smoke test"

  if (( NO_DEPLOY )); then
    log "--no-deploy: $latest built and tested as $CANDIDATE; not deploying"
    exit 0
  fi

  # 5. Wait for silence.
  local waited=0 streams
  while :; do
    streams="$(active_streams)" || streams="an unknown number of"
    [[ "$streams" == 0 ]] && break
    if (( waited >= IDLE_WAIT_MINUTES )); then
      log "still $streams stream(s) after ${waited} min; trying again on the next run"
      exit 0
    fi
    log "$streams stream(s) playing; checking again in 10 min"
    sleep 600
    waited=$(( waited + 10 ))
  done

  # 6. Swap in, with rollback.
  cp -p -- "$ENV_FILE" "$WORK/env.backup" 2>/dev/null || true
  docker image tag "$IMAGE" "$PREVIOUS" 2>/dev/null || true
  docker image tag "$CANDIDATE" "$IMAGE"
  write_env_pins "$latest" "$sha"
  if compose up -d --no-build --wait "$SERVICE" </dev/null >/dev/null 2>&1 && [[ "$(running_version)" == "$latest" ]]; then
    docker image rm "$CANDIDATE" >/dev/null 2>&1 || true
    rm -f -- "$(failures_file)"
    log "updated yt-dlp $current -> $latest"
    notify "Music: yt-dlp updated automatically, ${current} -> ${latest}."
    exit 0
  fi
  log "the updated service didn't come up; rolling back to $current"
  docker image tag "$PREVIOUS" "$IMAGE" 2>/dev/null || true
  [[ -f "$WORK/env.backup" ]] && cp -p -- "$WORK/env.backup" "$ENV_FILE"
  compose up -d --no-build --wait "$SERVICE" </dev/null >/dev/null 2>&1 || true
  record_failure "$latest didn't start; rolled back to $current"
}

main "$@"
