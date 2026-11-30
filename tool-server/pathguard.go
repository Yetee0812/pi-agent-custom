package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

var allowedRoots = []string{
	"/workspace",
	"/home/agent",
	"/tmp/harness-spill",
}

func initAllowedRoots() {
	if custom := os.Getenv("TOOL_SERVER_ALLOWED_ROOTS"); custom != "" {
		parts := strings.Split(custom, ":")
		var roots []string
		for _, p := range parts {
			p = strings.TrimSpace(p)
			if p != "" {
				roots = append(roots, filepath.Clean(p))
			}
		}
		if len(roots) > 0 {
			allowedRoots = roots
		}
	}
}

// resolveAndValidatePath resolves relative paths against cwd (defaulting to /workspace),
// resolves symlinks (even if final segments don't exist yet), and ensures the resulting
// real path is strictly inside one of the allowed roots.
func resolveAndValidatePath(inputPath string, cwd string, noFollowFinal bool) (string, error) {
	if strings.TrimSpace(inputPath) == "" {
		return "", fmt.Errorf("path is required")
	}
	if cwd == "" {
		cwd = "/workspace"
	}
	var abs string
	if filepath.IsAbs(inputPath) {
		abs = filepath.Clean(inputPath)
	} else {
		abs = filepath.Clean(filepath.Join(cwd, inputPath))
	}

	if noFollowFinal {
		parent := filepath.Dir(abs)
		base := filepath.Base(abs)
		resolvedParent, err := evalSymlinksAllowMissing(parent)
		if err != nil {
			return "", err
		}
		candidate := filepath.Join(resolvedParent, base)
		if !isWithinAllowedRoots(candidate) {
			return "", fmt.Errorf("path escapes allowed sandbox directories: %s", inputPath)
		}
		// If the final target exists and is a symlink, reject when noFollowFinal is set.
		if info, err := os.Lstat(candidate); err == nil && (info.Mode()&os.ModeSymlink != 0) {
			return "", &pathError{code: ErrCodeInvalidPath, msg: "symbolic link not allowed with noFollow"}
		}
		return candidate, nil
	}

	resolved, err := evalSymlinksAllowMissing(abs)
	if err != nil {
		return "", err
	}
	if !isWithinAllowedRoots(resolved) {
		return "", fmt.Errorf("path escapes allowed sandbox directories: %s", inputPath)
	}
	return resolved, nil
}

type pathError struct {
	code int
	msg  string
}

func (e *pathError) Error() string {
	return e.msg
}

// evalSymlinksAllowMissing resolves symlinks on the longest existing prefix of p
// and appends the remaining non-existent segments.
func evalSymlinksAllowMissing(p string) (string, error) {
	clean := filepath.Clean(p)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil {
		return resolved, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}

	var tail []string
	cur := clean
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		tail = append([]string{filepath.Base(cur)}, tail...)
		cur = parent
		resolved, err := filepath.EvalSymlinks(cur)
		if err == nil {
			parts := append([]string{resolved}, tail...)
			return filepath.Clean(filepath.Join(parts...)), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
	}
	return clean, nil
}

func isWithinAllowedRoots(resolved string) bool {
	clean := filepath.Clean(resolved)
	for _, root := range allowedRoots {
		realRoot, err := filepath.EvalSymlinks(root)
		if err != nil {
			realRoot = filepath.Clean(root)
		}
		if clean == realRoot || strings.HasPrefix(clean, realRoot+string(os.PathSeparator)) {
			return true
		}
	}
	return false
}
