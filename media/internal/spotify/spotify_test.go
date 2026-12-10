package spotify

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
)

func fakeSpotify(t *testing.T) (*Client, *atomic.Int32) {
	t.Helper()
	var tokens atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/token", func(w http.ResponseWriter, r *http.Request) {
		if user, pass, _ := r.BasicAuth(); user != "id" || pass != "secret" {
			w.WriteHeader(401)
			return
		}
		tokens.Add(1)
		_, _ = fmt.Fprint(w, `{"access_token":"tok","expires_in":3600}`)
	})
	auth := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer tok" || r.URL.Query().Get("market") != "TW" {
				w.WriteHeader(401)
				return
			}
			next(w, r)
		}
	}
	track := `{"id":"4cOdK2wGLETKBW3PvgPWqT","name":"Never Gonna Give You Up","duration_ms":213573,"external_ids":{"isrc":"GBARL9300135"},"artists":[{"name":"Rick Astley"}],"album":{"images":[{"url":"https://i.scdn.co/a.jpg"}]}}`
	mux.HandleFunc("GET /v1/tracks/{id}", auth(func(w http.ResponseWriter, r *http.Request) {
		if r.PathValue("id") != "4cOdK2wGLETKBW3PvgPWqT" {
			w.WriteHeader(404)
			return
		}
		_, _ = fmt.Fprint(w, track)
	}))
	mux.HandleFunc("GET /v1/albums/{id}", auth(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprint(w, `{"name":"Whenever You Need Somebody","images":[{"url":"https://i.scdn.co/album.jpg"}],"tracks":{"items":[{"id":"aaaaaaaaaaaaaaaaaaaaaa","name":"One","duration_ms":1000,"artists":[{"name":"A"}]},{"id":"","name":"local","is_local":true}],"next":"https://api.spotify.com/v1/albums/x/tracks?offset=2"}}`)
	}))
	mux.HandleFunc("GET /v1/albums/{id}/tracks", auth(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("offset") != "2" {
			w.WriteHeader(400)
			return
		}
		_, _ = fmt.Fprint(w, `{"items":[{"id":"bbbbbbbbbbbbbbbbbbbbbb","name":"Two","duration_ms":2000,"artists":[{"name":"B"}]}],"next":null}`)
	}))
	mux.HandleFunc("GET /v1/playlists/{id}", auth(func(w http.ResponseWriter, _ *http.Request) { _, _ = fmt.Fprint(w, `{"name":"Mix"}`) }))
	mux.HandleFunc("GET /v1/playlists/{id}/tracks", auth(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("offset") == "0" {
			_, _ = fmt.Fprint(w, `{"items":[{"track":`+track+`},{"track":null}],"next":"more"}`)
			return
		}
		_, _ = fmt.Fprint(w, `{"items":[{"track":{"id":"bbbbbbbbbbbbbbbbbbbbbb","name":"Two","duration_ms":2000,"artists":[{"name":"B"}]}}],"next":null}`)
	}))
	mux.HandleFunc("GET /v1/search", auth(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("type") != "track" {
			w.WriteHeader(400)
			return
		}
		_, _ = fmt.Fprint(w, `{"tracks":{"items":[`+track+`]}}`)
	}))
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	c, err := New("id", "secret", "TW")
	if err != nil {
		t.Fatal(err)
	}
	c.AccountsURL, c.APIURL, c.HTTP = server.URL, server.URL, server.Client()
	return c, &tokens
}

func mustURL(raw string) *url.URL {
	u, _ := url.Parse(raw)
	return u
}

func TestAccepts(t *testing.T) {
	c := &Client{}
	for _, ok := range []string{
		"https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=x",
		"https://open.spotify.com/intl-ja/album/4cOdK2wGLETKBW3PvgPWqT",
		"https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
	} {
		if !c.Accepts(mustURL(ok)) {
			t.Errorf("refused %s", ok)
		}
	}
	for _, bad := range []string{
		"https://spotify.link/abc",
		"http://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
		"https://open.spotify.com/artist/4cOdK2wGLETKBW3PvgPWqT",
		"https://open.spotify.com/track/short",
		"https://open.spotify.com.evil.example/track/4cOdK2wGLETKBW3PvgPWqT",
	} {
		if c.Accepts(mustURL(bad)) {
			t.Errorf("accepted %s", bad)
		}
	}
}

func TestLookupAndSearch(t *testing.T) {
	c, tokens := fakeSpotify(t)
	ctx := context.Background()
	songs, name, err := c.Lookup(ctx, mustURL("https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT"), 100)
	if err != nil || name != "" || len(songs) != 1 {
		t.Fatalf("track: %v %q %v", songs, name, err)
	}
	if s := songs[0]; s.ISRC != "GBARL9300135" || s.Artists[0] != "Rick Astley" || s.ArtworkURL != "https://i.scdn.co/a.jpg" || s.DurationMs != 213573 {
		t.Errorf("song %+v", s)
	}
	songs, name, err = c.Lookup(ctx, mustURL("https://open.spotify.com/album/4cOdK2wGLETKBW3PvgPWqT"), 100)
	if err != nil || name != "Whenever You Need Somebody" || len(songs) != 2 || songs[0].ArtworkURL != "https://i.scdn.co/album.jpg" ||
		songs[0].ID != "aaaaaaaaaaaaaaaaaaaaaa" || songs[1].Title != "Two" || songs[1].ArtworkURL != "https://i.scdn.co/album.jpg" {
		t.Fatalf("album (paged past the first page): %+v %q %v", songs, name, err)
	}
	if songs, _, _ := c.Lookup(ctx, mustURL("https://open.spotify.com/album/4cOdK2wGLETKBW3PvgPWqT"), 1); len(songs) != 1 {
		t.Errorf("album limit ignored: %d", len(songs))
	}
	if song, err := c.Track(ctx, "4cOdK2wGLETKBW3PvgPWqT"); err != nil || song.ID != "4cOdK2wGLETKBW3PvgPWqT" || song.ISRC != "GBARL9300135" {
		t.Errorf("track by ID: %+v %v", song, err)
	}
	if _, err := c.Track(ctx, "../v1/me"); err == nil {
		t.Error("an invalid ID was looked up")
	}
	songs, name, err = c.Lookup(ctx, mustURL("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"), 100)
	if err != nil || name != "Mix" || len(songs) != 2 || songs[1].Title != "Two" {
		t.Fatalf("playlist: %+v %q %v", songs, name, err)
	}
	songs, _, _ = c.Lookup(ctx, mustURL("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"), 1)
	if len(songs) != 1 {
		t.Errorf("limit ignored: %d", len(songs))
	}
	found, err := c.Search(ctx, "never gonna", 1)
	if err != nil || len(found) != 1 {
		t.Fatalf("search: %v %v", found, err)
	}
	if _, _, err := c.Lookup(ctx, mustURL("https://open.spotify.com/track/0000000000000000000000"), 1); err == nil || !strings.Contains(err.Error(), "not found") {
		t.Errorf("missing track: %v", err)
	}
	if tokens.Load() != 1 {
		t.Errorf("token fetched %d times", tokens.Load())
	}
}

func TestNeedsCredentials(t *testing.T) {
	if _, err := New("", "x", "US"); err == nil {
		t.Error("accepted missing credentials")
	}
}
