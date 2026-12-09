// Package resolve turns queries into TrackRefs and refs into playable
// media, using the source registry, yt-dlp and the matcher.
package resolve

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/errgroup"
	"golang.org/x/sync/singleflight"

	"github.com/Garruvex/smilodon-discord-bot/media/internal/api"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/match"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/sources"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/textclean"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/ytdlp"
)

// Refusal is an error the bot shows the user.
type Refusal struct {
	Code    api.RefusalCode
	Message string
}

func (r *Refusal) Error() string { return string(r.Code) + ": " + r.Message }

func refuse(code api.RefusalCode, message string) error { return &Refusal{code, message} }

// YtDlp is the part of ytdlp.Client this package uses.
type YtDlp interface {
	Resolve(ctx context.Context, target string, playlistLimit int, flat bool) (ytdlp.Result, error)
	Search(ctx context.Context, prefix, text string, limit int) ([]ytdlp.Media, error)
}

// Service is safe for concurrent use.
type Service struct {
	Registry      *sources.Registry
	YtDlp         YtDlp
	PlaylistLimit int
	// How long a resolved media URL is reused. YouTube's last about 6 h.
	MediaTTL time.Duration

	group singleflight.Group
	mu    sync.Mutex
	media map[string]cachedMedia
	now   func() time.Time
}

type cachedMedia struct {
	media    ytdlp.Media
	resolved time.Time
}

func (s *Service) clock() time.Time {
	if s.now != nil {
		return s.now()
	}
	return time.Now()
}

func toRefusal(err error) error {
	var refusal *Refusal
	switch {
	case errors.As(err, &refusal):
		return err
	case errors.Is(err, ytdlp.ErrBotCheck):
		return refuse(api.BotCheck, "The site is asking the music service to prove it isn't a bot. Try again later.")
	case errors.Is(err, ytdlp.ErrNotFound), errors.Is(err, sources.ErrNotFound):
		return refuse(api.NotFound, "Nothing playable was found.")
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return err
	}
	return fmt.Errorf("resolve: %w", err)
}

// Media returns ref's playable media, re-resolving when the cached media
// URL is old. Concurrent calls for one ref share a single yt-dlp run.
func (s *Service) Media(ctx context.Context, ref string, fresh bool) (ytdlp.Media, error) {
	media, _, err := s.MediaAndSource(ctx, ref, fresh)
	return media, err
}

// MediaAndSource is Media that also returns the owning source.
func (s *Service) MediaAndSource(ctx context.Context, ref string, fresh bool) (ytdlp.Media, sources.PlayableSource, error) {
	source, target, err := s.Registry.ParseRef(ref)
	if err != nil || target.Playlist {
		return ytdlp.Media{}, nil, refuse(api.InvalidRef, "That track reference isn't valid.")
	}
	s.mu.Lock()
	if s.media == nil {
		s.media = map[string]cachedMedia{}
	}
	cached, ok := s.media[ref]
	s.mu.Unlock()
	if ok && !fresh && s.clock().Sub(cached.resolved) < s.MediaTTL {
		return cached.media, source, nil
	}
	value, err, _ := s.group.Do(ref, func() (any, error) {
		// Shared by every caller waiting on this ref, so one caller giving
		// up (a skip) mustn't cancel it for the others.
		shared, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer cancel()
		result, err := s.YtDlp.Resolve(shared, source.URLFor(target.ID, false), 0, false)
		if err != nil {
			return nil, toRefusal(err)
		}
		media := result.Items[0]
		if media.StreamURL == "" {
			return nil, refuse(api.Unavailable, "That item has no audio.")
		}
		s.mu.Lock()
		s.media[ref] = cachedMedia{media, s.clock()}
		s.pruneLocked()
		s.mu.Unlock()
		return media, nil
	})
	if err != nil {
		return ytdlp.Media{}, nil, err
	}
	return value.(ytdlp.Media), source, nil
}

func (s *Service) pruneLocked() {
	now := s.clock()
	for ref, cached := range s.media {
		if now.Sub(cached.resolved) >= s.MediaTTL {
			delete(s.media, ref)
		}
	}
}

