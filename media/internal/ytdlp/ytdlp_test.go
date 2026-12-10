package ytdlp

import (
	"context"
	"errors"
	"slices"
	"testing"
)

func TestResolveArgsEndWithTheTargetAfterDoubleDash(t *testing.T) {
	args := ResolveArgs("https://www.youtube.com/watch?v=dQw4w9WgXcQ", 0, false, []string{"--cookies", "/run/secrets/c"})
	if args[len(args)-2] != "--" || args[len(args)-1] != "https://www.youtube.com/watch?v=dQw4w9WgXcQ" {
		t.Fatalf("args %v", args)
	}
	for _, want := range []string{"--ignore-config", "--no-playlist", "--cookies"} {
		if !slices.Contains(args, want) {
			t.Errorf("missing %s in %v", want, args)
		}
	}
	list := ResolveArgs("x", 100, true, nil)
	if !slices.Contains(list, "--flat-playlist") || !slices.Contains(list, "1:100") || slices.Contains(list, "--no-playlist") {
		t.Errorf("playlist args %v", list)
	}
}

func TestParseSingle(t *testing.T) {
	raw := `{"id":"dQw4w9WgXcQ","title":"Never Gonna Give You Up","extractor_key":"Youtube","uploader":"Rick Astley","webpage_url":"https://www.youtube.com/watch?v=dQw4w9WgXcQ","thumbnail":"https://i.ytimg.com/x.jpg","duration":213,"is_live":false,"url":"https://rr1.googlevideo.com/videoplayback?x","http_headers":{"User-Agent":"UA"}}`
	result, err := ParseOutput([]byte(raw))
	if err != nil || len(result.Items) != 1 {
		t.Fatal(err)
	}
	m := result.Items[0]
	if m.DurationMs != 213000 || m.StreamURL == "" || m.Headers["User-Agent"] != "UA" || m.Author != "Rick Astley" || m.Extractor != "youtube" {
		t.Errorf("%+v", m)
	}
}

func TestParseLiveHasNoDuration(t *testing.T) {
	result, err := ParseOutput([]byte(`{"id":"x","title":"Radio","live_status":"is_live","duration":5,"requested_formats":[{"url":"https://m3u8"}]}`))
	if err != nil || !result.Items[0].IsLive || result.Items[0].DurationMs != 0 || result.Items[0].StreamURL != "https://m3u8" {
		t.Fatalf("%+v %v", result, err)
	}
}

func TestParsePlaylistAndSearch(t *testing.T) {
	raw := `{"_type":"playlist","title":"Mix","extractor_key":"YoutubeTab","entries":[{"_type":"url","id":"a","title":"A","url":"https://www.youtube.com/watch?v=a","duration":100},{"_type":"url","title":"no id"}]}`
	result, err := ParseOutput([]byte(raw))
	if err != nil || result.PlaylistName != "Mix" || len(result.Items) != 1 || result.Items[0].PageURL != "https://www.youtube.com/watch?v=a" || result.Items[0].StreamURL != "" {
		t.Fatalf("%+v %v", result, err)
	}
	search := `{"_type":"playlist","title":"q","extractor_key":"YoutubeSearch","entries":[{"_type":"url","id":"a","title":"A","url":"https://www.youtube.com/watch?v=a"}]}`
	result, _ = ParseOutput([]byte(search))
	if result.PlaylistName != "" {
		t.Errorf("search got a playlist name")
	}
	if _, err := ParseOutput([]byte(`{"_type":"playlist","entries":[]}`)); !errors.Is(err, ErrNotFound) {
		t.Errorf("empty playlist: %v", err)
	}
	if _, err := ParseOutput([]byte(`not json`)); err == nil {
		t.Error("garbage parsed")
	}
}

func TestClassify(t *testing.T) {
	if err := classify("ERROR: [youtube] x: Sign in to confirm you’re not a bot", errors.New("exit 1")); !errors.Is(err, ErrBotCheck) {
		t.Errorf("bot check: %v", err)
	}
	if err := classify("ERROR: [youtube] x: Video unavailable", errors.New("exit 1")); !errors.Is(err, ErrNotFound) {
		t.Errorf("unavailable: %v", err)
	}
}

func TestFirstTryFallsBack(t *testing.T) {
	c := &Client{ExtraArgs: []string{"--cookies", "c"}, FirstTryArgs: YouTubeFirstTry}
	var calls [][]string
	fail := errors.New("no")
	err := c.withFirstTry(context.Background(), true, func(extra []string) error {
		calls = append(calls, extra)
		if len(calls) == 1 {
			return fail
		}
		return nil
	})
	if err != nil || len(calls) != 2 || len(calls[0]) != 4 || len(calls[1]) != 2 || calls[1][0] != "--cookies" {
		t.Fatalf("calls %v, err %v", calls, err)
	}
	calls = nil
	_ = c.withFirstTry(context.Background(), false, func(extra []string) error { calls = append(calls, extra); return nil })
	if len(calls) != 1 || len(calls[0]) != 2 {
		t.Fatalf("playlist calls %v", calls)
	}
	if c.ExtraArgs[0] != "--cookies" || len(c.ExtraArgs) != 2 {
		t.Fatalf("ExtraArgs changed: %v", c.ExtraArgs)
	}
}
