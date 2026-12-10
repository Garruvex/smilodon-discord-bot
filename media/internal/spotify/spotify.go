// Package spotify is a metadata-only source: it reads song information
// (title, artists, length, ISRC, artwork) from the Spotify Web API so the
// matcher can find a playable copy elsewhere. It never touches Spotify's
// audio.
package spotify

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/Garruvex/smilodon-discord-bot/media/internal/sources"
)

var idPattern = regexp.MustCompile(`^[A-Za-z0-9]{22}$`)

// ErrRateLimited means Spotify asked us to slow down.
var ErrRateLimited = errors.New("spotify: rate limited")

// Client talks to the Spotify Web API with app (client-credentials) auth.
type Client struct {
	ClientID     string
	ClientSecret string
	Market       string
	HTTP         *http.Client
	// Overridable for tests.
	AccountsURL string
	APIURL      string

	mu      sync.Mutex
	token   string
	expires time.Time
}

// New returns a client for the given app credentials.
func New(clientID, clientSecret, market string) (*Client, error) {
	if clientID == "" || clientSecret == "" {
		return nil, errors.New("spotify is enabled in MUSIC_SOURCES but SPOTIFY_CLIENT_ID or SPOTIFY_CLIENT_SECRET is missing")
	}
	return &Client{
		ClientID: clientID, ClientSecret: clientSecret, Market: market,
		HTTP:        &http.Client{Timeout: 10 * time.Second},
		AccountsURL: "https://accounts.spotify.com", APIURL: "https://api.spotify.com",
	}, nil
}

// ID implements sources.MetadataSource.
func (c *Client) ID() string { return "spotify" }

// parse returns the kind ("track", "album", "playlist") and ID of an
// open.spotify.com link.
func parse(u *url.URL) (kind, id string, ok bool) {
	if u.Scheme != "https" || !strings.EqualFold(u.Hostname(), "open.spotify.com") {
		return "", "", false
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) == 3 && strings.HasPrefix(parts[0], "intl-") {
		parts = parts[1:]
	}
	if len(parts) != 2 || !idPattern.MatchString(parts[1]) {
		return "", "", false
	}
	switch parts[0] {
	case "track", "album", "playlist":
		return parts[0], parts[1], true
	}
	return "", "", false
}

// Accepts implements sources.MetadataSource. spotify.link short links are
// not accepted: following their redirect would fetch a URL we haven't
// checked.
func (c *Client) Accepts(u *url.URL) bool {
	_, _, ok := parse(u)
	return ok
}

func (c *Client) accessToken(ctx context.Context) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.token != "" && time.Now().Before(c.expires) {
		return c.token, nil
	}
	form := url.Values{"grant_type": {"client_credentials"}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.AccountsURL+"/api/token", strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.SetBasicAuth(c.ClientID, c.ClientSecret)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return "", fmt.Errorf("spotify: token request: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("spotify: token request returned %d", resp.StatusCode)
	}
	var body struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&body); err != nil || body.AccessToken == "" {
		return "", errors.New("spotify: unreadable token response")
	}
	c.token = body.AccessToken
	c.expires = time.Now().Add(time.Duration(body.ExpiresIn)*time.Second - time.Minute)
	return c.token, nil
}