func (s *Service) trackRef(media ytdlp.Media) (api.TrackRef, bool) {
	target, ok := s.Registry.RefForPage(media.PageURL)
	if !ok {
		return api.TrackRef{}, false
	}
	source, _ := s.Registry.Playable(target.Source)
	var artwork *string
	if media.ArtworkURL != "" {
		a := media.ArtworkURL
		artwork = &a
	}
	return api.TrackRef{
		Ref:        target.Ref(),
		Title:      media.Title,
		Author:     media.Author,
		DurationMs: int(media.DurationMs),
		IsLive:     media.IsLive,
		ArtworkUrl: artwork,
		PageUrl:    source.URLFor(target.ID, false),
		Source:     target.Source,
	}, true
}

// Resolve handles /v1/resolve.
func (s *Service) Resolve(ctx context.Context, query string) (api.ResolveResponse, error) {
	route := s.Registry.Route(query)
	switch route.Kind {
	case sources.KindRefused:
		return api.ResolveResponse{}, refuse(api.RefusedSite, route.Reason)
	case sources.KindSearch:
		return s.resolveSearch(ctx, route.Text)
	case sources.KindMetadata:
		return s.resolveMetadata(ctx, route)
	}
	source, _ := s.Registry.Playable(route.Target.Source)
	limit := 0
	if route.Target.Playlist {
		limit = s.PlaylistLimit
	}
	result, err := s.YtDlp.Resolve(ctx, source.URLFor(route.Target.ID, route.Target.Playlist), limit,
		route.Target.Playlist && source.FlatPlaylists())
	if err != nil {
		return api.ResolveResponse{}, toRefusal(err)
	}
	response := api.ResolveResponse{Tracks: []api.TrackRef{}}
	for _, item := range result.Items {
		if track, ok := s.trackRef(item); ok {
			response.Tracks = append(response.Tracks, track)
			if !route.Target.Playlist && item.StreamURL != "" {
				s.mu.Lock()
				if s.media == nil {
					s.media = map[string]cachedMedia{}
				}
				s.media[track.Ref] = cachedMedia{item, s.clock()}
				s.mu.Unlock()
			}
		}
	}
	if len(response.Tracks) == 0 {
		return api.ResolveResponse{}, refuse(api.NotFound, "Nothing playable was found.")
	}
	if route.Target.Playlist && result.PlaylistName != "" {
		name := result.PlaylistName
		response.PlaylistName = &name
	} else {
		response.Tracks = response.Tracks[:1]
	}
	return response, nil
}

func (s *Service) resolveSearch(ctx context.Context, text string) (api.ResolveResponse, error) {
	var lastErr error
	for _, name := range s.Registry.SearchOrder() {
		if meta, ok := s.Registry.Metadata(name); ok {
			songs, err := meta.Search(ctx, text, 1)
			if err != nil {
				lastErr = err
				continue
			}
			if len(songs) == 0 {
				continue
			}
			tracks, err := s.matchSongs(ctx, songs[:1])
			if err != nil {
				lastErr = err
				continue
			}
			if len(tracks) > 0 {
				return api.ResolveResponse{Tracks: tracks}, nil
			}
			continue
		}
		candidates, err := s.searchSource(ctx, name, text, 1)
		if err != nil {
			lastErr = err
			continue
		}
		if len(candidates) > 0 {
			return api.ResolveResponse{Tracks: candidates[:1]}, nil
		}
	}
	if lastErr != nil && ctx.Err() == nil {
		if err := toRefusal(lastErr); errors.As(err, new(*Refusal)) {
			return api.ResolveResponse{}, err
		}
	}
	return api.ResolveResponse{}, refuse(api.NotFound, "Nothing playable was found.")
}

