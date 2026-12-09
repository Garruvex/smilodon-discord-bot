// Package match finds a playable copy of a song that a metadata-only
// service (Spotify, later KKBOX) described. Scoring is a pure function so
// it can be tested against recorded search results.
package match

import (
	"context"
	"regexp"
	"strings"
	"unicode"

	"github.com/Garruvex/smilodon-discord-bot/media/internal/sources"
	"github.com/Garruvex/smilodon-discord-bot/media/internal/textclean"
)

// Candidate is one search result.
type Candidate struct {
	Ref        string
	Title      string
	Author     string
	DurationMs int64
}

// Song is what is being looked for.
type Song = sources.SongInfo

var (
	nonWord       = regexp.MustCompile(`[^\p{L}\p{N}]+`)
	versionMarker = regexp.MustCompile(`(?i)\b(live|remix|acoustic|instrumental|karaoke|cover|sped ?up|slowed|nightcore|8d|reverb|piano version|lofi|lo-fi)\b`)
	officialAudio = regexp.MustCompile(`(?i)\b(official (audio|lyric video)|provided to youtube|audio)\b`)
	musicVideo    = regexp.MustCompile(`(?i)\b(official (music )?video|mv)\b`)
	// Edition suffixes Spotify adds to a title ("Back In The U.S.S.R. -
	// Remastered 2009") that uploads of the same recording rarely carry.
	// Live, remix, acoustic and the like are not here: those are different
	// recordings.
	editionSuffix = regexp.MustCompile(`(?i)\s+(-\s+|[(\[])((\d{4}\s+)?(digital(ly)?\s+)?remaster(ed)?(\s+(\d{4}|version|edition))*|(\d{4}\s+)?(mono|stereo)(\s+(version|mix))?|(single|album|original)\s+version)[)\]]?$`)
)

// plainTitle is a song's title without edition suffixes.
func plainTitle(title string) string {
	for {
		trimmed := editionSuffix.ReplaceAllString(title, "")
		if trimmed == title || strings.TrimSpace(trimmed) == "" {
			return title
		}
		title = trimmed
	}
}

func normalize(value string) string {
	return strings.TrimSpace(nonWord.ReplaceAllString(strings.ToLower(value), " "))
}

func containsWords(haystack, needle string) bool {
	if needle == "" {
		return false
	}
	h, n := " "+haystack+" ", " "+needle+" "
	if strings.Contains(h, n) {
		return true
	}
	// CJK titles have no spaces between words.
	for _, r := range needle {
		if unicode.Is(unicode.Han, r) || unicode.Is(unicode.Hiragana, r) || unicode.Is(unicode.Katakana, r) || unicode.Is(unicode.Hangul, r) {
			return strings.Contains(haystack, needle)
		}
	}
	return false
}

// MinimumScore is the lowest score Best accepts.
const MinimumScore = 60

// Score rates how likely candidate is the song: below MinimumScore it is
// rejected. A negative result means it is ruled out (wrong length, a
// cover, a live version the song isn't).
func Score(song Song, candidate Candidate) int {
	if song.DurationMs > 0 && candidate.DurationMs > 0 {
		diff := song.DurationMs - candidate.DurationMs
		if diff < 0 {
			diff = -diff
		}
		tolerance := max(int64(5000), song.DurationMs/20)
		if diff > tolerance {
			return -1
		}
	}
	wantTitle := normalize(textclean.CleanTrackTitle(plainTitle(song.Title)))
	gotTitle := normalize(textclean.CleanTrackTitle(candidate.Title))
	if !containsWords(gotTitle, wantTitle) {
		return -1
	}
	if versionMarker.MatchString(candidate.Title) && !versionMarker.MatchString(song.Title) {
		return -1
	}
	score := 50
	if gotTitle == wantTitle {
		score += 10
	}
	author := normalize(textclean.CleanArtistName(candidate.Author))
	for _, artist := range song.Artists {
		a := normalize(artist)
		if a != "" && (containsWords(author, a) || containsWords(gotTitle, a)) {
			score += 25
			break
		}
	}
	if song.DurationMs > 0 && candidate.DurationMs > 0 {
		diff := song.DurationMs - candidate.DurationMs
		if diff < 0 {
			diff = -diff
		}
		if diff <= 2000 {
			score += 10
		}
	}
	// Prefer the plain recording: "Artist - Topic" uploads and official
	// audio over music videos, which often have intros and skits.
	switch {
	case strings.HasSuffix(strings.ToLower(strings.TrimSpace(candidate.Author)), "- topic"), officialAudio.MatchString(candidate.Title):
		score += 10
	case musicVideo.MatchString(candidate.Title):
		score -= 5
	}
	return score
}

// Best returns the highest-scoring candidate at or above MinimumScore.
// Earlier candidates win ties, keeping the search engine's ranking.
func Best(song Song, candidates []Candidate) (Candidate, bool) {
	best, bestScore := Candidate{}, MinimumScore-1
	for _, c := range candidates {
		if s := Score(song, c); s > bestScore {
			best, bestScore = c, s
		}
	}
	return best, bestScore >= MinimumScore
}

// Searcher runs one search on a playable source.
type Searcher func(ctx context.Context, source, text string, limit int) ([]Candidate, error)

// Matcher walks MUSIC_MATCH_ORDER.
type Matcher struct {
	Order  []string // e.g. youtube-isrc, youtube, soundcloud
	Search Searcher
}

// Queries returns the search text for one step of the match order, or ""
// when the step can't be tried for this song.
func Queries(step string, song Song) (source, text string) {
	source = strings.TrimSuffix(step, "-isrc")
	if source != step {
		if song.ISRC == "" {
			return source, ""
		}
		return source, `"` + song.ISRC + `"`
	}
	artist := ""
	if len(song.Artists) > 0 {
		artist = song.Artists[0]
	}
	return source, strings.TrimSpace(artist + " " + plainTitle(song.Title))
}

// Find returns the ref of the best playable copy, or false when no step
// found one it trusts. Search errors on one step don't stop later steps;
// the last one is returned only when nothing matched.
func (m *Matcher) Find(ctx context.Context, song Song) (Candidate, bool, error) {
	var lastErr error
	for _, step := range m.Order {
		source, text := Queries(step, song)
		if text == "" {
			continue
		}
		candidates, err := m.Search(ctx, source, text, 5)
		if err != nil {
			if ctx.Err() != nil {
				return Candidate{}, false, ctx.Err()
			}
			lastErr = err
			continue
		}
		if best, ok := Best(song, candidates); ok {
			return best, true, nil
		}
	}
	return Candidate{}, false, lastErr
}
