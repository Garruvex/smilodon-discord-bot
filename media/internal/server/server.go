// Package server is the media service's HTTP API (media/api/openapi.yaml).
package server

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/Garruvex/smilodon-discord-bot/media/internal/api"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/ranged"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/resolve"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/transcode"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/ytdlp"
)

// Resolver is what the handlers need from resolve.Service.
type Resolver interface {
	Resolve(ctx context.Context, query string) (api.ResolveResponse, error)
	Search(ctx context.Context, text string, limit int) ([]api.TrackRef, error)
	Media(ctx context.Context, ref string, fresh bool) (ytdlp.Media, error)
	// PlayableRef is the copy behind ref: ref itself, or for a playlist
	// song ("spotify:<id>") the one it is matched to.
	PlayableRef(ctx context.Context, ref string) (string, error)
}

// Cache is what the handlers need from the shared audio cache.
type Cache interface {
	Lookup(ref string) (string, bool)
	Want(refs []string)
	// Saver starts saving ref's audio as it streams, or returns nil when
	// there is nothing to save (already cached).
	Saver(ref string) Saver
	Stats() api.CacheStats
}

// Saver keeps a song read while streaming: Commit once the whole song was
// read, Abort otherwise.
type Saver interface {
	io.Writer
	Commit()
	Abort()
}

// SeekProxy lets ffmpeg seek in a throttled media URL (ranged.Proxy).
type SeekProxy interface {
	Register(rawURL string, headers map[string]string) (local string, release func())
}

// Transcoder is what the handlers need from transcode.Transcoder.
type Transcoder interface {
	Run(ctx context.Context, in transcode.Input, opts transcode.Options, w io.Writer) error
	Active() int
}

// Server holds the handlers' dependencies.
type Server struct {
	Tokens     map[string]string // bot name -> token
	Resolver   Resolver
	Cache      Cache
	Transcoder Transcoder
	// Optional: without it a stream that starts part-way reads from the
	// song's start.
	SeekProxy SeekProxy
	// Cacheable says whether a song may be kept in the cache (not a
	// livestream, a long mix or a signed link). Nil keeps nothing.
	Cacheable    func(ref string, media ytdlp.Media) bool
	Log          *slog.Logger
	ResolveLimit time.Duration // resolve/search timeout
	// Requests per bot per minute for resolve and search.
	RatePerMinute int

	rateMu sync.Mutex
	rate   map[string]*window
}

type window struct {
	start time.Time
	count int
}

type botKey struct{}

// Handler returns the routes.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		stats := s.Cache.Stats()
		writeJSON(w, http.StatusOK, api.Health{Status: api.Ok, Streams: s.Transcoder.Active(), Cache: &stats})
	})
	mux.Handle("POST /v1/resolve", s.auth(s.limited(http.HandlerFunc(s.handleResolve))))
	mux.Handle("POST /v1/search", s.auth(s.limited(http.HandlerFunc(s.handleSearch))))
	mux.Handle("POST /v1/prefetch", s.auth(http.HandlerFunc(s.handlePrefetch)))
	mux.Handle("GET /v1/stream", s.auth(http.HandlerFunc(s.handleStream)))
	return mux
}

func (s *Server) auth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		given, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		bot := ""
		if ok {
			// Compare against every token so timing doesn't reveal which
			// one nearly matched.
			for name, token := range s.Tokens {
				if subtle.ConstantTimeCompare([]byte(given), []byte(token)) == 1 {
					bot = name
				}
			}
		}
		if bot == "" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), botKey{}, bot)))
	})
}

func botOf(r *http.Request) string { return r.Context().Value(botKey{}).(string) }

