// Package ytdlp runs yt-dlp. It is one of the two packages allowed to start
// processes (see internal/archtest). Targets are always canonical URLs built
// by internal/sources, never text a user typed, and are passed after "--"
// so they can never be read as options.
package ytdlp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
)

// FormatSelector prefers audio-only formats. Livestreams only publish
// muxed HLS variants, so it falls back to a small video rendition (ffmpeg
// drops the video) rather than a 1080p one.
const FormatSelector = "bestaudio[acodec=opus]/bestaudio/best[height<=480]/best"

// Media is one playable item as yt-dlp describes it.
type Media struct {
	ID         string
	Extractor  string
	Title      string
	Author     string
	PageURL    string
	ArtworkURL string
	DurationMs int64
	IsLive     bool
	// Direct media URL (a file or an HLS manifest), already deciphered.
	// Short-lived: YouTube's expire after about 6 hours.
	StreamURL string
	Headers   map[string]string
}

// Result is what one resolve returns: one item, or a playlist's items.
type Result struct {
	Items        []Media
	PlaylistName string
}

var (
	ErrNotFound = errors.New("ytdlp: nothing found")
	ErrBotCheck = errors.New("ytdlp: blocked by a bot check")
)

// Client runs yt-dlp with a concurrency limit shared by every caller.
type Client struct {
	Path string
	// Extra arguments for every call, e.g. --cookies or --js-runtimes.
	ExtraArgs []string
	// FirstTryArgs are added to a single item's resolve or download first;
	// if that call fails it runs again without them.
	FirstTryArgs []string
	slots        chan struct{}
}

// YouTubeFirstTry asks YouTube's VisionOS client only. Its media URLs take
// range requests at full speed and it needs no JavaScript challenge, so a
// lookup takes about 1.8 s. With every default client, yt-dlp also solved
// the TV client's challenge (about 3 s with Node, 10 s with QuickJS) and
// then preferred the TV client's URLs, which YouTube refused with 403.
// Whatever it can't play (livestreams, for one) falls back to the defaults.
var YouTubeFirstTry = []string{"--extractor-args", "youtube:player_client=visionos"}

func NewClient(path string, extraArgs []string, concurrency int) *Client {
	return &Client{Path: path, ExtraArgs: extraArgs, FirstTryArgs: YouTubeFirstTry, slots: make(chan struct{}, concurrency)}
}

// ResolveArgs builds the arguments for a metadata dump of target.
// flat lists a playlist's entries without resolving each one.
func ResolveArgs(target string, playlistLimit int, flat bool, extra []string) []string {
	args := []string{"--ignore-config", "--no-warnings", "--dump-single-json", "--format", FormatSelector}
	if playlistLimit > 0 {
		args = append(args, "--yes-playlist", "--playlist-items", fmt.Sprintf("1:%d", playlistLimit))
	} else {
		args = append(args, "--no-playlist")
	}
	if flat {
		args = append(args, "--flat-playlist")
	}
	args = append(args, extra...)
	return append(args, "--", target)
}

