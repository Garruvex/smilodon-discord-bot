package ranged

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net/http"
	"testing"
)

func proxyGet(t *testing.T, url, rangeHeader string) (int, http.Header, []byte) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, url, nil)
	if rangeHeader != "" {
		req.Header.Set("Range", rangeHeader)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, resp.Header, body
}

func TestProxyServesRegisteredURLsAtAnyOffset(t *testing.T) {
	data := bytes.Repeat([]byte("0123456789"), 5000)
	upstream, seen := rangeServer(t, data, true)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	p, err := StartProxy(ctx, upstream.Client(), slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	local, release := p.Register(upstream.URL+"/media", map[string]string{"User-Agent": "yt"})

	status, header, body := proxyGet(t, local, "")
	if status != http.StatusOK || !bytes.Equal(body, data) || header.Get("Accept-Ranges") != "bytes" {
		t.Errorf("whole: %d %d bytes %v", status, len(body), header)
	}
	status, header, body = proxyGet(t, local, "bytes=40000-")
	if status != http.StatusPartialContent || !bytes.Equal(body, data[40000:]) || header.Get("Content-Range") != "bytes 40000-49999/50000" {
		t.Errorf("seek: %d %d bytes %q", status, len(body), header.Get("Content-Range"))
	}
	status, _, body = proxyGet(t, local, "bytes=10-19")
	if status != http.StatusPartialContent || string(body) != "0123456789" {
		t.Errorf("bounded: %d %q", status, body)
	}
	if status, _, _ = proxyGet(t, local, "bytes=60000-"); status != http.StatusRequestedRangeNotSatisfiable {
		t.Errorf("past the end: %d", status)
	}
	if last := (*seen)[len(*seen)-1]; last == "" || last[len(last)-2:] != "yt" {
		t.Errorf("headers weren't forwarded: %q", last)
	}

	release()
	if status, _, _ = proxyGet(t, local, ""); status != http.StatusNotFound {
		t.Errorf("released token still served: %d", status)
	}
	if status, _, _ = proxyGet(t, p.base+"/t/unknown", ""); status != http.StatusNotFound {
		t.Errorf("unknown token: %d", status)
	}
}

func TestProxyCantSeekWhenTheHostIgnoresRanges(t *testing.T) {
	data := []byte("whole body only")
	upstream, _ := rangeServer(t, data, false)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	p, err := StartProxy(ctx, upstream.Client(), slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	local, release := p.Register(upstream.URL, nil)
	defer release()
	if status, _, body := proxyGet(t, local, ""); status != http.StatusOK || !bytes.Equal(body, data) {
		t.Errorf("from the start: %d %q", status, body)
	}
	if status, _, _ := proxyGet(t, local, "bytes=5-"); status != http.StatusBadGateway {
		t.Errorf("seek without range support: %d", status)
	}
}

func TestReaderCompleteOnlyAtTheEnd(t *testing.T) {
	data := bytes.Repeat([]byte("x"), 100)
	upstream, _ := rangeServer(t, data, true)
	whole := New(context.Background(), upstream.Client(), upstream.URL, nil)
	if _, err := io.ReadAll(whole); err != nil || !whole.Complete() {
		t.Errorf("read to the end: complete %v, %v", whole.Complete(), err)
	}
	cut := New(context.Background(), upstream.Client(), upstream.URL, nil)
	_, _ = cut.Read(make([]byte, 10))
	_ = cut.Close()
	if cut.Complete() {
		t.Error("a closed reader counts as complete")
	}
}
