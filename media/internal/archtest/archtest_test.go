// Package archtest checks the media service's dependency rules
// (docs/music-backend-replacement-plan.md §3.11).
package archtest

import (
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// Only these packages may start processes.
var processPackages = []string{"internal/ytdlp", "internal/transcode"}

func TestOnlyAllowedPackagesStartProcesses(t *testing.T) {
	root := filepath.Join("..", "..")
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") {
			return err
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, filepath.Dir(path))
		rel = filepath.ToSlash(rel)
		for _, spec := range file.Imports {
			imported, _ := strconv.Unquote(spec.Path.Value)
			if (imported == "os/exec" || imported == "syscall") && !slices.Contains(processPackages, rel) {
				t.Errorf("%s imports %s; only %v may start processes", path, imported, processPackages)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