func (s *Service) searchSource(ctx context.Context, name, text string, limit int) ([]api.TrackRef, error) {
	source, ok := s.Registry.Playable(name)
	searcher, canSearch := source.(sources.Searcher)
	if !ok || !canSearch {
		return nil, fmt.Errorf("resolve: %s can't search", name)
	}
	items, err := s.YtDlp.Search(ctx, searcher.SearchPrefix(), text, limit)
	if err != nil {
		return nil, err
	}
	var tracks []api.TrackRef
	for _, item := range items {
		if track, ok := s.trackRef(item); ok {
			tracks = append(tracks, track)
		}
	}
	return tracks, nil
}

// Search handles /v1/search: candidates from the first playable source in
// the search order.
func (s *Service) Search(ctx context.Context, text string, limit int) ([]api.TrackRef, error) {
	for _, name := range s.Registry.SearchOrder() {
		if _, ok := s.Registry.Playable(name); !ok {
			continue
		}
		tracks, err := s.searchSource(ctx, name, text, limit)
		if err != nil {
			return nil, toRefusal(err)
		}
		return tracks, nil
	}
	return nil, refuse(api.NotFound, "No search source is enabled.")
}

func (s *Service) resolveMetadata(ctx context.Context, route sources.Route) (api.ResolveResponse, error) {
	songs, collection, err := route.Metadata.Lookup(ctx, route.URL, s.PlaylistLimit)
	if err != nil {
		return api.ResolveResponse{}, toRefusal(err)
	}
	if len(songs) > s.PlaylistLimit {
		songs = songs[:s.PlaylistLimit]
	}
	tracks, err := s.matchSongs(ctx, songs)
	if err != nil {
		return api.ResolveResponse{}, toRefusal(err)
	}
	if len(tracks) == 0 {
		return api.ResolveResponse{}, refuse(api.NotFound, "No playable copy of that was found.")
	}
	response := api.ResolveResponse{Tracks: tracks}
	if collection != "" {
		response.PlaylistName = &collection
	}
	return response, nil
}

// matchSongs finds a playable copy of each song, a few at a time, keeping
// the songs' order and dropping the ones with no trusted match. The title,
// artist and artwork shown come from the metadata service.
func (s *Service) matchSongs(ctx context.Context, songs []sources.SongInfo) ([]api.TrackRef, error) {
	matcher := match.Matcher{Order: s.Registry.MatchOrder(), Search: func(ctx context.Context, source, text string, limit int) ([]match.Candidate, error) {
		tracks, err := s.searchSource(ctx, source, text, limit)
		if err != nil {
			return nil, err
		}
		candidates := make([]match.Candidate, len(tracks))
		for i, t := range tracks {
			candidates[i] = match.Candidate{Ref: t.Ref, Title: t.Title, Author: t.Author, DurationMs: int64(t.DurationMs)}
		}
		return candidates, nil
	}}
	results := make([]*api.TrackRef, len(songs))
	group, groupCtx := errgroup.WithContext(ctx)
	group.SetLimit(3)
	for i, song := range songs {
		group.Go(func() error {
			best, ok, _ := matcher.Find(groupCtx, song)
			if !ok {
				return groupCtx.Err()
			}
			source, parsed, err := s.Registry.ParseRef(best.Ref)
			if err != nil {
				return nil
			}
			var artwork *string
			if song.ArtworkURL != "" {
				a := song.ArtworkURL
				artwork = &a
			}
			author := textclean.CleanArtistName(best.Author)
			if len(song.Artists) > 0 {
				author = joinArtists(song.Artists)
			}
			duration := song.DurationMs
			if duration == 0 {
				duration = best.DurationMs
			}
			results[i] = &api.TrackRef{
				Ref: best.Ref, Title: song.Title, Author: author, DurationMs: int(duration),
				ArtworkUrl: artwork, PageUrl: source.URLFor(parsed.ID, false), Source: parsed.Source,
			}
			return nil
		})
	}
	if err := group.Wait(); err != nil {
		return nil, err
	}
	tracks := []api.TrackRef{}
	for _, t := range results {
		if t != nil {
			tracks = append(tracks, *t)
		}
	}
	return tracks, nil
}

func joinArtists(artists []string) string { return strings.Join(artists, ", ") }
