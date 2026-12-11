package cache

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

func open(t *testing.T, dir string, max int64, download Downloader) (*Cache, context.CancelFunc) {
	t.Helper()
	c, err := New(Config{Dir: dir, MaxBytes: max, MaxFileBytes: 1 << 20, Workers: 2}, download, quiet)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	c.Start(ctx)
	return c, cancel
}

func writeBytes(n int) Downloader {
	return func(_ context.Context, _ string, dest string) error {
		return os.WriteFile(dest, make([]byte, n), 0o600)
	}
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("timed out")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func cached(c *Cache, ref string) bool { _, ok := c.Lookup(ref); return ok }

func TestOneDownloadForEveryAskerAndHashedNames(t *testing.T) {
	var calls atomic.Int32
	c, cancel := open(t, t.TempDir(), 1<<20, func(ctx context.Context, ref, dest string) error {
		calls.Add(1)
		time.Sleep(20 * time.Millisecond)
		return writeBytes(10)(ctx, ref, dest)
	})
	defer cancel()
	c.Want([]string{"youtube:aaaaaaaaaaa"})
	c.Want([]string{"youtube:aaaaaaaaaaa"})
	waitFor(t, func() bool { return cached(c, "youtube:aaaaaaaaaaa") })
	path, _ := c.Lookup("youtube:aaaaaaaaaaa")
	if filepath.Base(path) != Key("youtube:aaaaaaaaaaa") {
		t.Errorf("file name %s", path)
	}
	time.Sleep(50 * time.Millisecond)
	if calls.Load() != 1 {
		t.Errorf("downloaded %d times", calls.Load())
	}
}

func TestWantOnlyAddsAndOverCapDropsTheLeastRecentlyPlayed(t *testing.T) {
	c, cancel := open(t, t.TempDir(), 25, writeBytes(10))
	defer cancel()
	c.Want([]string{"r1"})
	waitFor(t, func() bool { return cached(c, "r1") })
	c.Want([]string{"r2"})
	waitFor(t, func() bool { return cached(c, "r2") })
	// r1 played again: r2 is now the least recently played.
	time.Sleep(5 * time.Millisecond)
	c.Lookup("r1")
	c.Want([]string{"r3"})
	waitFor(t, func() bool { return cached(c, "r3") })
	if !cached(c, "r1") || cached(c, "r2") || c.Size() != 20 {
		t.Errorf("r1 %v, r2 %v, size %d", cached(c, "r1"), cached(c, "r2"), c.Size())
	}
}

func TestSongsSurviveARestartAndLeftoversDoNot(t *testing.T) {
	dir := t.TempDir()
	c, cancel := open(t, dir, 1<<20, writeBytes(10))
	c.Want([]string{"keep"})
	waitFor(t, func() bool { return cached(c, "keep") })
	w := c.NewWriter("half")
	_, _ = w.Write([]byte("partial"))
	_ = w.file.Close() // a stream cut off by the shutdown
	cancel()
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "stray"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	// A partial left by a crash (Close never ran).
	if err := os.WriteFile(filepath.Join(dir, Key("crash")+".123.partial"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	again, cancel := open(t, dir, 1<<20, writeBytes(10))
	defer cancel()
	if !cached(again, "keep") || cached(again, "half") || again.Size() != 10 {
		t.Errorf("keep %v, half %v, size %d", cached(again, "keep"), cached(again, "half"), again.Size())
	}
	names, _ := os.ReadDir(dir)
	if len(names) != 1 {
		t.Errorf("startup kept %d files", len(names))
	}
}

func TestRestartOrdersByFileTimeAndTrimsToTheCap(t *testing.T) {
	dir := t.TempDir()
	old, recent := filepath.Join(dir, Key("old")), filepath.Join(dir, Key("recent"))
	for _, path := range []string{old, recent} {
		if err := os.WriteFile(path, make([]byte, 10), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	past := time.Now().Add(-time.Hour)
	_ = os.Chtimes(old, past, past)
	c, cancel := open(t, dir, 15, writeBytes(10))
	defer cancel()
	if cached(c, "old") || !cached(c, "recent") {
		t.Error("restart didn't drop the least recently played file")
	}
}

func TestFailedDownloadsLeaveNothing(t *testing.T) {
	c, cancel := open(t, t.TempDir(), 1<<20, func(_ context.Context, ref, dest string) error {
		if ref == "bad" {
			_ = os.WriteFile(dest, []byte("half"), 0o600)
			return ErrNotCacheable
		}
		return os.WriteFile(dest, []byte("ok"), 0o600)
	})
	defer cancel()
	c.Want([]string{"bad", "good"})
	waitFor(t, func() bool { return cached(c, "good") })
	time.Sleep(20 * time.Millisecond)
	if cached(c, "bad") {
		t.Error("failed download was cached")
	}
	if names, _ := os.ReadDir(c.cfg.Dir); len(names) != 1 {
		t.Errorf("%d files left", len(names))
	}
}

func TestWriterKeepsAFinishedSongOnly(t *testing.T) {
	c, cancel := open(t, t.TempDir(), 1<<20, writeBytes(10))
	defer cancel()

	w := c.NewWriter("played")
	_, _ = w.Write([]byte("whole song"))
	w.Commit()
	path, ok := c.Lookup("played")
	if body, _ := os.ReadFile(path); !ok || string(body) != "whole song" {
		t.Errorf("committed song: %v %q", ok, body)
	}
	if c.NewWriter("played") != nil {
		t.Error("a cached song is saved again")
	}

	skipped := c.NewWriter("skipped")
	_, _ = skipped.Write([]byte("half"))
	skipped.Abort()

	big := c.NewWriter("big")
	if n, err := big.Write(make([]byte, 2<<20)); n != 2<<20 || err != nil {
		t.Errorf("an oversized write must not fail the stream: %d %v", n, err)
	}
	big.Commit()
	if cached(c, "skipped") || cached(c, "big") {
		t.Error("kept an aborted or oversized song")
	}
	if names, _ := os.ReadDir(c.cfg.Dir); len(names) != 1 {
		t.Errorf("%d files left", len(names))
	}
}
