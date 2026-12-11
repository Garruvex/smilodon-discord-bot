package ranged

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Proxy lets ffmpeg seek in a throttled media URL. ffmpeg can't seek in a
// pipe, so a stream that starts part-way through a song (a seek, or a
// reopen after a drop) reads this local address instead: ffmpeg sends
// ordinary range requests, and each one is served from the media host in
// full-speed chunks by a Reader starting at the asked offset.
//
// It listens on loopback only, and serves only URLs registered for a
// running stream, under a random token that is dropped when the stream
// ends; it never follows anything ffmpeg asks for.
type Proxy struct {
	client *http.Client
	log    *slog.Logger
	base   string

	mu      sync.Mutex
	targets map[string]target
}

type target struct {
	url     string
	headers map[string]string
}

// StartProxy listens on a loopback port until ctx is cancelled.
func StartProxy(ctx context.Context, client *http.Client, log *slog.Logger) (*Proxy, error) {
	if client == nil {
		client = DefaultClient
	}
	listener, err := (&net.ListenConfig{}).Listen(ctx, "tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	p := &Proxy{client: client, log: log, base: "http://" + listener.Addr().String(), targets: map[string]target{}}
	server := &http.Server{
		Handler:           p,
		ReadHeaderTimeout: 5 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return ctx },
	}
	go func() { _ = server.Serve(listener) }()
	go func() {
		<-ctx.Done()
		_ = server.Close()
	}()
	return p, nil
}

// Register makes rawURL readable at the returned local address until
// release is called.
func (p *Proxy) Register(rawURL string, headers map[string]string) (local string, release func()) {
	raw := make([]byte, 16)
	_, _ = rand.Read(raw)
	token := hex.EncodeToString(raw)
	p.mu.Lock()
	p.targets[token] = target{url: rawURL, headers: headers}
	p.mu.Unlock()
	return p.base + "/t/" + token, func() {
		p.mu.Lock()
		delete(p.targets, token)
		p.mu.Unlock()
	}
}

// ServeHTTP answers ffmpeg's GET for a registered token.
func (p *Proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	token, ok := strings.CutPrefix(r.URL.Path, "/t/")
	p.mu.Lock()
	t, known := p.targets[token]
	p.mu.Unlock()
	if !ok || !known || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
		http.NotFound(w, r)
		return
	}
	start, end, err := parseRange(r.Header.Get("Range"))
	if err != nil {
		http.Error(w, err.Error(), http.StatusRequestedRangeNotSatisfiable)
		return
	}
	reader := NewAt(r.Context(), p.client, t.url, t.headers, start)
	defer func() { _ = reader.Close() }()
	if err := reader.Prime(); err != nil {
		if r.Context().Err() == nil {
			p.log.Warn("seek proxy: upstream failed", "error", err)
		}
		http.Error(w, "upstream failed", http.StatusBadGateway)
		return
	}
	total := reader.Total()
	if reader.Complete() && start > 0 {
		// The host answered "nothing there": the offset is past the end.
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		return
	}
	if total < 0 {
		// The host ignored the range: only a read from the start works.
		if start > 0 {
			http.Error(w, "upstream can't seek", http.StatusBadGateway)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = io.Copy(w, reader)
		return
	}
	if start >= total {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", total))
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		return
	}
	if end < 0 || end >= total {
		end = total - 1
	}
	length := end - start + 1
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Content-Length", strconv.FormatInt(length, 10))
	if r.Header.Get("Range") == "" {
		w.WriteHeader(http.StatusOK)
	} else {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, total))
		w.WriteHeader(http.StatusPartialContent)
	}
	if r.Method == http.MethodHead {
		return
	}
	// ffmpeg closing the connection (it seeks again, or the stream ends)
	// cancels the request context and stops the reader.
	_, _ = io.Copy(w, io.LimitReader(reader, length))
}

// parseRange reads "bytes=N-" or "bytes=N-M"; no header is the whole
// resource. end is -1 when open-ended.
func parseRange(value string) (start, end int64, err error) {
	if value == "" {
		return 0, -1, nil
	}
	spec, ok := strings.CutPrefix(value, "bytes=")
	if !ok || strings.Contains(spec, ",") {
		return 0, 0, errors.New("unsupported range")
	}
	from, to, ok := strings.Cut(spec, "-")
	if !ok || from == "" {
		return 0, 0, errors.New("unsupported range")
	}
	if start, err = strconv.ParseInt(from, 10, 64); err != nil || start < 0 {
		return 0, 0, errors.New("invalid range")
	}
	if to == "" {
		return start, -1, nil
	}
	if end, err = strconv.ParseInt(to, 10, 64); err != nil || end < start {
		return 0, 0, errors.New("invalid range")
	}
	return start, end, nil
}
