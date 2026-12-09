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
}

// Cache is what the handlers need from cache.Cache.
type Cache interface {
	Lookup(ref string) (string, bool)
	Want(bot string, refs []string)
}

// Transcoder is what the handlers need from transcode.Transcoder.
type Transcoder interface {
	Run(ctx context.Context, in transcode.Input, opts transcode.Options, w io.Writer) error
	Active() int
}

// Server holds the handlers' dependencies.
type Server struct {
	Tokens       map[string]string // bot name -> token
	Resolver     Resolver
	Cache        Cache
	Transcoder   Transcoder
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
		writeJSON(w, http.StatusOK, api.Health{Status: api.Ok, Streams: s.Transcoder.Active()})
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
	// Refs are validated against the registry when they are downloaded.
	s.Cache.Want(botOf(r), request.Refs)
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
	media, err := s.Resolver.Media(ctx, ref, false)
	if err != nil {
		s.writeError(w, r, err, "stream")
		return
	}
	input := streamInput(ctx, media)
	if file, ok := s.Cache.Lookup(ref); ok {
		input = transcode.Input{File: file}
	}
	err = s.Transcoder.Run(ctx, input, opts, out)
	err = withReaderErr(err, input)
	// A media URL can expire or be refused between resolve and play; when
	// nothing was sent yet, resolve again once and retry.
	if err != nil && out.written == 0 && ctx.Err() == nil && input.File == "" && !errors.Is(err, transcode.ErrBusy) {
		s.Log.Info("stream failed before any audio; re-resolving", "bot", botOf(r), "ref", ref, "error", err)
		if media, err = s.Resolver.Media(ctx, ref, true); err != nil {
			s.writeError(w, r, err, "stream")
			return
		}
		input = streamInput(ctx, media)
		err = withReaderErr(s.Transcoder.Run(ctx, input, opts, out), input)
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

// streamInput is what ffmpeg reads for resolved media: YouTube's media
// hosts through range requests (an open-ended read is throttled to about
// playback speed, which delayed the start by seconds), anything else by URL.
func streamInput(ctx context.Context, media ytdlp.Media) transcode.Input {
	if !media.IsLive && ranged.Applies(media.StreamURL) {
		return transcode.Input{Reader: ranged.New(ctx, nil, media.StreamURL, media.Headers)}
	}
	return transcode.Input{URL: media.StreamURL, Headers: media.Headers, IsLive: media.IsLive}
}

// withReaderErr adds why a ranged input stopped to ffmpeg's error.
func withReaderErr(err error, input transcode.Input) error {
	if reader, ok := input.Reader.(*ranged.Reader); ok && err != nil && reader.Err() != nil {
		return fmt.Errorf("%w (input: %v)", err, reader.Err())
	}
	return err
}
