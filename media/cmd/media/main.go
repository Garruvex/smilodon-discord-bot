// Command media is the shared media service: it resolves queries, keeps a
// short-lived prefetch cache and streams Ogg Opus to the bots. See
// docs/music-backend-replacement-plan.md §3.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/Garruvex/smilodon-discord-bot/media/internal/cache"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/config"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/resolve"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/server"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/sources"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/spotify"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/transcode"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/ytdlp"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if err := run(log); err != nil {
		log.Error("media service stopped", "error", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	cfg, err := config.FromEnv(os.Getenv)
	if err != nil {
		return err
	}
	if err := config.CheckTools(cfg); err != nil {
		return err
	}
	metadata, err := metadataSources(cfg)
	if err != nil {
		return err
	}
	registry, err := sources.NewRegistry(cfg.Sources, sources.Sites(), metadata)
	if err != nil {
		return err
	}
	ytdlpClient := ytdlp.NewClient(cfg.YtDlpPath, cfg.YtDlpArgs, 2)
	resolver := &resolve.Service{Registry: registry, YtDlp: ytdlpClient, PlaylistLimit: cfg.PlaylistLimit, MediaTTL: time.Hour}

	trackCache, err := cache.New(cache.Config{Dir: cfg.CacheDir, MaxBytes: cfg.CacheMaxBytes, TTL: cfg.CacheTTL, Workers: 2},
		func(ctx context.Context, ref, dest string) error {
			ref, err := resolver.PlayableRef(ctx, ref)
			if err != nil {
				return err
			}
			media, source, err := resolver.MediaAndSource(ctx, ref, false)
			if err != nil {
				return err
			}
			if !source.Cacheable() || media.IsLive || media.DurationMs == 0 || media.DurationMs > 60*60*1000 {
				return cache.ErrNotCacheable
			}
			_, target, _ := registry.ParseRef(ref)
			return ytdlpClient.Download(ctx, source.URLFor(target.ID, false), dest, 200<<20)
		}, log)
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	trackCache.Start(ctx)

	srv := &server.Server{
		Tokens: cfg.Tokens, Resolver: resolver, Cache: trackCache,
		Transcoder: transcode.New(cfg.FfmpegPath, cfg.MaxStreams), Log: log,
		ResolveLimit: 30 * time.Second, RatePerMinute: 60,
	}
	httpServer := &http.Server{
		Addr:              cfg.Addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		// Streams run for the whole song, so no write timeout; every
		// request context derives from ctx and ends on shutdown.
		BaseContext: func(net.Listener) context.Context { return ctx },
	}
	errs := make(chan error, 1)
	go func() { errs <- httpServer.ListenAndServe() }()
	log.Info("media service listening", "addr", cfg.Addr, "bots", strings.Join(cfg.BotNames(), ","))

	select {
	case err := <-errs:
		stop()
		_ = trackCache.Close()
		return err
	case <-ctx.Done():
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	err = httpServer.Shutdown(shutdownCtx)
	if closeErr := trackCache.Close(); closeErr != nil {
		err = errors.Join(err, closeErr)
	}
	log.Info("media service stopped cleanly")
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

// metadataSources builds the metadata-only services MUSIC_SOURCES enables.
// A source that is enabled but not configured stops startup.
func metadataSources(cfg config.Config) ([]sources.MetadataSource, error) {
	var out []sources.MetadataSource
	if slices.Contains(cfg.Sources.Enabled, "spotify") {
		client, err := spotify.New(cfg.Spotify.ClientID, cfg.Spotify.ClientSecret, cfg.Spotify.Market)
		if err != nil {
			return nil, err
		}
		out = append(out, client)
	}
	return out, nil
}
