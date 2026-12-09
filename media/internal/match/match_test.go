package match

import (
	"context"
	"errors"
	"testing"
)

var song = Song{Title: "Never Gonna Give You Up", Artists: []string{"Rick Astley"}, DurationMs: 213_000, ISRC: "GBARL9300135"}

func TestBestPrefersOfficialAudio(t *testing.T) {
	candidates := []Candidate{
		{Ref: "youtube:mv", Title: "Rick Astley - Never Gonna Give You Up (Official Music Video)", Author: "Rick Astley", DurationMs: 213_000},
		{Ref: "youtube:topic", Title: "Never Gonna Give You Up", Author: "Rick Astley - Topic", DurationMs: 214_000},
	}
	best, ok := Best(song, candidates)
	if !ok || best.Ref != "youtube:topic" {
		t.Fatalf("got %+v %v", best, ok)
	}
}

func TestBestRejectsCoversLiveAndWrongLengths(t *testing.T) {
	candidates := []Candidate{
		{Ref: "cover", Title: "Never Gonna Give You Up (Cover)", Author: "Someone", DurationMs: 213_000},
		{Ref: "live", Title: "Rick Astley - Never Gonna Give You Up (Live)", Author: "Rick Astley", DurationMs: 214_000},
		{Ref: "long", Title: "Never Gonna Give You Up 10 hours", Author: "Rick Astley", DurationMs: 36_000_000},
		{Ref: "other", Title: "Together Forever", Author: "Rick Astley", DurationMs: 213_000},
	}
	if best, ok := Best(song, candidates); ok {
		t.Fatalf("accepted %+v", best)
	}
}

func TestBestAcceptsLiveWhenTheSongIsLive(t *testing.T) {
	live := Song{Title: "Never Gonna Give You Up - Live", Artists: []string{"Rick Astley"}, DurationMs: 220_000}
	best, ok := Best(live, []Candidate{{Ref: "live", Title: "Never Gonna Give You Up (Live)", Author: "Rick Astley", DurationMs: 221_000}})
	if !ok || best.Ref != "live" {
		t.Fatalf("got %+v %v", best, ok)
	}
}

func TestBestHandlesCJKTitles(t *testing.T) {
	cjk := Song{Title: "夜曲", Artists: []string{"周杰倫"}, DurationMs: 226_000}
	best, ok := Best(cjk, []Candidate{{Ref: "y", Title: "周杰倫 Jay Chou【夜曲 Nocturne】-Official Music Video", Author: "JVR Music", DurationMs: 227_000}})
	if !ok || best.Ref != "y" {
		t.Fatalf("got %+v %v", best, ok)
	}
}

func TestMatcherWalksTheOrder(t *testing.T) {
	var calls []string
	m := Matcher{
		Order: []string{"youtube-isrc", "youtube", "soundcloud"},
		Search: func(_ context.Context, source, text string, _ int) ([]Candidate, error) {
			calls = append(calls, source+"|"+text)
			switch len(calls) {
			case 1:
				return nil, errors.New("search failed")
			case 2:
				return []Candidate{{Ref: "nope", Title: "Something else", Author: "x", DurationMs: 213_000}}, nil
			}
			return []Candidate{{Ref: "soundcloud:rick/nggyu", Title: "Never Gonna Give You Up", Author: "Rick Astley", DurationMs: 213_500}}, nil
		},
	}
	best, ok, err := m.Find(context.Background(), song)
	if err != nil || !ok || best.Ref != "soundcloud:rick/nggyu" {
		t.Fatalf("got %+v %v %v", best, ok, err)
	}
	want := []string{`youtube|"GBARL9300135"`, "youtube|Rick Astley Never Gonna Give You Up", "soundcloud|Rick Astley Never Gonna Give You Up"}
	for i := range want {
		if calls[i] != want[i] {
			t.Errorf("call %d = %q, want %q", i, calls[i], want[i])
		}
	}
}

func TestMatcherSkipsISRCWithoutOne(t *testing.T) {
	calls := 0
	m := Matcher{Order: []string{"youtube-isrc"}, Search: func(context.Context, string, string, int) ([]Candidate, error) {
		calls++
		return nil, nil
	}}
	if _, ok, _ := m.Find(context.Background(), Song{Title: "x"}); ok || calls != 0 {
		t.Fatalf("ok=%v calls=%d", ok, calls)
	}
}
