package sources

import (
	"net/url"
	"path"
	"regexp"
	"strings"
)

// site is a PlayableSource described by data: which hosts it owns, how a
// link becomes an ID, and how an ID becomes the URL yt-dlp is given.
type site struct {
	id           string
	hosts        []string
	idPattern    *regexp.Regexp
	listPattern  *regexp.Regexp // nil: no playlists
	accept       func(u *url.URL) (id string, playlist bool, ok bool)
	urlFor       func(id string, playlist bool) string
	searchPrefix string
	cacheable    bool
	flatLists    bool
}

func (s *site) ID() string      { return s.id }
func (s *site) Cacheable() bool { return s.cacheable }

func (s *site) FlatPlaylists() bool { return s.flatLists }

func (s *site) ValidID(id string) bool {
	return s.idPattern.MatchString(id) || (s.listPattern != nil && s.listPattern.MatchString(id))
}

func (s *site) URLFor(id string, playlist bool) string { return s.urlFor(id, playlist) }

func (s *site) Accepts(u *url.URL) (Target, bool) {
	if u.Scheme != "https" && u.Scheme != "http" {
		return Target{}, false
	}
	owned := false
	for _, h := range s.hosts {
		if HostIs(u.Hostname(), h) {
			owned = true
			break
		}
	}
	if !owned {
		return Target{}, false
	}
	id, playlist, ok := s.accept(u)
	if !ok {
		return Target{}, false
	}
	pattern := s.idPattern
	if playlist {
		pattern = s.listPattern
	}
	if pattern == nil || !pattern.MatchString(id) {
		return Target{}, false
	}
	return Target{Source: s.id, ID: id, Playlist: playlist}, true
}

type searchSite struct{ *site }

func (s searchSite) SearchPrefix() string { return s.searchPrefix }

func wrap(s *site) PlayableSource {
	if s.searchPrefix != "" {
		return searchSite{s}
	}
	return s
}

func segments(u *url.URL) []string {
	var out []string
	for _, part := range strings.Split(u.EscapedPath(), "/") {
		if part != "" {
			out = append(out, part)
		}
	}
	return out
}

var (
	youtubeID   = regexp.MustCompile(`^[A-Za-z0-9_-]{11}$`)
	youtubeList = regexp.MustCompile(`^(?:PL|OL|UU|LL|FL|RD|OLAK5uy_)[A-Za-z0-9_-]{8,72}$`)
	slugPath    = regexp.MustCompile(`^[A-Za-z0-9_-]{1,100}(?:/[A-Za-z0-9_.-]{1,200}){1,2}$`)
	bilibiliID  = regexp.MustCompile(`^(?:BV[0-9A-Za-z]{10}|av[0-9]{1,12})(?:\?p=[0-9]{1,4})?$`)
	twitchID    = regexp.MustCompile(`^(?:[A-Za-z0-9_]{3,25}|videos/[0-9]{1,15})$`)
	numericID   = regexp.MustCompile(`^[0-9]{1,15}$`)
	bandcampID  = regexp.MustCompile(`^[a-z0-9-]{1,63}/(?:track|album)/[A-Za-z0-9_-]{1,200}$`)
	nicoID      = regexp.MustCompile(`^(?:sm|nm|so)[0-9]{1,12}$`)
	discordID   = regexp.MustCompile(`^attachments/[0-9]{1,20}/[0-9]{1,20}/[A-Za-z0-9._-]{1,200}\?ex=[0-9a-f]{1,16}&is=[0-9a-f]{1,16}&hm=[0-9a-f]{16,128}$`)
)

