package sources

import (
	"context"
	"net/url"
	"strings"
	"testing"
)

type fakeMetadata struct{ id, host string }

func (f fakeMetadata) ID() string                                              { return f.id }
func (f fakeMetadata) Accepts(u *url.URL) bool                                 { return HostIs(u.Hostname(), f.host) }
func (f fakeMetadata) Search(context.Context, string, int) ([]SongInfo, error) { return nil, nil }
func (f fakeMetadata) Lookup(context.Context, *url.URL, int) ([]SongInfo, string, error) {
	return nil, "", nil
}

func registry(t *testing.T, enabled string) *Registry {
	t.Helper()
	r, err := NewRegistry(Config{
		Enabled:     strings.Split(enabled, ","),
		SearchOrder: []string{"youtube"},
		MatchOrder:  []string{"youtube-isrc", "youtube"},
	}, Sites(), []MetadataSource{fakeMetadata{"spotify", "spotify.com"}})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

const all = "youtube,soundcloud,bilibili,mixcloud,bandcamp,twitch,vimeo,niconico,discord,spotify"

func TestRoutePlayableLinks(t *testing.T) {
	r := registry(t, all)
	cases := map[string]string{
		"https://www.youtube.com/watch?v=dQw4w9WgXcQ":                                             "youtube:dQw4w9WgXcQ",
		"https://youtube.com/watch?v=dQw4w9WgXcQ&t=42s":                                           "youtube:dQw4w9WgXcQ",
		"https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RDAMVM":                               "youtube:dQw4w9WgXcQ",
		"https://youtu.be/dQw4w9WgXcQ?si=abc":                                                     "youtube:dQw4w9WgXcQ",
		"https://www.youtube.com/shorts/dQw4w9WgXcQ":                                              "youtube:dQw4w9WgXcQ",
		"https://m.youtube.com/live/dQw4w9WgXcQ":                                                  "youtube:dQw4w9WgXcQ",
		"https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI":                "youtube:list:PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI",
		"https://soundcloud.com/artist/track-name":                                                "soundcloud:artist/track-name",
		"https://soundcloud.com/artist/sets/an-album":                                             "soundcloud:list:artist/sets/an-album",
		"https://www.bilibili.com/video/BV1xx411c7mD":                                             "bilibili:BV1xx411c7mD",
		"https://www.bilibili.com/video/BV1xx411c7mD?p=3":                                         "bilibili:BV1xx411c7mD?p=3",
		"https://www.mixcloud.com/someone/a-mix/":                                                 "mixcloud:someone/a-mix",
		"https://artist.bandcamp.com/track/song":                                                  "bandcamp:artist/track/song",
		"https://www.twitch.tv/somechannel":                                                       "twitch:somechannel",
		"https://vimeo.com/76979871":                                                              "vimeo:76979871",
		"https://www.nicovideo.jp/watch/sm9":                                                      "niconico:sm9",
		"https://cdn.discordapp.com/attachments/1/2/song.mp3?ex=6a&is=6b&hm=0123456789abcdef0123": "discord:attachments/1/2/song.mp3?ex=6a&is=6b&hm=0123456789abcdef0123",
	}
	for link, want := range cases {
		route := r.Route(link)
		if route.Kind != KindPlayable {
			t.Errorf("%s: kind %v (%s), want playable", link, route.Kind, route.Reason)
			continue
		}
		if got := route.Target.Ref(); got != want {
			t.Errorf("%s: ref %q, want %q", link, got, want)
		}
		s, target, err := r.ParseRef(want)
		if err != nil || target.Ref() != want {
			t.Errorf("%s: ParseRef round trip failed: %v", want, err)
			continue
		}
		if rebuilt := s.URLFor(target.ID, target.Playlist); !strings.HasPrefix(rebuilt, "https://") {
			t.Errorf("%s: URLFor gave %q", want, rebuilt)
		}
	}
}

func TestYouTubeMixURL(t *testing.T) {
	r := registry(t, all)
	for ref, want := range map[string]string{
		"youtube:list:RDdQw4w9WgXcQ":                      "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ",
		"youtube:list:PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI": "https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI",
	} {
		s, target, err := r.ParseRef(ref)
		if err != nil {
			t.Fatalf("%s: %v", ref, err)
		}
		if got := s.URLFor(target.ID, target.Playlist); got != want {
			t.Errorf("%s: URLFor %q, want %q", ref, got, want)
		}
	}
	// The autoqueue's mix link routes to that same playlist ref.
	if got := r.Route("https://www.youtube.com/playlist?list=RDdQw4w9WgXcQ").Target.Ref(); got != "youtube:list:RDdQw4w9WgXcQ" {
		t.Errorf("mix link ref %q", got)
	}
}

func TestRouteRefusals(t *testing.T) {
	r := registry(t, all)
	refused := []string{
		"https://evil.example/watch?v=dQw4w9WgXcQ",
		"https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ",
		"https://notyoutube.com/watch?v=dQw4w9WgXcQ",
		"https://www.youtube.com/watch?v=short",
		"https://www.youtube.com/watch?v=dQw4w9WgXcQ%22--exec",
		"https://www.youtube.com/@channel",
		"https://user:pass@www.youtube.com/watch?v=dQw4w9WgXcQ",
		"https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ",
		"http://169.254.169.254/latest/meta-data/",
		"http://localhost:2333/v4/info",
		"https://b23.tv/abc123",
		"https://on.soundcloud.com/abc",
		"https://cdn.discordapp.com/attachments/1/2/song.mp3",
		"http://cdn.discordapp.com/attachments/1/2/song.mp3?ex=6a&is=6b&hm=0123456789abcdef0123",
		"https://cdn.discordapp.com/avatars/1/2.png",
		"https://music.apple.com/us/album/x/1",
		"https://bandcamp.com/track/x",
		"file:///etc/passwd",
		"   ",
	}
	for _, link := range refused {
		if route := r.Route(link); route.Kind == KindPlayable || route.Kind == KindMetadata {
			t.Errorf("%q was accepted as %v", link, route.Kind)
		}
	}
}

func TestDisabledSourcesAreRefused(t *testing.T) {
	r := registry(t, "youtube")
	if route := r.Route("https://soundcloud.com/artist/track"); route.Kind != KindRefused {
		t.Errorf("disabled soundcloud link routed as %v", route.Kind)
	}
	if route := r.Route("https://open.spotify.com/track/abc"); route.Kind != KindRefused || !strings.Contains(route.Reason, "doesn't provide audio") {
		t.Errorf("spotify with metadata off: %+v", route)
	}
	if _, _, err := r.ParseRef("soundcloud:artist/track"); err == nil {
		t.Error("ParseRef accepted a disabled source's ref")
	}
}

func TestRouteMetadataAndSearch(t *testing.T) {
	r := registry(t, all)
	if route := r.Route("https://open.spotify.com/track/abc"); route.Kind != KindMetadata || route.Metadata.ID() != "spotify" {
		t.Errorf("spotify: %+v", route)
	}
	if route := r.Route("  never gonna give you up "); route.Kind != KindSearch || route.Text != "never gonna give you up" {
		t.Errorf("search: %+v", route)
	}
	if route := r.Route("-o /tmp/x"); route.Kind != KindSearch {
		t.Errorf("option-looking text: %+v", route)
	}
}

func TestParseRefRejectsInjection(t *testing.T) {
	r := registry(t, all)
	for _, ref := range []string{"", "youtube", "youtube:", "youtube:../../etc", "youtube:--exec=x", "youtube:dQw4w9WgXcQ/../x", "nope:dQw4w9WgXcQ", "soundcloud:a/b/c/d", "discord:attachments/1/2/x.mp3"} {
		if _, _, err := r.ParseRef(ref); err == nil {
			t.Errorf("ParseRef(%q) accepted", ref)
		}
	}
}

func TestRefForPage(t *testing.T) {
	r := registry(t, all)
	if target, ok := r.RefForPage("https://www.youtube.com/watch?v=dQw4w9WgXcQ"); !ok || target.Ref() != "youtube:dQw4w9WgXcQ" {
		t.Errorf("got %+v %v", target, ok)
	}
	if _, ok := r.RefForPage("https://elsewhere.example/x"); ok {
		t.Error("foreign page got a ref")
	}
}

func TestConfigErrors(t *testing.T) {
	bad := []Config{
		{Enabled: []string{"youtube", "youtub"}, SearchOrder: []string{"youtube"}},
		{Enabled: []string{"youtube", "youtube"}, SearchOrder: []string{"youtube"}},
		{Enabled: []string{"spotify"}, SearchOrder: []string{"spotify"}},
		{Enabled: []string{"youtube"}, SearchOrder: []string{"soundcloud"}},
		{Enabled: []string{"youtube"}, SearchOrder: nil},
		{Enabled: []string{"youtube", "mixcloud"}, SearchOrder: []string{"youtube"}, MatchOrder: []string{"mixcloud"}},
	}
	for _, cfg := range bad {
		if _, err := NewRegistry(cfg, Sites(), []MetadataSource{fakeMetadata{"spotify", "spotify.com"}}); err == nil {
			t.Errorf("config %+v accepted", cfg)
		}
	}
}
