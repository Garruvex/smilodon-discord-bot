// Package transcode runs ffmpeg to turn any input into Ogg Opus, the format
// Discord voice takes as-is. It is one of the two packages allowed to start
// processes (see internal/archtest).
package transcode

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"sort"
	"strings"
	"time"
)

// Input is what ffmpeg reads: a local cache file, a resolved media URL, or
// a Reader (fed to ffmpeg's stdin; see internal/ranged).
type Input struct {
	File    string
	URL     string
	Reader  io.Reader
	Headers map[string]string
	IsLive  bool
	// Local marks URL as the media service's own loopback seek proxy
	// (internal/ranged): plain HTTP and nothing else.
	Local bool
}

// Options are the per-stream settings the bot asks for.
type Options struct {
	StartMs int64
	Volume  int // 100 = unchanged
	Filter  string
}

// Preset is an ffmpeg -af chain and how much faster than real time it plays
// the source (the bot multiplies its position clock by it).
type Preset struct {
	Chain string
	Speed float64
}

// Presets are the filter presets the bot offers (plan §4.5).
var Presets = map[string]Preset{
	"off":       {"", 1},
	"nightcore": {"asetrate=48000*1.25,aresample=48000", 1.25},
	"vaporwave": {"asetrate=48000*0.8,aresample=48000", 0.8},
	"bassboost": {"bass=g=8:f=110:w=0.6", 1},
	"pop":       {"equalizer=f=250:t=q:w=1:g=-2,equalizer=f=1000:t=q:w=1:g=2,equalizer=f=4000:t=q:w=1:g=3", 1},
	"eightD":    {"apulsator=hz=0.125", 1},
	"karaoke":   {"stereotools=mlev=0.015625", 1},
	"vibrato":   {"vibrato=f=4:d=0.5", 1},
	"tremolo":   {"tremolo=f=4:d=0.5", 1},
}

// ErrUnknownFilter is returned for a filter name that isn't a preset.
var ErrUnknownFilter = errors.New("transcode: unknown filter preset")

func headerBlock(headers map[string]string) string {
	keys := make([]string, 0, len(headers))
	for key := range headers {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	var b strings.Builder
	for _, key := range keys {
		// CR/LF in a name or value would let a site inject extra headers.
		clean := func(s string) string { return strings.NewReplacer("\r", "", "\n", "").Replace(s) }
		fmt.Fprintf(&b, "%s: %s\r\n", clean(key), clean(headers[key]))
	}
	return b.String()
}

// Args builds ffmpeg's argument list. Inputs always come after "-i", so
// nothing in them can be read as an option, and the protocol whitelist
// keeps a hostile manifest from making ffmpeg read local files.
func Args(in Input, opts Options) ([]string, error) {
	preset, ok := Presets[opts.Filter]
	if opts.Filter == "" {
		preset, ok = Presets["off"], true
	}
	if !ok {
		return nil, ErrUnknownFilter
	}
	args := []string{"-hide_banner", "-loglevel", "error", "-nostdin"}
	switch {
	case in.Reader != nil:
		args = append(args, "-protocol_whitelist", "pipe")
	case in.File != "":
		args = append(args, "-protocol_whitelist", "file")
	case in.Local:
		args = append(args, "-protocol_whitelist", "http,tcp")
	default:
		args = append(args, "-protocol_whitelist", "https,http,tls,tcp,crypto,hls,data",
			"-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5")
		if block := headerBlock(in.Headers); block != "" {
			args = append(args, "-headers", block)
		}
	}
	if opts.StartMs > 0 && !in.IsLive {
		args = append(args, "-ss", fmt.Sprintf("%.3f", float64(opts.StartMs)/1000))
	}
	source := in.File
	switch {
	case in.Reader != nil:
		source = "pipe:0"
	case source == "":
		source = in.URL
	}
	args = append(args, "-i", source, "-vn", "-sn", "-dn")
	var filters []string
	if preset.Chain != "" {
		filters = append(filters, preset.Chain)
	}
	if opts.Volume >= 0 && opts.Volume != 100 {
		filters = append(filters, fmt.Sprintf("volume=%.2f", float64(opts.Volume)/100))
	}
	if len(filters) > 0 {
		args = append(args, "-af", strings.Join(filters, ","))
	}
	return append(args,
		"-ac", "2", "-ar", "48000",
		"-c:a", "libopus", "-b:a", "128k", "-vbr", "on", "-frame_duration", "20", "-application", "audio",
		"-page_duration", "20000",
		"-f", "ogg", "pipe:1"), nil
}

// Transcoder runs ffmpeg with a limit on how many run at once.
type Transcoder struct {
	Path  string
	slots chan struct{}
}

// Active is how many streams are running now.
func (t *Transcoder) Active() int { return len(t.slots) }

// ErrBusy means the stream limit is reached.
var ErrBusy = errors.New("transcode: too many streams")

func New(path string, maxStreams int) *Transcoder {
	return &Transcoder{Path: path, slots: make(chan struct{}, maxStreams)}
}

// Run streams Ogg Opus to w until the input ends or ctx is cancelled
// (the bot skipped, disconnected, or the service is shutting down), in
// which case ffmpeg is killed.
func (t *Transcoder) Run(ctx context.Context, in Input, opts Options, w io.Writer) error {
	select {
	case t.slots <- struct{}{}:
	default:
		return ErrBusy
	}
	defer func() { <-t.slots }()
	args, err := Args(in, opts)
	if err != nil {
		return err
	}
	var stderr bytes.Buffer
	cmd := exec.CommandContext(ctx, t.Path, args...)
	cmd.Stdout = w
	cmd.Stderr = &limitedBuffer{buf: &stderr, max: 4096}
	if in.Reader != nil {
		if closer, ok := in.Reader.(io.Closer); ok {
			defer func() { _ = closer.Close() }()
		}
		cmd.Stdin = in.Reader
		// Don't let a stalled network read hold Wait after ffmpeg exits.
		cmd.WaitDelay = 2 * time.Second
	}
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("ffmpeg: %v: %s", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

type limitedBuffer struct {
	buf *bytes.Buffer
	max int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if room := l.max - l.buf.Len(); room > 0 {
		if len(p) > room {
			l.buf.Write(p[:room])
		} else {
			l.buf.Write(p)
		}
	}
	return len(p), nil
}

// CheckInstalled fails when the ffmpeg binary can't be found.
func CheckInstalled(path string) error {
	if _, err := exec.LookPath(path); err != nil {
		return fmt.Errorf("ffmpeg not found at %q: %w", path, err)
	}
	return nil
}
