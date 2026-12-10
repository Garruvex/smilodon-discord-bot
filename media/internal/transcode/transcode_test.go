package transcode

import (
	"slices"
	"strings"
	"testing"
)

func indexAfter(args []string, flag string) string {
	i := slices.Index(args, flag)
	if i < 0 || i+1 >= len(args) {
		return ""
	}
	return args[i+1]
}

func TestArgsFromURL(t *testing.T) {
	args, err := Args(Input{URL: "https://media.example/x", Headers: map[string]string{"User-Agent": "UA\r\nX-Evil: 1", "Referer": "r"}}, Options{StartMs: 61500, Volume: 50, Filter: "nightcore"})
	if err != nil {
		t.Fatal(err)
	}
	if got := indexAfter(args, "-i"); got != "https://media.example/x" {
		t.Errorf("-i %q", got)
	}
	if got := indexAfter(args, "-ss"); got != "61.500" {
		t.Errorf("-ss %q", got)
	}
	if slices.Index(args, "-ss") > slices.Index(args, "-i") {
		t.Error("seek must be on the input side")
	}
	if got := indexAfter(args, "-headers"); got != "Referer: r\r\nUser-Agent: UAX-Evil: 1\r\n" {
		t.Errorf("headers %q", got)
	}
	if got := indexAfter(args, "-af"); got != "asetrate=48000*1.25,aresample=48000,volume=0.50" {
		t.Errorf("-af %q", got)
	}
	if !strings.Contains(indexAfter(args, "-protocol_whitelist"), "https") || args[len(args)-1] != "pipe:1" {
		t.Errorf("args %v", args)
	}
}

func TestArgsFromFileAndLive(t *testing.T) {
	args, _ := Args(Input{File: "/cache/abc.webm"}, Options{Volume: 100})
	if indexAfter(args, "-protocol_whitelist") != "file" || slices.Contains(args, "-af") || slices.Contains(args, "-reconnect") {
		t.Errorf("file args %v", args)
	}
	live, _ := Args(Input{URL: "https://x/m3u8", IsLive: true}, Options{StartMs: 5000, Volume: 100})
	if slices.Contains(live, "-ss") {
		t.Error("live streams can't seek")
	}
}

func TestUnknownFilter(t *testing.T) {
	if _, err := Args(Input{File: "x"}, Options{Filter: "loud;rm -rf"}); err != ErrUnknownFilter {
		t.Errorf("err %v", err)
	}
}

func TestArgsReadAPipe(t *testing.T) {
	args, err := Args(Input{Reader: strings.NewReader("x"), URL: "https://ignored.example/"}, Options{Volume: 100})
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(args, " ")
	if !strings.Contains(joined, "-protocol_whitelist pipe ") || !strings.Contains(joined, "-i pipe:0") || strings.Contains(joined, "ignored.example") || strings.Contains(joined, "-reconnect") {
		t.Errorf("pipe input args: %s", joined)
	}
}
