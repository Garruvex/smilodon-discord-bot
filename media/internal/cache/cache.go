// Package cache keeps songs' audio on local disk so a song that plays again
// starts without a network round trip.
//
// One cache serves every bot and every server: a file is the song's audio,
// whoever asked for it. Songs come in two ways, both add-only: prefetch
// (the next songs of a queue, downloaded ahead) and songs saved as they
// stream. The cache is bounded by size alone: when it is over its cap, the
// least recently played files are deleted first. Files are named by a hash
// of the ref, so the directory never shows titles, and survive restarts: a
// file only gets its final name once it is complete, so at startup every
// final-named file is a whole song and anything else is a leftover.
package cache

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

// ErrNotCacheable tells the cache an item shouldn't be stored (a
// livestream, a long mix, a signed link).
var ErrNotCacheable = errors.New("cache: item isn't cacheable")

// Downloader saves ref's audio to dest.
type Downloader func(ctx context.Context, ref, dest string) error

// Config sets the limits.
type Config struct {
	Dir      string
	MaxBytes int64
	// The largest single file kept; a song saved while streaming that
	// grows past it is dropped.
	MaxFileBytes int64
	Workers      int
}

type entry struct {
	size     int64
	lastUsed time.Time
}

// Cache is safe for concurrent use.
type Cache struct {
	cfg      Config
	download Downloader
	log      *slog.Logger
	now      func() time.Time

	mu      sync.Mutex
	entries map[string]*entry // by Key(ref)
	total   int64
	// Since startup.
	hits, misses, saved int64

	jobs  chan string
	group singleflight.Group
	wg    sync.WaitGroup
}

const partialSuffix = ".partial"

// New opens dir, keeping the complete files already in it and deleting
// leftovers, and returns a cache. Call Start to run the workers.
func New(cfg Config, download Downloader, log *slog.Logger) (*Cache, error) {
	if err := os.MkdirAll(cfg.Dir, 0o700); err != nil {
		return nil, err
	}
	c := &Cache{
		cfg: cfg, download: download, log: log, now: time.Now,
		entries: map[string]*entry{}, jobs: make(chan string, 64),
	}
	names, err := os.ReadDir(cfg.Dir)
	if err != nil {
		return nil, err
	}
	for _, name := range names {
		path := filepath.Join(cfg.Dir, name.Name())
		info, err := name.Info()
		if err != nil || !name.Type().IsRegular() || !isKey(name.Name()) {
			// A partial download or a stray file: nothing here is a song.
			if err := os.RemoveAll(path); err != nil {
				return nil, err
			}
			continue
		}
		c.entries[name.Name()] = &entry{size: info.Size(), lastUsed: info.ModTime()}
		c.total += info.Size()
	}
	c.mu.Lock()
	c.evictLocked()
	c.mu.Unlock()
	if len(c.entries) > 0 {
		log.Info("audio cache opened", "files", len(c.entries), "bytes", c.total)
	}
	return c, nil
}

// Key is the file name for a ref: a hash, so the directory never shows
// titles.
func Key(ref string) string {
	sum := sha256.Sum256([]byte(ref))
	return hex.EncodeToString(sum[:16])
}

func isKey(name string) bool {
	if len(name) != 32 {
		return false
	}
	_, err := hex.DecodeString(name)
	return err == nil && strings.ToLower(name) == name
}

func (c *Cache) path(key string) string { return filepath.Join(c.cfg.Dir, key) }

// Start runs the download workers until ctx is cancelled.
func (c *Cache) Start(ctx context.Context) {
	for range c.cfg.Workers {
		c.wg.Add(1)
		go func() {
			defer c.wg.Done()
			for {
				select {
				case <-ctx.Done():
					return
				case ref := <-c.jobs:
					c.fetch(ctx, ref)
				}
			}
		}()
	}
}

// Close waits for the workers (after Start's ctx was cancelled) and
// deletes unfinished files. Complete songs stay for the next start.
func (c *Cache) Close() error {
	c.wg.Wait()
	names, err := os.ReadDir(c.cfg.Dir)
	if err != nil {
		return err
	}
	for _, name := range names {
		if strings.HasSuffix(name.Name(), partialSuffix) {
			_ = os.Remove(c.path(name.Name()))
		}
	}
	return nil
}

// Lookup returns the cached file for ref and marks it as just played.
func (c *Cache) Lookup(ref string) (string, bool) {
	key := Key(ref)
	c.mu.Lock()
	e, ok := c.entries[key]
	if ok {
		e.lastUsed = c.now()
		c.hits++
	} else {
		c.misses++
	}
	c.mu.Unlock()
	if !ok {
		return "", false
	}
	// The file's time is what orders deletion after a restart.
	now := time.Now()
	_ = os.Chtimes(c.path(key), now, now)
	return c.path(key), true
}

// Want downloads the refs not cached yet, in the background. A ref already
// cached is marked as just used, so it is the last to be deleted.
func (c *Cache) Want(refs []string) {
	var missing []string
	c.mu.Lock()
	for _, ref := range refs {
		if e, ok := c.entries[Key(ref)]; ok {
			e.lastUsed = c.now()
		} else {
			missing = append(missing, ref)
		}
	}
	c.mu.Unlock()
	for _, ref := range missing {
		select {
		case c.jobs <- ref:
		default:
			c.log.Warn("prefetch queue full; skipping", "ref", ref)
		}
	}
}

