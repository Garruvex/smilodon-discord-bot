// Package config reads the media service's settings from the environment
// and refuses to start on anything it can't honour.
package config

import (
	"errors"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/Garruvex/smilodon-discord-bot/media/internal/sources"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/transcode"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/ytdlp"
)

// Config is the media service's configuration.
type Config struct {
	Addr          string
	Tokens        map[string]string
	Sources       sources.Config
	PlaylistLimit int
	CacheDir      string
	CacheMaxBytes int64
	CacheTTL      time.Duration
	MaxStreams    int
	YtDlpPath     string
	YtDlpArgs     []string
	FfmpegPath    string
	Spotify       SpotifyConfig
}

// SpotifyConfig holds the Spotify Web API app credentials.
type SpotifyConfig struct {
	ClientID     string
	ClientSecret string
	Market       string
}

// BotNames lists the configured bots, for the startup log.
func (c Config) BotNames() []string {
	names := make([]string, 0, len(c.Tokens))
	for name := range c.Tokens {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

func list(value string) []string {
	var out []string
	for _, part := range strings.Split(value, ",") {
		if part = strings.TrimSpace(part); part != "" {
			out = append(out, part)
		}
	}
	return out
}

func orDefault(value, fallback string) string {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	return strings.TrimSpace(value)
}

func positiveInt(getenv func(string) string, name string, fallback int) (int, error) {
	raw := getenv(name)
	if strings.TrimSpace(raw) == "" {
		return fallback, nil
	}
	value, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || value <= 0 {
		return 0, fmt.Errorf("%s must be a positive whole number", name)
	}
	return value, nil
}

// FromEnv reads the configuration.
func FromEnv(getenv func(string) string) (Config, error) {
	cfg := Config{
		Addr:       orDefault(getenv("MEDIA_ADDR"), ":8080"),
		Tokens:     map[string]string{},
		CacheDir:   orDefault(getenv("MUSIC_CACHE_DIR"), "/cache/audio"),
		YtDlpPath:  orDefault(getenv("YT_DLP_PATH"), "yt-dlp"),
		FfmpegPath: orDefault(getenv("FFMPEG_PATH"), "ffmpeg"),
		Sources: sources.Config{
			Enabled:     list(orDefault(getenv("MUSIC_SOURCES"), "youtube,soundcloud,bilibili,mixcloud,bandcamp,twitch,vimeo,niconico,discord")),
			SearchOrder: list(orDefault(getenv("MUSIC_SEARCH_ORDER"), "youtube")),
			MatchOrder:  list(orDefault(getenv("MUSIC_MATCH_ORDER"), "youtube-isrc,youtube,soundcloud")),
		},
		Spotify: SpotifyConfig{
			ClientID:     strings.TrimSpace(getenv("SPOTIFY_CLIENT_ID")),
			ClientSecret: strings.TrimSpace(getenv("SPOTIFY_CLIENT_SECRET")),
			Market:       orDefault(getenv("SPOTIFY_MARKET"), "US"),
		},
	}
	for _, pair := range list(getenv("MEDIA_TOKENS")) {
		name, token, ok := strings.Cut(pair, ":")
		name, token = strings.TrimSpace(name), strings.TrimSpace(token)
		if !ok || name == "" || len(token) < 32 {
			return Config{}, errors.New("MEDIA_TOKENS must be name:token pairs, each token at least 32 characters")
		}
		if _, dup := cfg.Tokens[name]; dup {
			return Config{}, fmt.Errorf("MEDIA_TOKENS names %q twice", name)
		}
		cfg.Tokens[name] = token
	}
	if len(cfg.Tokens) == 0 {
		return Config{}, errors.New("MEDIA_TOKENS is required")
	}
	var err error
	if cfg.PlaylistLimit, err = positiveInt(getenv, "MUSIC_PLAYLIST_LIMIT", 100); err != nil {
		return Config{}, err
	}
	if cfg.MaxStreams, err = positiveInt(getenv, "MEDIA_MAX_STREAMS", 20); err != nil {
		return Config{}, err
	}
	maxMB, err := positiveInt(getenv, "MUSIC_CACHE_MAX_MB", 512)
	if err != nil {
		return Config{}, err
	}
	cfg.CacheMaxBytes = int64(maxMB) << 20
	ttlMinutes, err := positiveInt(getenv, "MUSIC_CACHE_TTL_MINUTES", 120)
	if err != nil {
		return Config{}, err
	}
	cfg.CacheTTL = time.Duration(ttlMinutes) * time.Minute
	if cookies := strings.TrimSpace(getenv("YT_DLP_COOKIES_FILE")); cookies != "" {
		cfg.YtDlpArgs = append(cfg.YtDlpArgs, "--cookies", cookies)
	}
	if runtime := strings.TrimSpace(getenv("YT_DLP_JS_RUNTIMES")); runtime != "" {
		cfg.YtDlpArgs = append(cfg.YtDlpArgs, "--js-runtimes", runtime)
	}
	return cfg, nil
}

// CheckTools fails when yt-dlp, ffmpeg or the cookies file are missing, so
// a broken image stops at startup instead of on the first /play.
func CheckTools(cfg Config) error {
	if err := ytdlp.CheckInstalled(cfg.YtDlpPath); err != nil {
		return err
	}
	if err := transcode.CheckInstalled(cfg.FfmpegPath); err != nil {
		return err
	}
	for i, arg := range cfg.YtDlpArgs {
		if arg == "--cookies" {
			if _, err := os.Stat(cfg.YtDlpArgs[i+1]); err != nil {
				return fmt.Errorf("YT_DLP_COOKIES_FILE: %w", err)
			}
		}
	}
	return nil
}
