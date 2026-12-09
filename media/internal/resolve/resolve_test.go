package resolve

import (
	"context"
	"errors"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Garruvex/smilodon-discord-bot/media/internal/api"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/sources"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/ytdlp"
)

type fakeYtDlp struct {
	resolves atomic.Int32
	searches []string
	results  map[string]ytdlp.Result
	search   map[string][]ytdlp.Media
	err      error
}

func (f *fakeYtDlp) Resolve(_ context.Context, target string, limit int, _ bool) (ytdlp.Result, error) {
	f.resolves.Add(1)
	time.Sleep(10 * time.Millisecond)
	if f.err != nil {
		return ytdlp.Result{}, f.err
	}
	r, ok := f.results[target]
	if !ok {
		return ytdlp.Result{}, ytdlp.ErrNotFound
	}
	if limit > 0 && len(r.Items) > limit {
		r.Items = r.Items[:limit]
	}
	return r, nil
}

func (f *fakeYtDlp) Search(_ context.Context, prefix, text string, _ int) ([]ytdlp.Media, error) {
	f.searches = append(f.searches, prefix+":"+text)
	return f.search[prefix+":"+text], nil
}

type fakeSpotify struct{ songs []sources.SongInfo }

func (f fakeSpotify) ID() string              { return "spotify" }
func (f fakeSpotify) Accepts(u *url.URL) bool { return u.Hostname() == "open.spotify.com" }
func (f fakeSpotify) Search(context.Context, string, int) ([]sources.SongInfo, error) {
	return f.songs, nil
}
func (f fakeSpotify) Lookup(_ context.Context, _ *url.URL, limit int) ([]sources.SongInfo, string, error) {
	songs := f.songs
	if len(songs) > limit {
		songs = songs[:limit]
	}
	return songs, "Spotify Mix", nil
}

func yt(id, title, author string, ms int64) ytdlp.Media {
	return ytdlp.Media{ID: id, Title: title, Author: author, DurationMs: ms, PageURL: "https://www.youtube.com/watch?v=" + id, StreamURL: "https://media/" + id}
}

func service(t *testing.T, y *fakeYtDlp, searchOrder ...string) *Service {
	t.Helper()
	spot := fakeSpotify{songs: []sources.SongInfo{
		{Title: "Never Gonna Give You Up", Artists: []string{"Rick Astley"}, DurationMs: 213_000, ISRC: "GBARL9300135", ArtworkURL: "https://i.scdn.co/a.jpg"},
		{Title: "Unfindable", Artists: []string{"Nobody"}, DurationMs: 100_000},
	}}
	registry, err := sources.NewRegistry(sources.Config{
		Enabled: []string{"youtube", "soundcloud", "spotify"}, SearchOrder: searchOrder, MatchOrder: []string{"youtube-isrc", "youtube"},
	}, sources.Sites(), []sources.MetadataSource{spot})
	if err != nil {
		t.Fatal(err)
	}
	return &Service{Registry: registry, YtDlp: y, PlaylistLimit: 2, MediaTTL: time.Hour}
}

func TestResolveSingleLinkAndReuseMedia(t *testing.T) {
	y := &fakeYtDlp{results: map[string]ytdlp.Result{
		"https://www.youtube.com/watch?v=aaaaaaaaaaa": {Items: []ytdlp.Media{yt("aaaaaaaaaaa", "Song", "Artist", 1000)}},
	}}
	s := service(t, y, "youtube")
	response, err := s.Resolve(context.Background(), "https://youtu.be/aaaaaaaaaaa?si=tracking")
	if err != nil || len(response.Tracks) != 1 {
		t.Fatal(err)
	}
	track := response.Tracks[0]
	if track.Ref != "youtube:aaaaaaaaaaa" || track.PageUrl != "https://www.youtube.com/watch?v=aaaaaaaaaaa" || response.PlaylistName != nil {
		t.Errorf("%+v", track)
	}
	if _, err := s.Media(context.Background(), track.Ref, false); err != nil || y.resolves.Load() != 1 {
		t.Errorf("media wasn't reused: %v, %d resolves", err, y.resolves.Load())
	}
}