// Sites returns every playable source this build knows. MUSIC_SOURCES picks
// which are enabled.
func Sites() []PlayableSource {
	return []PlayableSource{
		wrap(&site{
			id: "youtube", hosts: []string{"youtube.com", "youtu.be"},
			idPattern: youtubeID, listPattern: youtubeList, searchPrefix: "ytsearch", cacheable: true, flatLists: true,
			accept: func(u *url.URL) (string, bool, bool) {
				parts := segments(u)
				query := u.Query()
				if HostIs(u.Hostname(), "youtu.be") {
					if len(parts) == 1 {
						return parts[0], false, true
					}
					return "", false, false
				}
				switch {
				case len(parts) == 1 && parts[0] == "watch" && query.Get("v") != "":
					return query.Get("v"), false, true
				case len(parts) == 1 && parts[0] == "playlist" && query.Get("list") != "":
					return query.Get("list"), true, true
				case len(parts) == 2 && (parts[0] == "shorts" || parts[0] == "live" || parts[0] == "embed"):
					return parts[1], false, true
				}
				return "", false, false
			},
			urlFor: func(id string, playlist bool) string {
				if playlist {
					// A mix (RD + its seed video) isn't viewable as
					// playlist?list=; YouTube only serves it from the watch page.
					if seed, ok := strings.CutPrefix(id, "RD"); ok && youtubeID.MatchString(seed) {
						return "https://www.youtube.com/watch?v=" + seed + "&list=" + id
					}
					return "https://www.youtube.com/playlist?list=" + id
				}
				return "https://www.youtube.com/watch?v=" + id
			},
		}),
		wrap(&site{
			id: "soundcloud", hosts: []string{"soundcloud.com"},
			idPattern: slugPath, listPattern: regexp.MustCompile(`^[A-Za-z0-9_-]{1,100}/sets/[A-Za-z0-9_.-]{1,200}$`),
			searchPrefix: "scsearch", cacheable: true,
			accept: func(u *url.URL) (string, bool, bool) {
				host := strings.ToLower(u.Hostname())
				if host != "soundcloud.com" && host != "www.soundcloud.com" && host != "m.soundcloud.com" {
					// on.soundcloud.com short links redirect without yt-dlp
					// re-checking the list; refused like b23.tv.
					return "", false, false
				}
				parts := segments(u)
				if len(parts) == 3 && parts[1] == "sets" {
					return strings.Join(parts, "/"), true, true
				}
				if len(parts) == 2 {
					return strings.Join(parts, "/"), false, true
				}
				return "", false, false
			},
			urlFor: func(id string, _ bool) string { return "https://soundcloud.com/" + id },
		}),
		wrap(&site{
			id: "bilibili", hosts: []string{"bilibili.com"},
			idPattern: bilibiliID, cacheable: true,
			accept: func(u *url.URL) (string, bool, bool) {
				parts := segments(u)
				if len(parts) == 2 && parts[0] == "video" {
					if p := u.Query().Get("p"); p != "" && p != "1" {
						return parts[1] + "?p=" + p, false, true
					}
					return parts[1], false, true
				}
				return "", false, false
			},
			urlFor: func(id string, _ bool) string { return "https://www.bilibili.com/video/" + id },
		}),
		wrap(&site{
			id: "mixcloud", hosts: []string{"mixcloud.com"},
			idPattern: regexp.MustCompile(`^[A-Za-z0-9_-]{1,100}/[A-Za-z0-9_.-]{1,200}$`), cacheable: false,
			accept: func(u *url.URL) (string, bool, bool) {
				parts := segments(u)
				if len(parts) == 2 {
					return strings.Join(parts, "/"), false, true
				}
				return "", false, false
			},
			urlFor: func(id string, _ bool) string { return "https://www.mixcloud.com/" + id + "/" },
		}),
		wrap(&site{
			id: "bandcamp", hosts: []string{"bandcamp.com"},
			idPattern: bandcampID, cacheable: true,
			accept: func(u *url.URL) (string, bool, bool) {
				host := strings.ToLower(u.Hostname())
				artist := strings.TrimSuffix(host, ".bandcamp.com")
				parts := segments(u)
				if artist == host || strings.Contains(artist, ".") || len(parts) != 2 || parts[0] != "track" {
					return "", false, false
				}
				return artist + "/track/" + parts[1], false, true
			},
			urlFor: func(id string, _ bool) string {
				artist, rest, _ := strings.Cut(id, "/")
				return "https://" + artist + ".bandcamp.com/" + rest
			},
		}),
		wrap(&site{
			id: "twitch", hosts: []string{"twitch.tv"},
			idPattern: twitchID, cacheable: false,
			accept: func(u *url.URL) (string, bool, bool) {
				parts := segments(u)
				switch {
				case len(parts) == 1:
					return parts[0], false, true
				case len(parts) == 2 && parts[0] == "videos":
					return "videos/" + parts[1], false, true
				}
				return "", false, false
			},
			urlFor: func(id string, _ bool) string { return "https://www.twitch.tv/" + id },
		}),
		wrap(&site{
			id: "vimeo", hosts: []string{"vimeo.com"},
			idPattern: numericID, cacheable: true,
			accept: func(u *url.URL) (string, bool, bool) {
				parts := segments(u)
				if len(parts) == 1 {
					return parts[0], false, true
				}
				return "", false, false
			},
			urlFor: func(id string, _ bool) string { return "https://vimeo.com/" + id },
		}),
		wrap(&site{
			id: "niconico", hosts: []string{"nicovideo.jp"},
			idPattern: nicoID, cacheable: true,
			accept: func(u *url.URL) (string, bool, bool) {
				parts := segments(u)
				if len(parts) == 2 && parts[0] == "watch" {
					return parts[1], false, true
				}
				return "", false, false
			},
			urlFor: func(id string, _ bool) string { return "https://www.nicovideo.jp/watch/" + id },
		}),
		wrap(&site{
			id: "discord", hosts: []string{"cdn.discordapp.com", "media.discordapp.net"},
			idPattern: discordID, cacheable: false,
			accept: func(u *url.URL) (string, bool, bool) {
				host := strings.ToLower(u.Hostname())
				if u.Scheme != "https" || (host != "cdn.discordapp.com" && host != "media.discordapp.net") {
					return "", false, false
				}
				parts := segments(u)
				if len(parts) != 4 || parts[0] != "attachments" {
					return "", false, false
				}
				q := u.Query()
				id := path.Join(parts...) + "?ex=" + q.Get("ex") + "&is=" + q.Get("is") + "&hm=" + q.Get("hm")
				return id, false, true
			},
			urlFor: func(id string, _ bool) string { return "https://cdn.discordapp.com/" + id },
		}),
	}
}
