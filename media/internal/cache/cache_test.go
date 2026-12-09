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

func newCache(t *testing.T, max int64, download Downloader) (*Cache, context.CancelFunc) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "leftover"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := New(Config{Dir: dir, MaxBytes: max, TTL: time.Hour, Workers: 2}, download, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "leftover")); !os.IsNotExist(err) {
		t.Fatal("startup didn't empty the directory")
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

func TestDownloadsWantedRefsOnceAndHashesNames(t *testing.T) {
	var calls atomic.Int32
	c, cancel := newCache(t, 1<<20, func(ctx context.Context, ref, dest string) error {
		calls.Add(1)
		time.Sleep(20 * time.Millisecond)
		return writeBytes(10)(ctx, ref, dest)
	})
	c.Want("yohta", []string{"youtube:aaaaaaaaaaa"})
	c.Want("pinecone", []string{"youtube:aaaaaaaaaaa"})
	waitFor(t, func() bool { _, ok := c.Lookup("youtube:aaaaaaaaaaa"); return ok })
	path, _ := c.Lookup("youtube:aaaaaaaaaaa")
	if filepath.Base(path) != Key("youtube:aaaaaaaaaaa") {
		t.Errorf("file name %s", path)
	}
	time.Sleep(50 * time.Millisecond)
	if calls.Load() != 1 {
		t.Errorf("downloaded %d times", calls.Load())
	}
	cancel()
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	if names, _ := os.ReadDir(c.cfg.Dir); len(names) != 0 {
		t.Errorf("shutdown left %d files", len(names))
	}
}

func TestEvictsUnwantedOverCapAndKeepsWanted(t *testing.T) {
	c, cancel := newCache(t, 25, writeBytes(10))
	defer cancel()
	c.Want("a", []string{"r1", "r2"})
	waitFor(t, func() bool { return c.Size() == 20 })
	c.Want("a", []string{"r3"})
	waitFor(t, func() bool { _, ok := c.Lookup("r3"); return ok })
	if c.Size() > 25 {
		t.Errorf("size %d over cap", c.Size())
	}
	if _, ok := c.Lookup("r3"); !ok {
		t.Error("wanted file was evicted")
	}
}

func TestTTLAndFailedDownloads(t *testing.T) {
	c, cancel := newCache(t, 1<<20, func(_ context.Context, ref, dest string) error {
		if ref == "bad" {
			_ = os.WriteFile(dest, []byte("half"), 0o600)
			return ErrNotCacheable
		}
		return os.WriteFile(dest, []byte("ok"), 0o600)
	})
	defer cancel()
	c.Want("a", []string{"bad", "good"})
	waitFor(t, func() bool { _, ok := c.Lookup("good"); return ok })
	if _, ok := c.Lookup("bad"); ok {
		t.Error("failed download was cached")
	}
	if _, err := os.Stat(filepath.Join(c.cfg.Dir, Key("bad")+".partial")); !os.IsNotExist(err) {
		t.Error("partial file left behind")
	}
	c.Want("a", nil)
	c.now = func() time.Time { return time.Now().Add(2 * time.Hour) }
	c.Sweep()
	if _, ok := c.Lookup("good"); ok {
		t.Error("expired file kept")
	}
}

func TestUnwantedRefIsNotDownloaded(t *testing.T) {
	var calls atomic.Int32
	c, cancel := newCache(t, 1<<20, func(context.Context, string, string) error { calls.Add(1); return nil })
	defer cancel()
	c.wanted["a"] = map[string]bool{}
	c.fetch(context.Background(), "nobody-wants-this")
	if calls.Load() != 0 {
		t.Error("downloaded an unwanted ref")
	}
}
