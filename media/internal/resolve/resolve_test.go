package resolve

import (
	"context"
	"errors"
	"net/url"
	"strings"
	"sync"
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

type fakeSpotify struct {
	songs   []sources.SongInfo
	lookups *atomic.Int32
}

func (f fakeSpotify) ValidTrackID(id string) bool { return len(id) == 22 }
func (f fakeSpotify) Track(_ context.Context, id string) (sources.SongInfo, error) {
	if f.lookups != nil {
		f.lookups.Add(1)
	}
	for _, s := range f.songs {
		if s.ID == id {
			return s, nil
		}
	}
	return sources.SongInfo{}, sources.ErrNotFound
}

func (f fakeSpotify) ID() string              { return "spotify" }
func (f fakeSpotify) Accepts(u *url.URL) bool { return u.Hostname() == "open.spotify.com" }
func (f fakeSpotify) Search(context.Context, string, int) ([]sources.SongInfo, error) {
	return f.songs, nil
}
func (f fakeSpotify) Lookup(_ context.Context, u *url.URL, limit int) ([]sources.SongInfo, string, error) {
	if strings.HasPrefix(u.Path, "/track/") {
		return f.songs[:1], "", nil
	}
	songs := f.songs
	if len(songs) > limit {
		songs = songs[:limit]
	}
	return songs, "Spotify Mix", nil
}

func yt(id, title, author string, ms int64) ytdlp.Media {
	return ytdlp.Media{ID: id, Title: title, Author: author, DurationMs: ms, PageURL: "https://www.youtube.com/watch?v=" + id, StreamURL: "https://media/" + id}
}

const (
	rickID       = "4cOdK2wGLETKBW3PvgPWqT"
	unfindableID = "aaaaaaaaaaaaaaaaaaaaaa"
)

func service(t *testing.T, y *fakeYtDlp, searchOrder ...string) *Service {
	t.Helper()
	return serviceWith(t, y, &atomic.Int32{}, searchOrder...)
}

func serviceWith(t *testing.T, y *fakeYtDlp, lookups *atomic.Int32, searchOrder ...string) *Service {
	t.Helper()
	spot := fakeSpotify{lookups: lookups, songs: []sources.SongInfo{
		{ID: rickID, Title: "Never Gonna Give You Up", Artists: []string{"Rick Astley"}, DurationMs: 213_000, ISRC: "GBARL9300135", ArtworkURL: "https://i.scdn.co/a.jpg", PageURL: "https://open.spotify.com/track/" + rickID},
		{ID: unfindableID, Title: "Unfindable", Artists: []string{"Nobody"}, DurationMs: 100_000},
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

func TestSpotifyCollectionsReturnAtOnceAndMatchWhenPlayed(t *testing.T) {
	rick := yt("dQw4w9WgXcQ", "Never Gonna Give You Up", "Rick Astley - Topic", 213_500)
	y := &fakeYtDlp{
		search:  map[string][]ytdlp.Media{`ytsearch:"GBARL9300135"`: {rick}},
		results: map[string]ytdlp.Result{"https://www.youtube.com/watch?v=dQw4w9WgXcQ": {Items: []ytdlp.Media{rick}}},
	}
	lookups := &atomic.Int32{}
	s := serviceWith(t, y, lookups, "youtube")
	ctx := context.Background()
	response, err := s.Resolve(ctx, "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M")
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Tracks) != 2 || *response.PlaylistName != "Spotify Mix" || len(y.searches) != 0 {
		t.Fatalf("matched before playing (%v): %+v", y.searches, response)
	}
	track := response.Tracks[0]
	if track.Ref != "spotify:"+rickID || track.Source != "spotify" || track.Author != "Rick Astley" || track.DurationMs != 213_000 ||
		track.ArtworkUrl == nil || *track.ArtworkUrl != "https://i.scdn.co/a.jpg" || track.PageUrl != "https://open.spotify.com/track/"+rickID {
		t.Errorf("%+v", track)
	}

	// Played: matched once, from the details the resolve kept.
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if media, err := s.Media(ctx, track.Ref, false); err != nil || media.ID != "dQw4w9WgXcQ" {
				t.Errorf("media: %+v %v", media, err)
			}
		}()
	}
	wg.Wait()
	if len(y.searches) != 1 || lookups.Load() != 0 {
		t.Errorf("searches %v, spotify lookups %d", y.searches, lookups.Load())
	}
	if ref, err := s.PlayableRef(ctx, track.Ref); err != nil || ref != "youtube:dQw4w9WgXcQ" {
		t.Errorf("playable ref: %q %v", ref, err)
	}

	// A song with no trusted copy is refused when it comes up.
	_, err = s.Media(ctx, response.Tracks[1].Ref, false)
	var refusal *Refusal
	if !errors.As(err, &refusal) || refusal.Code != api.NotFound {
		t.Errorf("unfindable: %v", err)
	}
}

func TestSpotifySongRefsWorkWithoutTheResolve(t *testing.T) {
	rick := yt("dQw4w9WgXcQ", "Never Gonna Give You Up", "Rick Astley - Topic", 213_500)
	y := &fakeYtDlp{
		search:  map[string][]ytdlp.Media{`ytsearch:"GBARL9300135"`: {rick}},
		results: map[string]ytdlp.Result{"https://www.youtube.com/watch?v=dQw4w9WgXcQ": {Items: []ytdlp.Media{rick}}},
	}
	lookups := &atomic.Int32{}
	s := serviceWith(t, y, lookups, "youtube")
	// After a media-service restart, say: the song is looked up again.
	if media, err := s.Media(context.Background(), "spotify:"+rickID, false); err != nil || media.ID != "dQw4w9WgXcQ" || lookups.Load() != 1 {
		t.Errorf("%+v %v (lookups %d)", media, err, lookups.Load())
	}
	for _, ref := range []string{"spotify:short", "spotify:../../v1/me/aaaaaa", "kkbox:" + rickID, "spotify:list:" + rickID} {
		var refusal *Refusal
		if _, err := s.Media(context.Background(), ref, false); !errors.As(err, &refusal) || refusal.Code != api.InvalidRef {
			t.Errorf("%s: %v", ref, err)
		}
	}
}

func TestSpotifyTrackLinkIsMatchedAtOnce(t *testing.T) {
	y := &fakeYtDlp{search: map[string][]ytdlp.Media{
		`ytsearch:"GBARL9300135"`: {yt("dQw4w9WgXcQ", "Never Gonna Give You Up", "Rick Astley - Topic", 213_500)},
	}}
	s := service(t, y, "youtube")
	response, err := s.Resolve(context.Background(), "https://open.spotify.com/track/"+rickID)
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Tracks) != 1 || response.PlaylistName != nil || response.Tracks[0].Ref != "youtube:dQw4w9WgXcQ" || response.Tracks[0].Author != "Rick Astley" {
		t.Errorf("%+v", response)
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
