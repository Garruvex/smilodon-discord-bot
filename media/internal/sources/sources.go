// Package sources decides what a query is and which source handles it.
//
// Every playable item is identified by a canonical ref ("youtube:<id>"),
// never by a URL a user pasted. A ref is parsed back with the owning
// source's strict ID pattern and turned into a URL the source builds itself,
// so nothing user-supplied reaches yt-dlp as a URL except through that
// rebuild. The allowed sites are exactly the enabled sources' hosts.
package sources

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strings"
)

// Target is a link a playable source accepted.
type Target struct {
	Source   string
	ID       string // validated by the source's ID pattern
	Playlist bool
}

// Ref is the canonical reference for a single playable item.
func (t Target) Ref() string {
	if t.Playlist {
		return t.Source + ":list:" + t.ID
	}
	return t.Source + ":" + t.ID
}

// PlayableSource is a site whose audio is fetched with yt-dlp.
type PlayableSource interface {
	ID() string
	// Accepts reports whether the link belongs to this source and, if so,
	// its canonical target. Unknown path shapes on a known host are refused.
	Accepts(u *url.URL) (Target, bool)
	// URLFor rebuilds the URL yt-dlp is given from a validated ID.
	URLFor(id string, playlist bool) string
	// ValidID reports whether id has this source's ID shape.
	ValidID(id string) bool
	// Cacheable reports whether items are worth buffering whole (long DJ
	// mixes and signed links aren't).
	Cacheable() bool
	// FlatPlaylists reports whether a playlist can be listed without
	// extracting each entry: true where flat entries still carry each
	// item's own page (YouTube), false where they don't (SoundCloud gives
	// API URLs).
	FlatPlaylists() bool
}

// Searcher is a playable source that can search by text.
type Searcher interface {
	PlayableSource
	// SearchPrefix is yt-dlp's search prefix, e.g. "ytsearch".
	SearchPrefix() string
}

// ErrNotFound is what a MetadataSource returns for a link to nothing.
var ErrNotFound = errors.New("not found")

// SongInfo is what a metadata-only service knows about a song.
type SongInfo struct {
	ID         string // the metadata service's own ID, when it has one
	Title      string
	Artists    []string
	DurationMs int64
	ISRC       string
	ArtworkURL string
	PageURL    string
}

// MetadataSource describes songs but provides no audio (Spotify, KKBOX).
type MetadataSource interface {
	ID() string
	Accepts(u *url.URL) bool
	// Lookup returns the songs behind a link and, for a playlist or album,
	// its name.
	Lookup(ctx context.Context, u *url.URL, limit int) (songs []SongInfo, collection string, err error)
	// Search finds songs by text (for MUSIC_SEARCH_ORDER).
	Search(ctx context.Context, text string, limit int) ([]SongInfo, error)
}

// TrackSource is a MetadataSource whose songs have refs of their own
// ("spotify:<id>"). A playlist or album from it is returned at once with
// those refs, and each song is matched to a playable copy only when it is
// about to play.
type TrackSource interface {
	MetadataSource
	ValidTrackID(id string) bool
	// Track looks one song up by ID.
	Track(ctx context.Context, id string) (SongInfo, error)
}

// Kind is what Route decided.
type Kind int

const (
	KindRefused Kind = iota
	KindPlayable
	KindMetadata
	KindSearch
)

// Route is the result of routing one query.
type Route struct {
	Kind     Kind
	Target   Target         // KindPlayable
	Metadata MetadataSource // KindMetadata
	URL      *url.URL       // KindPlayable, KindMetadata
	Text     string         // KindSearch
	// Reason explains a refusal in words a user can act on.
	Reason string
}

// knownMetadataHosts are services that never provide audio. A link to one
// whose MetadataSource isn't enabled gets a specific explanation instead
// of the generic refusal.
var knownMetadataHosts = []string{"spotify.com", "spotify.link", "kkbox.com", "kkbox.fm", "music.apple.com", "deezer.com", "deezer.page.link", "tidal.com"}

// Registry holds the enabled sources.
type Registry struct {
	playable map[string]PlayableSource
	order    []PlayableSource
	metadata []MetadataSource
	search   []string
	match    []string
}

// Config is the registry's startup configuration.
type Config struct {
	Enabled     []string // MUSIC_SOURCES
	SearchOrder []string // MUSIC_SEARCH_ORDER
	MatchOrder  []string // MUSIC_MATCH_ORDER
}

