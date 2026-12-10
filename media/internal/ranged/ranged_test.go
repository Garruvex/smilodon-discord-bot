package ranged

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

func TestApplies(t *testing.T) {
	for raw, want := range map[string]bool{
		"https://rr3---sn-abc.googlevideo.com/videoplayback?x=1": true,
		"https://googlevideo.com/videoplayback":                  true,
		"http://rr3---sn-abc.googlevideo.com/videoplayback":      false,
		"https://googlevideo.com.evil.example/videoplayback":     false,
		"https://cf-media.sndcdn.com/abc":                        false,
		"::not a url":                                            false,
	} {
		if got := Applies(raw); got != want {
			t.Errorf("Applies(%q) = %v, want %v", raw, got, want)
		}
	}
}

// rangeServer serves data honouring Range, and records each request.
func rangeServer(t *testing.T, data []byte, ranges bool) (*httptest.Server, *[]string) {
	t.Helper()
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Header.Get("Range")+"|"+r.Header.Get("User-Agent"))
		if !ranges {
			_, _ = w.Write(data)
			return
		}
		var start, end int
		if _, err := fmt.Sscanf(r.Header.Get("Range"), "bytes=%d-%d", &start, &end); err != nil {
			t.Errorf("bad range %q", r.Header.Get("Range"))
		}
		if start >= len(data) {
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		end = min(end, len(data)-1)
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(data)))
		w.Header().Set("Content-Length", strconv.Itoa(end-start+1))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(data[start : end+1])
	}))
	t.Cleanup(srv.Close)
	return srv, &seen
}

func TestReadsInRanges(t *testing.T) {
	data := bytes.Repeat([]byte("0123456789"), 25) // 250 bytes
	srv, seen := rangeServer(t, data, true)
	r := New(context.Background(), srv.Client(), srv.URL, map[string]string{"User-Agent": "yt"})
	r.chunk = 100
	got, err := io.ReadAll(r)
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("read %d bytes, err %v", len(got), err)
	}
	want := "bytes=0-99|yt,bytes=100-199|yt,bytes=200-299|yt"
	if strings.Join(*seen, ",") != want {
		t.Errorf("requests %v, want %s", *seen, want)
	}
}

func TestFallsBackToAWholeBody(t *testing.T) {
	data := []byte("no ranges here")
	srv, seen := rangeServer(t, data, false)
	r := New(context.Background(), srv.Client(), srv.URL, nil)
	got, err := io.ReadAll(r)
	if err != nil || !bytes.Equal(got, data) || len(*seen) != 1 {
		t.Fatalf("got %q, err %v, %d requests", got, err, len(*seen))
	}
}

func TestStopsWithTheContext(t *testing.T) {
	srv, _ := rangeServer(t, bytes.Repeat([]byte("x"), 1000), true)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := io.ReadAll(New(ctx, srv.Client(), srv.URL, nil)); err == nil {
		t.Fatal("expected an error after cancel")
	}
}

func TestRefusesRedirectsElsewhere(t *testing.T) {
	req, _ := http.NewRequest(http.MethodGet, "https://evil.example/", nil)
	if err := DefaultClient.CheckRedirect(req, nil); err == nil {
		t.Fatal("redirect to another host was allowed")
	}
}