func TestConcurrentMediaRequestsShareOneResolve(t *testing.T) {
	y := &fakeYtDlp{results: map[string]ytdlp.Result{
		"https://www.youtube.com/watch?v=aaaaaaaaaaa": {Items: []ytdlp.Media{yt("aaaaaaaaaaa", "Song", "Artist", 1000)}},
	}}
	s := service(t, y, "youtube")
	done := make(chan error, 5)
	for range 5 {
		go func() { _, err := s.Media(context.Background(), "youtube:aaaaaaaaaaa", false); done <- err }()
	}
	for range 5 {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	if y.resolves.Load() != 1 {
		t.Errorf("%d resolves", y.resolves.Load())
	}
	if _, err := s.Media(context.Background(), "youtube:../../x", false); err == nil {
		t.Error("invalid ref accepted")
	}
}

func TestResolvePlaylistIsCappedAndDropsForeignItems(t *testing.T) {
	y := &fakeYtDlp{results: map[string]ytdlp.Result{
		"https://www.youtube.com/playlist?list=PLaaaaaaaaaaaaaa": {PlaylistName: "List", Items: []ytdlp.Media{
			{ID: "x", PageURL: "https://elsewhere.example/x"},
			yt("aaaaaaaaaaa", "A", "a", 1), yt("bbbbbbbbbbb", "B", "b", 1), yt("ccccccccccc", "C", "c", 1),
		}},
	}}
	s := service(t, y, "youtube")
	response, err := s.Resolve(context.Background(), "https://www.youtube.com/playlist?list=PLaaaaaaaaaaaaaa")
	if err != nil || len(response.Tracks) != 1 || *response.PlaylistName != "List" {
		t.Fatalf("%+v %v", response, err)
	}
}

func TestRefusals(t *testing.T) {
	s := service(t, &fakeYtDlp{err: ytdlp.ErrBotCheck}, "youtube")
	_, err := s.Resolve(context.Background(), "https://evil.example/x")
	var refusal *Refusal
	if !errors.As(err, &refusal) || refusal.Code != api.RefusedSite {
		t.Errorf("site: %v", err)
	}
	_, err = s.Resolve(context.Background(), "https://www.youtube.com/watch?v=aaaaaaaaaaa")
	if !errors.As(err, &refusal) || refusal.Code != api.BotCheck {
		t.Errorf("bot check: %v", err)
	}
}

func TestSpotifyLinksAreMatchedAndKeepSpotifyMetadata(t *testing.T) {
	y := &fakeYtDlp{search: map[string][]ytdlp.Media{
		`ytsearch:"GBARL9300135"`: {yt("dQw4w9WgXcQ", "Never Gonna Give You Up", "Rick Astley - Topic", 213_500)},
	}}
	s := service(t, y, "youtube")
	response, err := s.Resolve(context.Background(), "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M")
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Tracks) != 1 || *response.PlaylistName != "Spotify Mix" {
		t.Fatalf("%+v", response)
	}
	track := response.Tracks[0]
	if track.Ref != "youtube:dQw4w9WgXcQ" || track.Author != "Rick Astley" || track.ArtworkUrl == nil || *track.ArtworkUrl != "https://i.scdn.co/a.jpg" || track.DurationMs != 213_000 {
		t.Errorf("%+v", track)
	}
	if !strings.Contains(strings.Join(y.searches, "|"), "ytsearch:Nobody Unfindable") {
		t.Errorf("searches %v", y.searches)
	}
}

func TestTextSearchTriesSpotifyFirst(t *testing.T) {
	y := &fakeYtDlp{search: map[string][]ytdlp.Media{
		`ytsearch:"GBARL9300135"`: {yt("dQw4w9WgXcQ", "Never Gonna Give You Up", "Rick Astley - Topic", 213_500)},
		"ytsearch:something else": {yt("eeeeeeeeeee", "Something Else", "x", 1)},
	}}
	s := service(t, y, "spotify", "youtube")
	response, err := s.Resolve(context.Background(), "never gonna")
	if err != nil || response.Tracks[0].Ref != "youtube:dQw4w9WgXcQ" {
		t.Fatalf("%+v %v", response, err)
	}
}