func (s *Server) limited(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bot := botOf(r)
		s.rateMu.Lock()
		if s.rate == nil {
			s.rate = map[string]*window{}
		}
		win := s.rate[bot]
		now := time.Now()
		if win == nil || now.Sub(win.start) >= time.Minute {
			win = &window{start: now}
			s.rate[bot] = win
		}
		win.count++
		over := s.RatePerMinute > 0 && win.count > s.RatePerMinute
		s.rateMu.Unlock()
		if over {
			w.Header().Set("Retry-After", "10")
			http.Error(w, "rate limited", http.StatusTooManyRequests)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func decode(w http.ResponseWriter, r *http.Request, into any) bool {
	body := http.MaxBytesReader(w, r.Body, 16<<10)
	decoder := json.NewDecoder(body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(into); err != nil {
		http.Error(w, "invalid request body", http.StatusBadRequest)
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func (s *Server) writeError(w http.ResponseWriter, r *http.Request, err error, what string) {
	var refusal *resolve.Refusal
	if errors.As(err, &refusal) {
		if refusal.Code == api.BotCheck {
			s.Log.Warn("bot check", "bot", botOf(r), "op", what)
		}
		writeJSON(w, http.StatusUnprocessableEntity, api.Refusal{Error: refusal.Code, Message: refusal.Message})
		return
	}
	if errors.Is(err, context.DeadlineExceeded) {
		http.Error(w, "timed out", http.StatusGatewayTimeout)
		return
	}
	if r.Context().Err() != nil {
		return
	}
	s.Log.Error(what+" failed", "bot", botOf(r), "error", err)
	http.Error(w, "internal error", http.StatusInternalServerError)
}

func validText(value string, maximum int) bool {
	length := utf8.RuneCountInString(value)
	return length >= 1 && length <= maximum && utf8.ValidString(value)
}

func (s *Server) handleResolve(w http.ResponseWriter, r *http.Request) {
	var request api.ResolveRequest
	if !decode(w, r, &request) {
		return
	}
	if !validText(request.Query, 2048) {
		http.Error(w, "query must be 1-2048 characters", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), s.ResolveLimit)
	defer cancel()
	response, err := s.Resolver.Resolve(ctx, request.Query)
	if err != nil {
		s.writeError(w, r, err, "resolve")
		return
	}
	// The bot plays the first track next, after joining voice: start its
	// media lookup now so the two overlap. The stream request joins this
	// lookup (resolve.Service shares and caches it) instead of starting
	// another.
	if len(response.Tracks) > 0 && !response.Tracks[0].IsLive {
		ref := response.Tracks[0].Ref
		go func() {
			warm, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), s.ResolveLimit)
			defer cancel()
			_, _ = s.Resolver.Media(warm, ref, false)
		}()
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	var request api.SearchRequest
	if !decode(w, r, &request) {
		return
	}
	if !validText(request.Text, 512) || request.Limit < 1 || request.Limit > 10 {
		http.Error(w, "text must be 1-512 characters and limit 1-10", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), s.ResolveLimit)
	defer cancel()
	candidates, err := s.Resolver.Search(ctx, request.Text, request.Limit)
	if err != nil {
		s.writeError(w, r, err, "search")
		return
	}
	if candidates == nil {
		candidates = []api.TrackRef{}
	}
	writeJSON(w, http.StatusOK, api.SearchResponse{Candidates: candidates})
}

func (s *Server) handlePrefetch(w http.ResponseWriter, r *http.Request) {
	var request api.PrefetchRequest
	if !decode(w, r, &request) {
		return
	}
	if len(request.Refs) > 2 {
		http.Error(w, "at most 2 refs", http.StatusBadRequest)
		return
	}
	for _, ref := range request.Refs {
		if !validText(ref, 2048) {
			http.Error(w, "invalid ref", http.StatusBadRequest)
			return
		}
	}
	// The cache is shared and add-only: one bot's or server's request never
	// drops another's songs. It is keyed by the playable copy, so a playlist
	// song is matched first (a match is kept for hours and shared with the
	// stream that plays it); refs are validated there too.
	refs := request.Refs
	go func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 2*s.ResolveLimit)
		defer cancel()
		var playable []string
		for _, ref := range refs {
			if p, err := s.Resolver.PlayableRef(ctx, ref); err == nil {
				playable = append(playable, p)
			}
		}
		s.Cache.Want(playable)
	}()
	w.WriteHeader(http.StatusAccepted)
}

// countingWriter flushes every write so audio reaches the bot as it is
// produced, and remembers whether anything was sent.
type countingWriter struct {
	w       http.ResponseWriter
	rc      *http.ResponseController
	written int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	if c.written == 0 {
		c.w.Header().Set("Content-Type", "audio/ogg")
		c.w.WriteHeader(http.StatusOK)
	}
	n, err := c.w.Write(p)
	c.written += int64(n)
	if err == nil {
		_ = c.rc.Flush()
	}
	return n, err
}

func (s *Server) handleStream(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	ref := query.Get("ref")
	if !validText(ref, 2048) {
		http.Error(w, "ref is required", http.StatusBadRequest)
		return
	}
	opts := transcode.Options{Volume: 100, Filter: query.Get("filter")}
	if raw := query.Get("startMs"); raw != "" {
		value, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || value < 0 {
			http.Error(w, "invalid startMs", http.StatusBadRequest)
			return
		}
		opts.StartMs = value
	}
	if raw := query.Get("volume"); raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 0 || value > 1000 {
			http.Error(w, "invalid volume", http.StatusBadRequest)
			return
		}
		opts.Volume = value
	}
	if _, ok := transcode.Presets[opts.Filter]; opts.Filter != "" && !ok {
		http.Error(w, "invalid filter", http.StatusBadRequest)
		return
	}

	out := &countingWriter{w: w, rc: http.NewResponseController(w)}
	ctx := r.Context()
	// Resolve first, even for a cached file, so an invalid or disabled ref
	// is refused rather than served from the cache.
	// Everything below (the cache, saving, the media URL) works on the
	// playable copy, so a song played from a Spotify playlist and from a
	// YouTube link is one file.
	ref, err := s.Resolver.PlayableRef(ctx, ref)
	if err != nil {
		s.writeError(w, r, err, "stream")
		return
	}
	media, err := s.Resolver.Media(ctx, ref, false)
	if err != nil {
		s.writeError(w, r, err, "stream")
		return
	}
	fromFile, err := s.play(ctx, ref, media, opts, out, true)
	// Nothing sent yet: a media URL can expire or be refused between
	// resolve and play, so resolve again (a cached file that failed just
	// falls back to the network) and retry once.
	if err != nil && out.written == 0 && ctx.Err() == nil && !errors.Is(err, transcode.ErrBusy) {
		s.Log.Info("stream failed before any audio; retrying", "bot", botOf(r), "ref", ref, "error", err)
		if media, err = s.Resolver.Media(ctx, ref, !fromFile); err != nil {
			s.writeError(w, r, err, "stream")
			return
		}
		_, err = s.play(ctx, ref, media, opts, out, false)
	}
	switch {
	case err == nil, ctx.Err() != nil:
	case errors.Is(err, transcode.ErrBusy):
		w.Header().Set("Retry-After", "2")
		http.Error(w, "too many streams", http.StatusServiceUnavailable)
	case out.written == 0:
		s.Log.Warn("stream failed", "bot", botOf(r), "ref", ref, "error", err)
		writeJSON(w, http.StatusUnprocessableEntity, api.Refusal{Error: api.Unavailable, Message: "That track couldn't be played."})
	default:
		// Mid-stream failure: the bot sees the stream end early and
		// reopens it at its position.
		s.Log.Warn("stream ended with an error", "bot", botOf(r), "ref", ref, "error", err)
	}
}

// play runs one ffmpeg for ref, reading the first of:
//   - the cached file (when useCache and there is one);
//   - for YouTube's throttled hosts starting part-way, the seek proxy;
//   - for those hosts from the start, a full-speed ranged read, saved to
//     the cache as it goes so the next play starts from disk;
//   - otherwise the media URL itself.
func (s *Server) play(ctx context.Context, ref string, media ytdlp.Media, opts transcode.Options, out io.Writer, useCache bool) (fromFile bool, err error) {
	if useCache {
		if file, ok := s.Cache.Lookup(ref); ok {
			return true, s.Transcoder.Run(ctx, transcode.Input{File: file}, opts, out)
		}
	}
	if media.IsLive || !ranged.Applies(media.StreamURL) {
		return false, s.Transcoder.Run(ctx, transcode.Input{URL: media.StreamURL, Headers: media.Headers, IsLive: media.IsLive}, opts, out)
	}
	if opts.StartMs > 0 && s.SeekProxy != nil {
		local, release := s.SeekProxy.Register(media.StreamURL, media.Headers)
		defer release()
		return false, s.Transcoder.Run(ctx, transcode.Input{URL: local, Local: true}, opts, out)
	}
	reader := ranged.New(ctx, nil, media.StreamURL, media.Headers)
	input := transcode.Input{Reader: reader}
	var saver Saver
	if opts.StartMs == 0 && s.Cacheable != nil && s.Cacheable(ref, media) {
		saver = s.Cache.Saver(ref)
	}
	if saver != nil {
		input.Reader = readCloser{io.TeeReader(reader, saver), reader}
	}
	err = s.Transcoder.Run(ctx, input, opts, out)
	if saver != nil {
		if err == nil && reader.Complete() {
			saver.Commit()
		} else {
			saver.Abort()
		}
	}
	if err != nil && reader.Err() != nil {
		err = fmt.Errorf("%w (input: %v)", err, reader.Err())
	}
	return false, err
}

// readCloser is a tee over a ranged reader that still closes the reader.
type readCloser struct {
	io.Reader
	io.Closer
}
