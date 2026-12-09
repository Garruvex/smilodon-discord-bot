package textclean

import (
	"encoding/json"
	"os"
	"testing"
)

type fixtureCase struct {
	In  string `json:"in"`
	Out string `json:"out"`
}

func loadCases(t *testing.T, name string) []fixtureCase {
	t.Helper()
	raw, err := os.ReadFile("../../testdata/cleaning/" + name + ".json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []fixtureCase
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	return cases
}

func TestCleanTrackTitleMatchesTheBot(t *testing.T) {
	for _, c := range loadCases(t, "title") {
		if got := CleanTrackTitle(c.In); got != c.Out {
			t.Errorf("CleanTrackTitle(%q) = %q, want %q", c.In, got, c.Out)
		}
	}
}

func TestCleanArtistNameMatchesTheBot(t *testing.T) {
	for _, c := range loadCases(t, "artist") {
		if got := CleanArtistName(c.In); got != c.Out {
			t.Errorf("CleanArtistName(%q) = %q, want %q", c.In, got, c.Out)
		}
	}
}
