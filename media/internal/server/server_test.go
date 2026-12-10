package server

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Garruvex/smilodon-discord-bot/media/internal/api"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/resolve"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/transcode"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/ytdlp"
)

const token = "yohta-token-0123456789abcdef0123456789"

type fakeResolver struct {
	mu         sync.Mutex
	mediaCalls []bool
	err        error
	streamURL  string // overrides the URL Media returns
}

func (f *fakeResolver) Resolve(_ context.Context, query string) (api.ResolveResponse, error) {
	if f.err != nil {
		return api.ResolveResponse{}, f.err
	}
	return api.ResolveResponse{Tracks: []api.TrackRef{{Ref: "youtube:aaaaaaaaaaa", Title: query}}}, nil
}

func (f *fakeResolver) Search(context.Context, string, int) ([]api.TrackRef, error) { return nil, nil }

func (f *fakeResolver) Media(_ context.Context, ref string, fresh bool) (ytdlp.Media, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.mediaCalls = append(f.mediaCalls, fresh)
	if ref == "bad" {
		return ytdlp.Media{}, &resolve.Refusal{Code: api.InvalidRef, Message: "bad"}
	}
	url := "https://old"
	if fresh {
		url = "https://fresh"
	}
	if f.streamURL != "" {
		url = f.streamURL
	}
	return ytdlp.Media{StreamURL: url, DurationMs: 200_000}, nil
}

type fakeCache struct {
	files  map[string]string
	wanted []string
	saver  *fakeSaver
}

func (f *fakeCache) Lookup(ref string) (string, bool) { p, ok := f.files[ref]; return p, ok }
func (f *fakeCache) Want(refs []string)               { f.wanted = append(f.wanted, refs...) }
func (f *fakeCache) Saver(string) Saver {
	if f.saver == nil {
		return nil
	}
	return f.saver
}

type fakeSaver struct {
	committed, aborted bool
}

func (f *fakeSaver) Write(p []byte) (int, error) { return len(p), nil }
func (f *fakeSaver) Commit()                     { f.committed = true }
func (f *fakeSaver) Abort()                      { f.aborted = true }

type fakeProxy struct{ registered, released int }

func (f *fakeProxy) Register(string, map[string]string) (string, func()) {
	f.registered++
	return "http://127.0.0.1:1/t/x", func() { f.released++ }
}

type fakeTranscoder struct {
	inputs []transcode.Input
	opts   []transcode.Options
}

func (f *fakeTranscoder) Active() int { return 2 }

func (f *fakeTranscoder) Run(_ context.Context, in transcode.Input, opts transcode.Options, w io.Writer) error {
	f.inputs = append(f.inputs, in)
	f.opts = append(f.opts, opts)
	if in.URL == "https://old" || in.File == "/cache/broken" || in.Reader != nil {
		return errors.New("403")
	}
	_, err := w.Write([]byte("OggS"))
	return err
}

func setup() (*Server, *fakeResolver, *fakeCache, *fakeTranscoder) {
	r, c, t := &fakeResolver{}, &fakeCache{files: map[string]string{}}, &fakeTranscoder{}
	return &Server{
		Tokens: map[string]string{"yohta": token}, Resolver: r, Cache: c, Transcoder: t,
		Log: slog.New(slog.NewTextHandler(io.Discard, nil)), ResolveLimit: time.Second, RatePerMinute: 3,
	}, r, c, t
}

func do(s *Server, method, target, body, auth string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	if auth != "" {
		req.Header.Set("Authorization", "Bearer "+auth)
	}
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	return rec
}

