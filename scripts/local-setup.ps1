$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$toolsDirectory = Join-Path $projectRoot "tools\local"
$downloadsDirectory = Join-Path $toolsDirectory "downloads"
$ytDlpVersion = "2026.12.06"
$ytDlpSha256 = "ac8abef21e2c2a6a341cff7969b05497aad40390b22beb5ab1bd1cdcf8792df5"
$ytDlpExecutable = Join-Path $toolsDirectory "yt-dlp.exe"

New-Item -ItemType Directory -Force -Path $downloadsDirectory | Out-Null

# yt-dlp for the media service (npm run local:media), pinned and checked
# against its published SHA-256 like the container image's copy.
if (-not (Test-Path -LiteralPath $ytDlpExecutable) -or (Get-FileHash -LiteralPath $ytDlpExecutable -Algorithm SHA256).Hash -ne $ytDlpSha256) {
  Write-Host "Downloading yt-dlp $ytDlpVersion..."
  $ytDlpDownload = Join-Path $downloadsDirectory "yt-dlp.exe"
  curl.exe -fL --retry 3 --output $ytDlpDownload "https://github.com/yt-dlp/yt-dlp/releases/download/$ytDlpVersion/yt-dlp.exe"
  if ((Get-FileHash -LiteralPath $ytDlpDownload -Algorithm SHA256).Hash -ne $ytDlpSha256) {
    Remove-Item -LiteralPath $ytDlpDownload -Force
    throw "The downloaded yt-dlp.exe did not match its pinned SHA-256."
  }
  Move-Item -LiteralPath $ytDlpDownload -Destination $ytDlpExecutable -Force
}
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
  Write-Warning "ffmpeg is not on PATH. Install it (winget install Gyan.FFmpeg) or set FFMPEG_PATH in .env before npm run local:media."
}

# Portable PostgreSQL, for local dev/testing of the Postgres persistence
# backend without Docker. Optional — skip this block by deleting it if you
# only ever use PERSISTENCE_DRIVER=file locally.
$postgresVersion = "16.4-1"
$postgresDirectory = Join-Path $toolsDirectory "postgres"
$postgresArchive = Join-Path $downloadsDirectory "postgres.zip"
$pgDataDirectory = Join-Path $toolsDirectory "pgdata"

if (-not (Test-Path -LiteralPath (Join-Path $postgresDirectory "bin\postgres.exe"))) {
  Write-Host "Downloading portable PostgreSQL $postgresVersion..."
  curl.exe -fL --retry 3 --output $postgresArchive "https://get.enterprisedb.com/postgresql/postgresql-$postgresVersion-windows-x64-binaries.zip"

  $postgresExtractDirectory = Join-Path $downloadsDirectory "postgres-extracted"
  if (Test-Path -LiteralPath $postgresExtractDirectory) {
    Remove-Item -LiteralPath $postgresExtractDirectory -Recurse -Force
  }
  Expand-Archive -LiteralPath $postgresArchive -DestinationPath $postgresExtractDirectory -Force
  $pgsqlHome = Join-Path $postgresExtractDirectory "pgsql"
  if (-not (Test-Path -LiteralPath (Join-Path $pgsqlHome "bin\postgres.exe"))) {
    throw "The downloaded PostgreSQL archive did not contain bin\postgres.exe. The pinned version ($postgresVersion) may no longer be available at that URL — check https://www.enterprisedb.com/download-postgresql-binaries for a current build and update this script."
  }
  Move-Item -LiteralPath $pgsqlHome -Destination $postgresDirectory
}

# Reads POSTGRES_USER/POSTGRES_DB from .env so the local superuser and
# default database match what config/instances/*.env already expects in its
# DATABASE_URL template (see .env.example).
$rootEnvironmentFile = Join-Path $projectRoot ".env"
$postgresUser = "postgres"
$postgresDb = "postgres"
if (Test-Path -LiteralPath $rootEnvironmentFile) {
  foreach ($line in Get-Content -LiteralPath $rootEnvironmentFile) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith("#") -or -not $trimmed.Contains("=")) {
      continue
    }
    $parts = $trimmed.Split("=", 2)
    $key = $parts[0].Trim()
    $value = $parts[1].Trim()
    if ($key -eq "POSTGRES_USER" -and $value) { $postgresUser = $value }
    if ($key -eq "POSTGRES_DB" -and $value) { $postgresDb = $value }
  }
}

if (-not (Test-Path -LiteralPath (Join-Path $pgDataDirectory "PG_VERSION"))) {
  Write-Host "Initializing a local PostgreSQL data directory for user '$postgresUser'..."
  # --auth=trust: local dev only, bound to 127.0.0.1 by local-postgres.ps1's
  # -p flag (no external listen_addresses change) — no password needed, so
  # DATABASE_URL's password field is ignored rather than having to keep an
  # initdb-time password in sync with it.
  & (Join-Path $postgresDirectory "bin\initdb.exe") -D $pgDataDirectory -U $postgresUser --auth=trust -E UTF8 | Out-Null
  if ($LASTEXITCODE -ne 0) {
    throw "initdb failed."
  }

  if ($postgresDb -ne "postgres") {
    $setupLog = Join-Path $toolsDirectory "pgdata-setup.log"
    & (Join-Path $postgresDirectory "bin\pg_ctl.exe") -D $pgDataDirectory -l $setupLog -w start | Out-Null
    if ($LASTEXITCODE -ne 0) {
      throw "PostgreSQL failed to start for initial database creation. See $setupLog."
    }
    try {
      & (Join-Path $postgresDirectory "bin\createdb.exe") -U $postgresUser $postgresDb
      if ($LASTEXITCODE -ne 0) {
        throw "createdb failed for database '$postgresDb'."
      }
    } finally {
      & (Join-Path $postgresDirectory "bin\pg_ctl.exe") -D $pgDataDirectory -w stop | Out-Null
    }
  }
}

Write-Host "Native runtime setup complete. Run: npm.cmd run local:start"