func (c *Cache) has(key string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	_, ok := c.entries[key]
	return ok
}

// fetch downloads ref once, however many bots or jobs ask for it.
func (c *Cache) fetch(ctx context.Context, ref string) {
	key := Key(ref)
	_, _, _ = c.group.Do(key, func() (any, error) {
		if c.has(key) {
			return nil, nil
		}
		file, err := os.CreateTemp(c.cfg.Dir, key+".*"+partialSuffix)
		if err != nil {
			c.log.Warn("prefetch failed", "ref", ref, "error", err)
			return nil, nil
		}
		partial := file.Name()
		_ = file.Close()
		if err := c.download(ctx, ref, partial); err != nil {
			_ = os.Remove(partial)
			if !errors.Is(err, ErrNotCacheable) && ctx.Err() == nil {
				c.log.Warn("prefetch failed", "ref", ref, "error", err)
			}
			return nil, nil
		}
		if err := c.commit(ref, partial, "prefetch"); err != nil {
			c.log.Warn("prefetch failed", "ref", ref, "error", err)
		}
		return nil, nil
	})
}

// commit gives a finished partial file its final name and accounts for it.
func (c *Cache) commit(ref, partial, how string) error {
	key := Key(ref)
	info, err := os.Stat(partial)
	if err == nil && (info.Size() == 0 || (c.cfg.MaxFileBytes > 0 && info.Size() > c.cfg.MaxFileBytes)) {
		err = ErrNotCacheable
	}
	if err == nil {
		err = os.Rename(partial, c.path(key))
	}
	if err != nil {
		_ = os.Remove(partial)
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if old, ok := c.entries[key]; ok {
		c.total -= old.size
	}
	c.entries[key] = &entry{size: info.Size(), lastUsed: c.now()}
	c.total += info.Size()
	c.saved++
	c.evictLocked()
	c.log.Info("song cached", "ref", ref, "how", how, "bytes", info.Size(), "files", len(c.entries), "cacheBytes", c.total)
	return nil
}

// evictLocked deletes the least recently used files until the cache is
// under its cap.
func (c *Cache) evictLocked() {
	if c.total <= c.cfg.MaxBytes {
		return
	}
	keys := make([]string, 0, len(c.entries))
	for key := range c.entries {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool { return c.entries[keys[i]].lastUsed.Before(c.entries[keys[j]].lastUsed) })
	for _, key := range keys {
		if c.total <= c.cfg.MaxBytes {
			return
		}
		// A stream reading the file keeps its open handle; unlinking is safe.
		_ = os.Remove(c.path(key))
		c.total -= c.entries[key].size
		delete(c.entries, key)
	}
}

// Writer saves a song while it streams. Writes never fail (a full disk
// mustn't stop the music): the song is just not kept. Commit keeps it,
// Abort drops it; one of them must be called.
type Writer struct {
	c       *Cache
	ref     string
	file    *os.File
	written int64
	failed  bool
}

// NewWriter starts saving ref, or returns nil when it is already cached
// (or the file can't be created): then there is nothing to save.
func (c *Cache) NewWriter(ref string) *Writer {
	key := Key(ref)
	if c.has(key) {
		return nil
	}
	file, err := os.CreateTemp(c.cfg.Dir, key+".*"+partialSuffix)
	if err != nil {
		c.log.Warn("can't save a streaming song", "error", err)
		return nil
	}
	return &Writer{c: c, ref: ref, file: file}
}

func (w *Writer) Write(p []byte) (int, error) {
	if w.failed {
		return len(p), nil
	}
	if w.c.cfg.MaxFileBytes > 0 && w.written+int64(len(p)) > w.c.cfg.MaxFileBytes {
		w.failed = true
		return len(p), nil
	}
	n, err := w.file.Write(p)
	w.written += int64(n)
	if err != nil {
		w.failed = true
	}
	return len(p), nil
}

// Commit keeps the song (the stream read it to the end).
func (w *Writer) Commit() {
	closeErr := w.file.Close()
	if w.failed || closeErr != nil {
		_ = os.Remove(w.file.Name())
		return
	}
	if err := w.c.commit(w.ref, w.file.Name(), "played"); err != nil && !errors.Is(err, ErrNotCacheable) {
		w.c.log.Warn("can't save a streamed song", "error", err)
	}
}

// Abort drops the partial file (the stream was skipped or failed).
func (w *Writer) Abort() {
	_ = w.file.Close()
	_ = os.Remove(w.file.Name())
}

// Stats are the cache's figures: files and bytes now, the rest since
// startup.
type Stats struct {
	Files                      int
	Bytes, Hits, Misses, Saved int64
}

// Stats reports the cache's figures for /healthz.
func (c *Cache) Stats() Stats {
	c.mu.Lock()
	defer c.mu.Unlock()
	return Stats{Files: len(c.entries), Bytes: c.total, Hits: c.hits, Misses: c.misses, Saved: c.saved}
}

// Size reports the bytes held, for metrics and tests.
func (c *Cache) Size() int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.total
}
