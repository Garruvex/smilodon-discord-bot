// Command media is the shared media service: it resolves queries, keeps a
// shared cache of songs' audio and streams Ogg Opus to the bots. See
// docs/music-backend-replacement-plan.md §3.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/Garruvex/smilodon-discord-bot/media/internal/api"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/cache"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/config"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/ranged"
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

	// What may be kept: whole songs up to an hour from a source whose
	// links don't expire (no livestreams, DJ mixes or signed uploads).
	cacheable := func(ref string, media ytdlp.Media) bool {
		source, _, err := registry.ParseRef(ref)
		return err == nil && source.Cacheable() && !media.IsLive && media.DurationMs > 0 && media.DurationMs <= maxCachedMs
	}
	trackCache, err := cache.New(cache.Config{Dir: cfg.CacheDir, MaxBytes: cfg.CacheMaxBytes, MaxFileBytes: maxFileBytes, Workers: 2},
		func(ctx context.Context, ref, dest string) error {
			ref, err := resolver.PlayableRef(ctx, ref)
			if err != nil {
				return err
			}
			media, source, err := resolver.MediaAndSource(ctx, ref, false)
			if err != nil {
				return err
			}
			if !cacheable(ref, media) {
				return cache.ErrNotCacheable
			}
			// The media URL is already resolved (and shared with the stream
			// that plays it): read it directly rather than running yt-dlp
			// again, which would also hold one of its few slots.
			if ranged.Applies(media.StreamURL) {
				return downloadRanged(ctx, media, dest)
			}
			_, target, _ := registry.ParseRef(ref)
			return ytdlpClient.Download(ctx, source.URLFor(target.ID, false), dest, maxFileBytes)
		}, log)
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	trackCache.Start(ctx)
	seekProxy, err := ranged.StartProxy(ctx, nil, log)
	if err != nil {
		return err
	}

	srv := &server.Server{
		Tokens: cfg.Tokens, Resolver: resolver, Cache: sharedCache{trackCache},
		Transcoder: transcode.New(cfg.FfmpegPath, cfg.MaxStreams), SeekProxy: seekProxy, Cacheable: cacheable,
		Log: log, ResolveLimit: 30 * time.Second, RatePerMinute: 60,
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

const (
	maxCachedMs  = 60 * 60 * 1000
	maxFileBytes = 200 << 20
)

// sharedCache adapts cache.Cache to the server's interface.
type sharedCache struct{ *cache.Cache }

func (c sharedCache) Stats() api.CacheStats {
	s := c.Cache.Stats()
	return api.CacheStats{Files: s.Files, Bytes: int(s.Bytes), Hits: int(s.Hits), Misses: int(s.Misses), Saved: int(s.Saved)}
}

func (c sharedCache) Saver(ref string) server.Saver {
	if w := c.NewWriter(ref); w != nil {
		return w
	}
	return nil
}

// downloadRanged saves media's audio to dest with full-speed range reads.
func downloadRanged(ctx context.Context, media ytdlp.Media, dest string) (err error) {
	file, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer func() {
		if closeErr := file.Close(); err == nil {
			err = closeErr
		}
	}()
	reader := ranged.New(ctx, nil, media.StreamURL, media.Headers)
	defer func() { _ = reader.Close() }()
	n, err := io.Copy(file, io.LimitReader(reader, maxFileBytes+1))
	switch {
	case err != nil:
		return err
	case n > maxFileBytes:
		return cache.ErrNotCacheable
	case !reader.Complete():
		return fmt.Errorf("download ended early after %d bytes", n)
	}
	return nil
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