// NewRegistry builds the registry from the available sources, keeping the
// ones Config enables. It fails on any name it can't honour, so a typo in
// the configuration stops startup instead of silently disabling a site.
func NewRegistry(cfg Config, available []PlayableSource, metadata []MetadataSource) (*Registry, error) {
	known := map[string]any{}
	for _, s := range available {
		known[s.ID()] = s
	}
	for _, s := range metadata {
		known[s.ID()] = s
	}
	r := &Registry{playable: map[string]PlayableSource{}}
	seen := map[string]bool{}
	for _, raw := range cfg.Enabled {
		name := strings.TrimSpace(raw)
		if name == "" {
			continue
		}
		if seen[name] {
			return nil, fmt.Errorf("MUSIC_SOURCES lists %q twice", name)
		}
		seen[name] = true
		switch s := known[name].(type) {
		case PlayableSource:
			r.playable[name] = s
			r.order = append(r.order, s)
		case MetadataSource:
			r.metadata = append(r.metadata, s)
		default:
			return nil, fmt.Errorf("MUSIC_SOURCES: unknown source %q", name)
		}
	}
	if len(r.order) == 0 {
		return nil, errors.New("MUSIC_SOURCES enables no playable source")
	}
	for _, name := range cfg.SearchOrder {
		if !r.canSearch(name) {
			return nil, fmt.Errorf("MUSIC_SEARCH_ORDER: %q isn't an enabled source that can search", name)
		}
		r.search = append(r.search, name)
	}
	if len(r.search) == 0 {
		return nil, errors.New("MUSIC_SEARCH_ORDER is empty")
	}
	for _, name := range cfg.MatchOrder {
		base := strings.TrimSuffix(name, "-isrc")
		if _, ok := r.playable[base].(Searcher); !ok {
			return nil, fmt.Errorf("MUSIC_MATCH_ORDER: %q isn't an enabled source that can search", name)
		}
		r.match = append(r.match, name)
	}
	return r, nil
}

func (r *Registry) canSearch(name string) bool {
	if _, ok := r.playable[name].(Searcher); ok {
		return true
	}
	for _, m := range r.metadata {
		if m.ID() == name {
			return true
		}
	}
	return false
}

// SearchOrder is MUSIC_SEARCH_ORDER.
func (r *Registry) SearchOrder() []string { return r.search }

// MatchOrder is MUSIC_MATCH_ORDER.
func (r *Registry) MatchOrder() []string { return r.match }

// Playable returns an enabled playable source by ID.
func (r *Registry) Playable(id string) (PlayableSource, bool) {
	s, ok := r.playable[id]
	return s, ok
}

// Metadata returns an enabled metadata source by ID.
func (r *Registry) Metadata(id string) (MetadataSource, bool) {
	for _, m := range r.metadata {
		if m.ID() == id {
			return m, true
		}
	}
	return nil, false
}

// Route classifies a user query.
func (r *Registry) Route(query string) Route {
	text := strings.TrimSpace(query)
	if text == "" {
		return Route{Kind: KindRefused, Reason: "Type a song name or paste a link."}
	}
	lower := strings.ToLower(text)
	if !strings.HasPrefix(lower, "http://") && !strings.HasPrefix(lower, "https://") {
		return Route{Kind: KindSearch, Text: text}
	}
	u, err := url.Parse(text)
	if err != nil || u.Host == "" || u.User != nil || (u.Port() != "" && u.Port() != "443" && u.Port() != "80") {
		return Route{Kind: KindRefused, Reason: "That link isn't valid."}
	}
	for _, s := range r.order {
		if target, ok := s.Accepts(u); ok {
			return Route{Kind: KindPlayable, Target: target, URL: u}
		}
	}
	for _, m := range r.metadata {
		if m.Accepts(u) {
			return Route{Kind: KindMetadata, Metadata: m, URL: u}
		}
	}
	host := strings.ToLower(u.Hostname())
	for _, h := range knownMetadataHosts {
		if HostIs(host, h) {
			return Route{Kind: KindRefused, Reason: "That service doesn't provide audio, and looking its songs up isn't switched on."}
		}
	}
	return Route{Kind: KindRefused, Reason: "Links from that site can't be played."}
}

// ParseRef validates a canonical ref and returns the source that owns it.
func (r *Registry) ParseRef(ref string) (PlayableSource, Target, error) {
	name, rest, ok := strings.Cut(ref, ":")
	if !ok {
		return nil, Target{}, errors.New("malformed ref")
	}
	playlist := false
	if after, isList := strings.CutPrefix(rest, "list:"); isList {
		playlist, rest = true, after
	}
	s, ok := r.playable[name]
	if !ok || !s.ValidID(rest) {
		return nil, Target{}, errors.New("unknown or invalid ref")
	}
	return s, Target{Source: name, ID: rest, Playlist: playlist}, nil
}

// ParseSongRef validates a ref to a song of a TrackSource
// ("spotify:<id>") and returns that source and the song's ID.
func (r *Registry) ParseSongRef(ref string) (TrackSource, string, bool) {
	name, id, ok := strings.Cut(ref, ":")
	if !ok {
		return nil, "", false
	}
	for _, m := range r.metadata {
		if t, isTracks := m.(TrackSource); isTracks && m.ID() == name && t.ValidTrackID(id) {
			return t, id, true
		}
	}
	return nil, "", false
}

// RefForPage turns a resolved item's page URL back into a ref, through the
// same Accepts rules as a pasted link. Items whose page no enabled source
// accepts (a redirect to another site, say) get no ref and are dropped.
func (r *Registry) RefForPage(pageURL string) (Target, bool) {
	u, err := url.Parse(pageURL)
	if err != nil {
		return Target{}, false
	}
	for _, s := range r.order {
		if target, ok := s.Accepts(u); ok && !target.Playlist {
			return target, true
		}
	}
	return Target{}, false
}

// HostIs reports whether host is domain or a subdomain of it.
func HostIs(host, domain string) bool {
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	return host == domain || strings.HasSuffix(host, "."+domain)
}