func (c *Client) acquire(ctx context.Context) error {
	select {
	case c.slots <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (c *Client) release() { <-c.slots }

func (c *Client) run(ctx context.Context, args []string) ([]byte, error) {
	if err := c.acquire(ctx); err != nil {
		return nil, err
	}
	defer c.release()
	var stdout, stderr bytes.Buffer
	cmd := exec.CommandContext(ctx, c.Path, args...)
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, classify(stderr.String(), err)
	}
	return stdout.Bytes(), nil
}

func classify(stderr string, err error) error {
	lower := strings.ToLower(stderr)
	switch {
	case strings.Contains(lower, "confirm you") && strings.Contains(lower, "bot"):
		return fmt.Errorf("%w: %s", ErrBotCheck, lastLine(stderr))
	case strings.Contains(lower, "unavailable"), strings.Contains(lower, "not found"), strings.Contains(lower, "404"), strings.Contains(lower, "private video"):
		return fmt.Errorf("%w: %s", ErrNotFound, lastLine(stderr))
	}
	return fmt.Errorf("ytdlp: %v: %s", err, lastLine(stderr))
}

func lastLine(text string) string {
	lines := strings.Split(strings.TrimSpace(text), "\n")
	return lines[len(lines)-1]
}

// Resolve dumps target (a canonical URL) with its stream URL. flat lists a
// playlist's entries without extracting each (each is resolved when it
// plays; a YouTube mix of 100 full extractions runs past the timeout).
func (c *Client) Resolve(ctx context.Context, target string, playlistLimit int, flat bool) (Result, error) {
	var out []byte
	err := c.withFirstTry(ctx, playlistLimit == 0, func(extra []string) (err error) {
		out, err = c.run(ctx, ResolveArgs(target, playlistLimit, flat, extra))
		return err
	})
	if err != nil {
		return Result{}, err
	}
	return ParseOutput(out)
}

// Search runs a yt-dlp search prefix ("ytsearch", "scsearch") without
// resolving stream URLs, which is cheap enough for autoqueue and matching.
func (c *Client) Search(ctx context.Context, prefix, text string, limit int) ([]Media, error) {
	target := fmt.Sprintf("%s%d:%s", prefix, limit, text)
	out, err := c.run(ctx, ResolveArgs(target, limit, true, c.ExtraArgs))
	if err != nil {
		return nil, err
	}
	result, err := ParseOutput(out)
	if errors.Is(err, ErrNotFound) {
		return nil, nil
	}
	return result.Items, err
}

// DownloadFormat is FormatSelector without the video fallbacks: a cached
// file is only worth keeping when it is audio.
const DownloadFormat = "bestaudio[acodec=opus]/bestaudio"

// DownloadArgs builds the arguments that save target's audio to dest
// exactly (no extension added, no .part file).
func DownloadArgs(target, dest string, maxBytes int64, extra []string) []string {
	args := []string{"--ignore-config", "--no-warnings", "--no-playlist", "--no-progress",
		"--format", DownloadFormat, "--no-part", "--no-mtime",
		"--max-filesize", strconv.FormatInt(maxBytes, 10), "--output", dest}
	args = append(args, extra...)
	return append(args, "--", target)
}

// Download saves target's audio to dest.
func (c *Client) Download(ctx context.Context, target, dest string, maxBytes int64) error {
	return c.withFirstTry(ctx, true, func(extra []string) error {
		_, err := c.run(ctx, DownloadArgs(target, dest, maxBytes, extra))
		return err
	})
}

// withFirstTry calls call with ExtraArgs plus FirstTryArgs (when single and
// there are any), then once more with ExtraArgs alone if that failed.
func (c *Client) withFirstTry(ctx context.Context, single bool, call func(extra []string) error) error {
	if single && len(c.FirstTryArgs) > 0 {
		extra := append(append([]string{}, c.ExtraArgs...), c.FirstTryArgs...)
		if err := call(extra); err == nil || ctx.Err() != nil {
			return err
		}
	}
	return call(c.ExtraArgs)
}

type rawFormat struct {
	URL         string            `json:"url"`
	HTTPHeaders map[string]string `json:"http_headers"`
}

type rawEntry struct {
	Type        string  `json:"_type"`
	ID          string  `json:"id"`
	Title       string  `json:"title"`
	Extractor   string  `json:"extractor_key"`
	IEKey       string  `json:"ie_key"`
	Uploader    *string `json:"uploader"`
	Channel     *string `json:"channel"`
	Artist      *string `json:"artist"`
	WebpageURL  *string `json:"webpage_url"`
	OriginalURL *string `json:"original_url"`
	URL         *string `json:"url"`
	Thumbnail   *string `json:"thumbnail"`
	Thumbnails  []struct {
		URL string `json:"url"`
	} `json:"thumbnails"`
	Duration         *float64          `json:"duration"`
	IsLive           *bool             `json:"is_live"`
	LiveStatus       *string           `json:"live_status"`
	HTTPHeaders      map[string]string `json:"http_headers"`
	RequestedFormats []rawFormat       `json:"requested_formats"`
	Entries          []rawEntry        `json:"entries"`
}

func deref(values ...*string) string {
	for _, value := range values {
		if value != nil && *value != "" {
			return *value
		}
	}
	return ""
}

// ParseOutput reads yt-dlp's --dump-single-json output: a single item, a
// search result or a playlist.
func ParseOutput(raw []byte) (Result, error) {
	var root rawEntry
	if err := json.Unmarshal(raw, &root); err != nil {
		return Result{}, fmt.Errorf("ytdlp: unreadable output: %w", err)
	}
	if root.Type == "playlist" {
		result := Result{PlaylistName: root.Title}
		for _, entry := range root.Entries {
			if entry.ID == "" {
				continue
			}
			result.Items = append(result.Items, toMedia(entry))
		}
		if len(result.Items) == 0 {
			return Result{}, ErrNotFound
		}
		if strings.Contains(root.Extractor, "Search") {
			result.PlaylistName = ""
		}
		return result, nil
	}
	if root.ID == "" {
		return Result{}, ErrNotFound
	}
	return Result{Items: []Media{toMedia(root)}}, nil
}

func toMedia(entry rawEntry) Media {
	media := Media{
		ID:        entry.ID,
		Extractor: strings.ToLower(firstNonEmpty(entry.Extractor, entry.IEKey)),
		Title:     entry.Title,
		Author:    firstNonEmpty(deref(entry.Artist, entry.Uploader, entry.Channel), "Unknown artist"),
		PageURL:   deref(entry.WebpageURL, entry.OriginalURL),
		IsLive:    (entry.IsLive != nil && *entry.IsLive) || deref(entry.LiveStatus) == "is_live",
		Headers:   map[string]string{},
	}
	media.ArtworkURL = deref(entry.Thumbnail)
	if media.ArtworkURL == "" && len(entry.Thumbnails) > 0 {
		media.ArtworkURL = entry.Thumbnails[len(entry.Thumbnails)-1].URL
	}
	if entry.Duration != nil && !media.IsLive {
		media.DurationMs = int64(*entry.Duration * 1000)
	}
	// A flat playlist entry's "url" is its page, not media.
	if entry.Type == "url" {
		if media.PageURL == "" {
			media.PageURL = deref(entry.URL)
		}
		return media
	}
	if entry.URL != nil && *entry.URL != "" {
		media.StreamURL = *entry.URL
		if entry.HTTPHeaders != nil {
			media.Headers = entry.HTTPHeaders
		}
	} else if len(entry.RequestedFormats) > 0 {
		media.StreamURL = entry.RequestedFormats[0].URL
		if entry.RequestedFormats[0].HTTPHeaders != nil {
			media.Headers = entry.RequestedFormats[0].HTTPHeaders
		}
	}
	return media
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

// CheckInstalled fails when the yt-dlp binary can't be found.
func CheckInstalled(path string) error {
	if _, err := exec.LookPath(path); err != nil {
		return fmt.Errorf("yt-dlp not found at %q: %w", path, err)
	}
	return nil
}
