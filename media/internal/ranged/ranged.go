// Package ranged reads a media URL as a series of HTTP range requests.
//
// YouTube's media hosts (*.googlevideo.com) throttle one open-ended read to
// about playback speed, so ffmpeg reading the URL itself needs seconds to
// gather enough audio to start, and a seek far into a song is slow. Each
// range request is served at full speed, which is how yt-dlp's own
// downloader (and Lavalink) read them. Only those hosts are read this way;
// every other URL still goes straight to ffmpeg.
package ranged

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// ChunkBytes is how much each range request asks for (yt-dlp uses the
// same). Audio starts flowing as soon as the first response does, so this
// doesn't delay the start.
const ChunkBytes = 10 << 20

// maxResumes is how many dropped connections in a row are resumed from the
// byte they reached before the read fails.
const maxResumes = 3

// Applies reports whether rawURL is one this package should read: https on
// a host that throttles open-ended reads.
func Applies(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme != "https" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	return host == "googlevideo.com" || strings.HasSuffix(host, ".googlevideo.com")
}

// DefaultClient follows redirects only to hosts Applies accepts, so a
// redirect can't point the reader at anything else.
var DefaultClient = &http.Client{
	Transport: &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		ResponseHeaderTimeout: 15 * time.Second,
		IdleConnTimeout:       60 * time.Second,
		ForceAttemptHTTP2:     true,
	},
	CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 || !Applies(req.URL.String()) {
			return errors.New("redirect refused")
		}
		return nil
	},
}

// Reader reads one URL from start to end in ranges. It is not safe for
// concurrent use.
type Reader struct {
	ctx     context.Context
	client  *http.Client
	url     string
	headers map[string]string
	chunk   int64

	offset int64
	total  int64 // -1 until a response says
	body   io.ReadCloser
	done   bool
	// complete is set when the resource was read to its end (not when the
	// reader was closed or failed).
	complete bool
	// Drops resumed in a row without any data between them.
	resumes int
	err     error // the last request error, for logs
}

// Err is the error that stopped the reader, if any. ffmpeg only reports
// that its input ended, so the stream handler logs this alongside.
func (r *Reader) Err() error { return r.err }

// New returns a Reader for rawURL, sending headers (from yt-dlp) with each
// request. The context bounds every request.
func New(ctx context.Context, client *http.Client, rawURL string, headers map[string]string) *Reader {
	if client == nil {
		client = DefaultClient
	}
	return &Reader{ctx: ctx, client: client, url: rawURL, headers: headers, chunk: ChunkBytes, total: -1}
}

// NewAt is New starting offset bytes into the resource.
func NewAt(ctx context.Context, client *http.Client, rawURL string, headers map[string]string, offset int64) *Reader {
	r := New(ctx, client, rawURL, headers)
	r.offset = offset
	return r
}

// Complete reports whether the whole resource was read.
func (r *Reader) Complete() bool { return r.complete }

// Total is the resource's size, or -1 while no response has said.
func (r *Reader) Total() int64 { return r.total }

// Prime sends the first range request now, so Total is known before any
// data is read.
func (r *Reader) Prime() error {
	if r.body != nil || r.done {
		return nil
	}
	if err := r.next(); err != nil {
		r.err = err
		return err
	}
	return nil
}

func (r *Reader) finish() {
	r.done = true
	r.complete = true
}

func (r *Reader) Read(p []byte) (int, error) {
	for {
		if r.done {
			return 0, io.EOF
		}
		if r.body == nil {
			if err := r.next(); err != nil {
				r.err = err
				return 0, err
			}
			continue
		}
		n, err := r.body.Read(p)
		r.offset += int64(n)
		if n > 0 {
			r.resumes = 0
		}
		if err != nil && !errors.Is(err, io.EOF) && r.total >= 0 && r.ctx.Err() == nil && r.resumes < maxResumes {
			// The host dropped the connection mid-range (seen live as a
			// "connection reset by peer"): ask again from the byte reached,
			// so the song plays on and can still be saved whole.
			_ = r.body.Close()
			r.body = nil
			r.resumes++
			err = nil
		}
		if errors.Is(err, io.EOF) {
			_ = r.body.Close()
			r.body = nil
			if r.total >= 0 && r.offset >= r.total {
				r.finish()
			}
			err = nil
		}
		if err != nil {
			r.err = err
		}
		if n > 0 || err != nil {
			return n, err
		}
	}
}

// next opens the range starting at the current offset.
func (r *Reader) next() error {
	req, err := http.NewRequestWithContext(r.ctx, http.MethodGet, r.url, nil)
	if err != nil {
		return err
	}
	for key, value := range r.headers {
		req.Header.Set(key, value)
	}
	req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", r.offset, r.offset+r.chunk-1))
	resp, err := r.client.Do(req)
	if err != nil {
		return err
	}
	switch resp.StatusCode {
	case http.StatusPartialContent:
		if total, ok := contentRangeTotal(resp.Header.Get("Content-Range")); ok {
			r.total = total
		}
		if resp.ContentLength == 0 {
			_ = resp.Body.Close()
			r.finish()
			return nil
		}
		r.body = resp.Body
	case http.StatusOK:
		// No range support: the whole body, once.
		if r.offset > 0 {
			_ = resp.Body.Close()
			return errors.New("ranged: server ignored the range mid-stream")
		}
		r.total = -1
		r.body = &lastBody{resp.Body, r}
	case http.StatusRequestedRangeNotSatisfiable:
		_ = resp.Body.Close()
		r.finish()
	default:
		_ = resp.Body.Close()
		return fmt.Errorf("ranged: HTTP %d", resp.StatusCode)
	}
	return nil
}

// lastBody marks the reader done when a full (non-range) body ends.
type lastBody struct {
	io.ReadCloser
	r *Reader
}

func (b *lastBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if errors.Is(err, io.EOF) {
		b.r.finish()
	}
	return n, err
}

// Close stops any open response.
func (r *Reader) Close() error {
	r.done = true
	if r.body != nil {
		err := r.body.Close()
		r.body = nil
		return err
	}
	return nil
}

// contentRangeTotal reads the total from "bytes 0-99/1234".
func contentRangeTotal(value string) (int64, bool) {
	_, total, ok := strings.Cut(value, "/")
	if !ok || total == "*" {
		return 0, false
	}
	n, err := strconv.ParseInt(strings.TrimSpace(total), 10, 64)
	return n, err == nil && n >= 0
}
