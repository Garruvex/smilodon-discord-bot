$ErrorActionPreference = "Stop"

# Runs the shared media service (media/) natively for local development.
# Needs Go, ffmpeg on PATH (or FFMPEG_PATH), and yt-dlp (local:setup puts a
# pinned copy in tools/local). Settings come from the root .env.
$projectRoot = Split-Path -Parent $PSScriptRoot
$toolsDirectory = Join-Path $projectRoot "tools\local"

if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
  throw "Go is not installed. Install Go 1.26 or newer (https://go.dev/dl/)."
}
if (-not $env:MEDIA_TOKENS) {
  throw "MEDIA_TOKENS is missing from .env. Add one name:token pair per bot."
}
if (-not $env:MEDIA_ADDR) { $env:MEDIA_ADDR = "127.0.0.1:8080" }
$localYtDlp = Join-Path $toolsDirectory "yt-dlp.exe"
if (-not $env:YT_DLP_PATH -and (Test-Path -LiteralPath $localYtDlp)) { $env:YT_DLP_PATH = $localYtDlp }
# The service empties its cache directory on start, so it gets one of its own.
$env:MUSIC_CACHE_DIR = Join-Path $toolsDirectory "media-cache"

Push-Location (Join-Path $projectRoot "media")
try {
  go run ./cmd/media
  exit $LASTEXITCODE
}
finally {
  Pop-Location
}
