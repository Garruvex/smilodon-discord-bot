// Package cache keeps the next one or two queued songs on local disk (a
// tmpfs in production) so they start without a network round trip.
//
// It is a short-lived buffer, not a library: files are named by a hash of
// the ref, live at most TTL after their last use, are capped in total
// size, and the directory is emptied on startup and on shutdown.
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
	TTL      time.Duration
	Workers  int
}

type entry struct {
	path     string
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
	entries map[string]*entry          // by ref
	wanted  map[string]map[string]bool // bot -> refs
	total   int64

	jobs  chan string
	group singleflight.Group
	wg    sync.WaitGroup
}

// New empties dir and returns a cache. Call Start to run the workers.
func New(cfg Config, download Downloader, log *slog.Logger) (*Cache, error) {
	if err := wipe(cfg.Dir); err != nil {
		return nil, err
	}
	return &Cache{
		cfg: cfg, download: download, log: log, now: time.Now,
		entries: map[string]*entry{}, wanted: map[string]map[string]bool{},
		jobs: make(chan string, 64),
	}, nil
}

func wipe(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	names, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, name := range names {
		if err := os.RemoveAll(filepath.Join(dir, name.Name())); err != nil {
			return err
		}
	}
	return nil
}

// Key is the file name for a ref: a hash, so the directory never shows
// titles.
func Key(ref string) string {
	sum := sha256.Sum256([]byte(ref))
	return hex.EncodeToString(sum[:16])
}

// Start runs the download workers and the sweep until ctx is cancelled,
// then empties the directory.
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
	c.wg.Add(1)
	go func() {
		defer c.wg.Done()
		ticker := time.NewTicker(10 * time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				c.Sweep()
			}
		}
	}()
}

// Close waits for the workers (after Start's ctx was cancelled) and
// empties the directory.
func (c *Cache) Close() error {
	c.wg.Wait()
	return wipe(c.cfg.Dir)
}

// Lookup returns the cached file for ref.
func (c *Cache) Lookup(ref string) (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[ref]
	if !ok {
		return "", false
	}
	e.lastUsed = c.now()
	return e.path, true
}

// Want replaces the set of refs bot wants kept warm and queues downloads
// for the ones not cached yet. Refs no bot wants any more become eligible
// for eviction.
func (c *Cache) Want(bot string, refs []string) {
	set := map[string]bool{}
	for _, ref := range refs {
		set[ref] = true
	}
	c.mu.Lock()
	c.wanted[bot] = set
	var missing []string
	for _, ref := range refs {
		if e, ok := c.entries[ref]; ok {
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
	c.Sweep()
}

func (c *Cache) isWanted(ref string) bool {
	for _, set := range c.wanted {
		if set[ref] {
			return true
		}
	}
	return false
}

// fetch downloads ref once, however many bots or jobs ask for it.
func (c *Cache) fetch(ctx context.Context, ref string) {
	_, _, _ = c.group.Do(ref, func() (any, error) {
		c.mu.Lock()
		_, cached := c.entries[ref]
		full := c.total >= c.cfg.MaxBytes
		wanted := c.isWanted(ref)
		c.mu.Unlock()
		if cached || full || !wanted {
			return nil, nil
		}
		final := filepath.Join(c.cfg.Dir, Key(ref))
		partial := final + ".partial"
		err := c.download(ctx, ref, partial)
		if err != nil {
			_ = os.Remove(partial)
			if !errors.Is(err, ErrNotCacheable) && ctx.Err() == nil {
				c.log.Warn("prefetch failed", "ref", ref, "error", err)
			}
			return nil, nil
		}
		info, err := os.Stat(partial)
		if err != nil {
			return nil, nil
		}
		if err := os.Rename(partial, final); err != nil {
			_ = os.Remove(partial)
			return nil, nil
		}
		c.mu.Lock()
		c.entries[ref] = &entry{path: final, size: info.Size(), lastUsed: c.now()}
		c.total += info.Size()
		c.mu.Unlock()
		c.Sweep()
		return nil, nil
	})
}

// Sweep removes files past their TTL that no bot wants, then the least
// recently used unwanted files until the cache is under its cap.
func (c *Cache) Sweep() {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	type candidate struct {
		ref string
		e   *entry
	}
	var unwanted []candidate
	for ref, e := range c.entries {
		if c.isWanted(ref) {
			continue
		}
		if now.Sub(e.lastUsed) > c.cfg.TTL {
			c.removeLocked(ref, e)
			continue
		}
		unwanted = append(unwanted, candidate{ref, e})
	}
	sort.Slice(unwanted, func(i, j int) bool { return unwanted[i].e.lastUsed.Before(unwanted[j].e.lastUsed) })
	for _, cand := range unwanted {
		if c.total <= c.cfg.MaxBytes {
			break
		}
		c.removeLocked(cand.ref, cand.e)
	}
}

func (c *Cache) removeLocked(ref string, e *entry) {
	// A stream reading the file keeps its open handle; unlinking is safe.
	_ = os.Remove(e.path)
	delete(c.entries, ref)
	c.total -= e.size
}

// Size reports the bytes held, for metrics and tests.
func (c *Cache) Size() int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.total
}
