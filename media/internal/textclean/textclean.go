// Package textclean ports the bot's title and artist cleaning
// (src/domain/music/track-title.ts and artist-name.ts) so the matcher
// compares the same normalised strings the bot's lyrics lookup uses. Both
// implementations run the cases in media/testdata/cleaning; change them
// together.
package textclean

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// JavaScript's \s is Unicode-aware; Go's is ASCII-only, so spell it out.
const ws = `[\t\n\v\f\r \x{00A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]`

const suffixWords = `(?:(?:music` + ws + `+)?video|mv|audio|lyrics?(?:` + ws + `+video)?|visuali[sz]er)`

var (
	metadataSuffix   = regexp.MustCompile(`(?i)` + ws + `*[\[(【](?:official` + ws + `+)?(?:(?:music` + ws + `+)?video(?:` + ws + `+clip)?|mv|audio|lyrics?|lyric` + ws + `+video|visuali[sz]er)[\])】]`)
	trailingMetadata = regexp.MustCompile(`(?i)` + ws + `*[-–—|]` + ws + `*(?:official` + ws + `+)?` + suffixWords + ws + `*$`)
	// Go's RE2 has no lookbehind; postBracketTail is tried at each position
	// right after a closing bracket instead (see stripPostBracket).
	postBracketTail = regexp.MustCompile(`(?i)^` + ws + `*(?:official` + ws + `+)?` + suffixWords + ws + `*$`)

	topicSuffix    = regexp.MustCompile(`(?i)` + ws + `*-` + ws + `*Topic$`)
	vevoSuffix     = regexp.MustCompile(`(?i)VEVO$`)
	officialSuffix = regexp.MustCompile(`(?i)` + ws + `+Official$`)
)

const closingBrackets = "】》〗〉」』〕］]）)｣｝}⟧⟩"

func isJSSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0x00A0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
		return true
	}
	return r >= 0x2000 && r <= 0x200A
}

func trim(value string) string { return strings.TrimFunc(value, isJSSpace) }

// stripPostBracket removes a metadata tail glued to a closing bracket
// ("【夜曲】Official MV"), choosing the leftmost position like the
// JavaScript lookbehind does.
func stripPostBracket(value string) string {
	for index, r := range value {
		if !strings.ContainsRune(closingBrackets, r) {
			continue
		}
		after := index + utf8.RuneLen(r)
		if postBracketTail.MatchString(value[after:]) {
			return value[:after]
		}
	}
	return value
}

// CleanTrackTitle strips "(Official Video)"-style suffixes.
func CleanTrackTitle(value string) string {
	cleaned := trim(metadataSuffix.ReplaceAllString(value, " "))
	if loc := trailingMetadata.FindStringIndex(cleaned); loc != nil {
		cleaned = cleaned[:loc[0]] + cleaned[loc[1]:]
	}
	return trim(stripPostBracket(cleaned))
}

// CleanArtistName strips channel decorations ("Artist - Topic", "ArtistVEVO").
func CleanArtistName(author string) string {
	cleaned := topicSuffix.ReplaceAllString(author, "")
	cleaned = vevoSuffix.ReplaceAllString(cleaned, "")
	cleaned = officialSuffix.ReplaceAllString(cleaned, "")
	return trim(cleaned)
}