func TestAuth(t *testing.T) {
	s, _, _, _ := setup()
	if rec := do(s, "POST", "/v1/resolve", `{"query":"x"}`, ""); rec.Code != 401 {
		t.Errorf("no token: %d", rec.Code)
	}
	if rec := do(s, "POST", "/v1/resolve", `{"query":"x"}`, "wrong"); rec.Code != 401 {
		t.Errorf("wrong token: %d", rec.Code)
	}
	if rec := do(s, "GET", "/healthz", "", ""); rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"status":"ok","streams":2}` {
		t.Errorf("healthz: %d %s", rec.Code, rec.Body)
	}
}

func TestResolveValidationRefusalsAndRateLimit(t *testing.T) {
	s, r, _, _ := setup()
	if rec := do(s, "POST", "/v1/resolve", `{"query":""}`, token); rec.Code != 400 {
		t.Errorf("empty query: %d", rec.Code)
	}
	if rec := do(s, "POST", "/v1/resolve", `{"query":"x","extra":1}`, token); rec.Code != 400 {
		t.Errorf("unknown field: %d", rec.Code)
	}
	r.err = &resolve.Refusal{Code: api.RefusedSite, Message: "no"}
	rec := do(s, "POST", "/v1/resolve", `{"query":"https://evil"}`, token)
	if rec.Code != 422 || !strings.Contains(rec.Body.String(), `"refused_site"`) {
		t.Errorf("refusal: %d %s", rec.Code, rec.Body)
	}
	if rec := do(s, "POST", "/v1/resolve", `{"query":"x"}`, token); rec.Code != 429 {
		t.Errorf("rate limit: %d", rec.Code)
	}
}

func TestPrefetch(t *testing.T) {
	s, _, c, _ := setup()
	if rec := do(s, "POST", "/v1/prefetch", `{"refs":["a","b"]}`, token); rec.Code != 202 || len(c.wanted) != 2 {
		t.Errorf("prefetch: %d %v", rec.Code, c.wanted)
	}
	if rec := do(s, "POST", "/v1/prefetch", `{"refs":["a","b","c"]}`, token); rec.Code != 400 {
		t.Errorf("too many: %d", rec.Code)
	}
}

func TestStreamRetriesAnExpiredURLOnce(t *testing.T) {
	s, r, _, tr := setup()
	rec := do(s, "GET", "/v1/stream?ref=youtube:aaaaaaaaaaa&startMs=1500&volume=80&filter=nightcore", "", token)
	if rec.Code != 200 || rec.Body.String() != "OggS" || rec.Header().Get("Content-Type") != "audio/ogg" {
		t.Fatalf("stream: %d %q", rec.Code, rec.Body)
	}
	if len(tr.inputs) != 2 || tr.inputs[1].URL != "https://fresh" || len(r.mediaCalls) != 2 || !r.mediaCalls[1] {
		t.Errorf("inputs %+v calls %v", tr.inputs, r.mediaCalls)
	}
	if tr.opts[0] != (transcode.Options{StartMs: 1500, Volume: 80, Filter: "nightcore"}) {
		t.Errorf("opts %+v", tr.opts[0])
	}
}

func TestStreamPrefersTheCacheButStillValidatesTheRef(t *testing.T) {
	s, _, c, tr := setup()
	c.files["youtube:aaaaaaaaaaa"] = "/cache/x"
	c.files["bad"] = "/cache/y"
	if rec := do(s, "GET", "/v1/stream?ref=youtube:aaaaaaaaaaa", "", token); rec.Code != 200 || tr.inputs[0].File != "/cache/x" {
		t.Errorf("cached: %d %+v", rec.Code, tr.inputs)
	}
	if rec := do(s, "GET", "/v1/stream?ref=bad", "", token); rec.Code != 422 {
		t.Errorf("bad ref served from cache: %d", rec.Code)
	}
}

func TestStreamRejectsBadParameters(t *testing.T) {
	s, _, _, _ := setup()
	for _, q := range []string{"", "ref=x&startMs=-1", "ref=x&volume=5000", "ref=x&filter=loud", "ref=x&startMs=abc"} {
		if rec := do(s, "GET", "/v1/stream?"+q, "", token); rec.Code != 400 {
			t.Errorf("%q: %d", q, rec.Code)
		}
	}
}

func TestResolveWarmsTheFirstTracksMedia(t *testing.T) {
	s, r, _, _ := setup()
	if rec := do(s, "POST", "/v1/resolve", `{"query":"song"}`, token); rec.Code != 200 {
		t.Fatalf("resolve: %d", rec.Code)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		r.mu.Lock()
		calls := len(r.mediaCalls)
		r.mu.Unlock()
		if calls == 1 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("media lookups after resolve: %d, want 1", calls)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

const youtubeMedia = "https://rr1---sn-x.googlevideo.com/videoplayback"

func TestStreamFromACachedFileThatFailsFallsBackToTheNetwork(t *testing.T) {
	s, r, c, tr := setup()
	c.files["youtube:aaaaaaaaaaa"] = "/cache/broken"
	r.streamURL = "https://elsewhere.example/a.mp3"
	if rec := do(s, "GET", "/v1/stream?ref=youtube:aaaaaaaaaaa", "", token); rec.Code != 200 {
		t.Fatalf("stream: %d", rec.Code)
	}
	if len(tr.inputs) != 2 || tr.inputs[1].URL != "https://elsewhere.example/a.mp3" || r.mediaCalls[1] {
		t.Errorf("inputs %+v, fresh lookups %v (a broken file isn't an expired URL)", tr.inputs, r.mediaCalls)
	}
}

func TestStreamPartWayThroughUsesTheSeekProxy(t *testing.T) {
	s, r, _, tr := setup()
	proxy := &fakeProxy{}
	s.SeekProxy = proxy
	r.streamURL = youtubeMedia
	if rec := do(s, "GET", "/v1/stream?ref=youtube:aaaaaaaaaaa&startMs=90000", "", token); rec.Code != 200 {
		t.Fatalf("stream: %d", rec.Code)
	}
	in := tr.inputs[0]
	if !in.Local || in.URL != "http://127.0.0.1:1/t/x" || proxy.registered != 1 || proxy.released != 1 {
		t.Errorf("input %+v, proxy %+v", in, proxy)
	}
}

func TestStreamFromTheStartIsSavedOnlyWhenComplete(t *testing.T) {
	s, r, c, tr := setup()
	c.saver = &fakeSaver{}
	s.Cacheable = func(string, ytdlp.Media) bool { return true }
	r.streamURL = youtubeMedia
	// The fake transcoder fails ranged reads without reading them, so the
	// song is never complete: nothing may be kept.
	do(s, "GET", "/v1/stream?ref=youtube:aaaaaaaaaaa", "", token)
	if tr.inputs[0].Reader == nil || c.saver.committed || !c.saver.aborted {
		t.Errorf("input %+v, saver %+v", tr.inputs[0], c.saver)
	}

	c.saver = &fakeSaver{}
	s.Cacheable = func(string, ytdlp.Media) bool { return false }
	do(s, "GET", "/v1/stream?ref=youtube:aaaaaaaaaaa", "", token)
	if c.saver.committed || c.saver.aborted {
		t.Error("an uncacheable song was saved")
	}
}
