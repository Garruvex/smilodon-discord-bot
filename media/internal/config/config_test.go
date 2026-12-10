package config

import (
	"strings"
	"testing"
)

func env(values map[string]string) func(string) string {
	return func(key string) string { return values[key] }
}

const tok = "0123456789abcdef0123456789abcdef"

func TestDefaultsAndTokens(t *testing.T) {
	cfg, err := FromEnv(env(map[string]string{"MEDIA_TOKENS": "yohta:" + tok + ", pinecone:" + tok + "x", "YT_DLP_COOKIES_FILE": "/run/secrets/c"}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Addr != ":8080" || cfg.CacheMaxBytes != 2048<<20 || cfg.PlaylistLimit != 100 || len(cfg.Tokens) != 2 {
		t.Errorf("%+v", cfg)
	}
	if strings.Join(cfg.YtDlpArgs, " ") != "--cookies /run/secrets/c" {
		t.Errorf("args %v", cfg.YtDlpArgs)
	}
}

func TestRejectsBadSettings(t *testing.T) {
	for _, values := range []map[string]string{
		{},
		{"MEDIA_TOKENS": "yohta:short"},
		{"MEDIA_TOKENS": "nocolon"},
		{"MEDIA_TOKENS": "a:" + tok + ",a:" + tok},
		{"MEDIA_TOKENS": "a:" + tok, "MUSIC_CACHE_MAX_MB": "-1"},
		{"MEDIA_TOKENS": "a:" + tok, "MUSIC_PLAYLIST_LIMIT": "lots"},
	} {
		if _, err := FromEnv(env(values)); err == nil {
			t.Errorf("accepted %v", values)
		}
	}
}