func (c *Client) get(ctx context.Context, path string, query url.Values, into any) error {
	token, err := c.accessToken(ctx)
	if err != nil {
		return err
	}
	if query == nil {
		query = url.Values{}
	}
	if c.Market != "" {
		query.Set("market", c.Market)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.APIURL+path+"?"+query.Encode(), nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return fmt.Errorf("spotify: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	switch {
	case resp.StatusCode == http.StatusTooManyRequests:
		return ErrRateLimited
	case resp.StatusCode == http.StatusUnauthorized:
		c.mu.Lock()
		c.token = ""
		c.mu.Unlock()
		return errors.New("spotify: token rejected")
	case resp.StatusCode == http.StatusNotFound, resp.StatusCode == http.StatusBadRequest:
		return errNotFound
	case resp.StatusCode != http.StatusOK:
		return fmt.Errorf("spotify: %s returned %d", strings.SplitN(path, "/", 4)[2], resp.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(into)
}

var errNotFound = fmt.Errorf("spotify: %w", sources.ErrNotFound)

type apiImage struct {
	URL string `json:"url"`
}

type apiTrack struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	DurationMs  int64  `json:"duration_ms"`
	IsLocal     bool   `json:"is_local"`
	IsPlayable  *bool  `json:"is_playable"`
	ExternalIDs struct {
		ISRC string `json:"isrc"`
	} `json:"external_ids"`
	Artists []struct {
		Name string `json:"name"`
	} `json:"artists"`
	Album *struct {
		Images []apiImage `json:"images"`
	} `json:"album"`
}

func (t apiTrack) song(albumArt string) (sources.SongInfo, bool) {
	if t.ID == "" || t.IsLocal || t.Name == "" {
		return sources.SongInfo{}, false
	}
	song := sources.SongInfo{
		ID: t.ID, Title: t.Name, DurationMs: t.DurationMs, ISRC: t.ExternalIDs.ISRC,
		ArtworkURL: albumArt, PageURL: "https://open.spotify.com/track/" + t.ID,
	}
	for _, a := range t.Artists {
		if a.Name != "" {
			song.Artists = append(song.Artists, a.Name)
		}
	}
	if t.Album != nil && len(t.Album.Images) > 0 {
		song.ArtworkURL = t.Album.Images[0].URL
	}
	return song, true
}

// Lookup implements sources.MetadataSource.
func (c *Client) Lookup(ctx context.Context, u *url.URL, limit int) ([]sources.SongInfo, string, error) {
	kind, id, ok := parse(u)
	if !ok {
		return nil, "", errNotFound
	}
	switch kind {
	case "track":
		var track apiTrack
		if err := c.get(ctx, "/v1/tracks/"+id, nil, &track); err != nil {
			return nil, "", err
		}
		song, ok := track.song("")
		if !ok {
			return nil, "", errNotFound
		}
		return []sources.SongInfo{song}, "", nil
	case "album":
		var album struct {
			Name   string     `json:"name"`
			Images []apiImage `json:"images"`
			Tracks struct {
				Items []apiTrack `json:"items"`
				Next  *string    `json:"next"`
			} `json:"tracks"`
		}
		if err := c.get(ctx, "/v1/albums/"+id, nil, &album); err != nil {
			return nil, "", err
		}
		art := ""
		if len(album.Images) > 0 {
			art = album.Images[0].URL
		}
		var songs []sources.SongInfo
		items, next := album.Tracks.Items, album.Tracks.Next
		// The album object carries the first 50 tracks; page through the
		// rest.
		for offset := len(items); ; offset += 50 {
			for _, t := range items {
				if song, ok := t.song(art); ok && len(songs) < limit {
					songs = append(songs, song)
				}
			}
			if next == nil || len(items) == 0 || len(songs) >= limit {
				break
			}
			var page struct {
				Items []apiTrack `json:"items"`
				Next  *string    `json:"next"`
			}
			if err := c.get(ctx, "/v1/albums/"+id+"/tracks", url.Values{"limit": {"50"}, "offset": {fmt.Sprint(offset)}}, &page); err != nil {
				return nil, "", err
			}
			items, next = page.Items, page.Next
		}
		return songs, album.Name, nil
	default:
		return c.playlist(ctx, id, limit)
	}
}

func (c *Client) playlist(ctx context.Context, id string, limit int) ([]sources.SongInfo, string, error) {
	var meta struct {
		Name string `json:"name"`
	}
	if err := c.get(ctx, "/v1/playlists/"+id, url.Values{"fields": {"name"}}, &meta); err != nil {
		return nil, "", err
	}
	var songs []sources.SongInfo
	for offset := 0; len(songs) < limit; offset += 100 {
		var page struct {
			Items []struct {
				Track *apiTrack `json:"track"`
			} `json:"items"`
			Next *string `json:"next"`
		}
		query := url.Values{"limit": {"100"}, "offset": {fmt.Sprint(offset)}, "fields": {"items(track(id,name,duration_ms,is_local,external_ids,artists(name),album(images))),next"}}
		if err := c.get(ctx, "/v1/playlists/"+id+"/tracks", query, &page); err != nil {
			return nil, "", err
		}
		for _, item := range page.Items {
			if item.Track == nil {
				continue
			}
			if song, ok := item.Track.song(""); ok && len(songs) < limit {
				songs = append(songs, song)
			}
		}
		if page.Next == nil || len(page.Items) == 0 {
			break
		}
	}
	return songs, meta.Name, nil
}

// ValidTrackID implements sources.TrackSource.
func (c *Client) ValidTrackID(id string) bool { return idPattern.MatchString(id) }

// Track implements sources.TrackSource.
func (c *Client) Track(ctx context.Context, id string) (sources.SongInfo, error) {
	if !idPattern.MatchString(id) {
		return sources.SongInfo{}, errNotFound
	}
	var track apiTrack
	if err := c.get(ctx, "/v1/tracks/"+id, nil, &track); err != nil {
		return sources.SongInfo{}, err
	}
	song, ok := track.song("")
	if !ok {
		return sources.SongInfo{}, errNotFound
	}
	return song, nil
}

// Search implements sources.MetadataSource.
func (c *Client) Search(ctx context.Context, text string, limit int) ([]sources.SongInfo, error) {
	var body struct {
		Tracks struct {
			Items []apiTrack `json:"items"`
		} `json:"tracks"`
	}
	query := url.Values{"q": {text}, "type": {"track"}, "limit": {fmt.Sprint(limit)}}
	if err := c.get(ctx, "/v1/search", query, &body); err != nil {
		if errors.Is(err, errNotFound) {
			return nil, nil
		}
		return nil, err
	}
	var songs []sources.SongInfo
	for _, t := range body.Tracks.Items {
		if song, ok := t.song(""); ok {
			songs = append(songs, song)
		}
	}
	return songs, nil
}
