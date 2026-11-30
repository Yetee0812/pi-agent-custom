package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
)

type FSFileInfo struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	Kind    string `json:"kind"`
	Size    int64  `json:"size"`
	MtimeMs int64  `json:"mtimeMs"`
}

func mapFSError(err error) (int, string) {
	var pe *pathError
	if errors.As(err, &pe) {
		return pe.code, pe.msg
	}
	if errors.Is(err, os.ErrNotExist) {
		return ErrCodeNotFound, err.Error()
	}
	if errors.Is(err, os.ErrPermission) {
		return ErrCodePermission, err.Error()
	}
	if errors.Is(err, syscall.EISDIR) {
		return ErrCodeIsDirectory, err.Error()
	}
	if errors.Is(err, syscall.ENOTDIR) {
		return ErrCodeNotDirectory, err.Error()
	}
	if strings.Contains(err.Error(), "escapes allowed sandbox") {
		return ErrCodePermission, err.Error()
	}
	return ErrCodeInternal, err.Error()
}

func fileInfoFromOS(fullPath string, info os.FileInfo) FSFileInfo {
	kind := "file"
	mode := info.Mode()
	if mode&os.ModeSymlink != 0 {
		kind = "symlink"
	} else if info.IsDir() {
		kind = "directory"
	}
	return FSFileInfo{
		Name:    filepath.Base(fullPath),
		Path:    fullPath,
		Kind:    kind,
		Size:    info.Size(),
		MtimeMs: info.ModTime().UnixMilli(),
	}
}

func handleFSRead(params json.RawMessage) (any, *RPCError) {
	var p struct {
		Path     string `json:"path"`
		Cwd      string `json:"cwd"`
		Offset   int64  `json:"offset"`
		Length   int64  `json:"length"`
		NoFollow bool   `json:"noFollow"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: err.Error()}
	}
	resolved, err := resolveAndValidatePath(p.Path, p.Cwd, p.NoFollow)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	info, err := os.Stat(resolved)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	if info.IsDir() {
		return nil, &RPCError{Code: ErrCodeIsDirectory, Message: "path is a directory"}
	}
	if !info.Mode().IsRegular() {
		return nil, &RPCError{Code: ErrCodeInvalidPath, Message: "not a regular file"}
	}
	f, err := os.Open(resolved)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	defer f.Close()

	var data []byte
	if p.Length > 0 || p.Offset > 0 {
		if p.Offset > 0 {
			if _, err := f.Seek(p.Offset, io.SeekStart); err != nil {
				code, msg := mapFSError(err)
				return nil, &RPCError{Code: code, Message: msg}
			}
		}
		if p.Length > 0 {
			buf := make([]byte, p.Length)
			n, err := io.ReadFull(f, buf)
			if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
				code, msg := mapFSError(err)
				return nil, &RPCError{Code: code, Message: msg}
			}
			data = buf[:n]
		} else {
			data, err = io.ReadAll(f)
			if err != nil {
				code, msg := mapFSError(err)
				return nil, &RPCError{Code: code, Message: msg}
			}
		}
	} else {
		data, err = io.ReadAll(f)
		if err != nil {
			code, msg := mapFSError(err)
			return nil, &RPCError{Code: code, Message: msg}
		}
	}

	return map[string]any{
		"dataBase64": base64.StdEncoding.EncodeToString(data),
		"size":       info.Size(),
		"mtimeMs":    info.ModTime().UnixMilli(),
		"path":       resolved,
	}, nil
}

func handleFSWrite(params json.RawMessage) (any, *RPCError) {
	var p struct {
		Path       string `json:"path"`
		Cwd        string `json:"cwd"`
		DataBase64 string `json:"dataBase64"`
		Append     bool   `json:"append"`
		CreateDirs bool   `json:"createDirs"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: err.Error()}
	}
	resolved, err := resolveAndValidatePath(p.Path, p.Cwd, false)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	data, err := base64.StdEncoding.DecodeString(p.DataBase64)
	if err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: "invalid base64 data"}
	}
	if p.CreateDirs {
		if err := os.MkdirAll(filepath.Dir(resolved), 0o755); err != nil {
			code, msg := mapFSError(err)
			return nil, &RPCError{Code: code, Message: msg}
		}
	}
	flags := os.O_CREATE | os.O_WRONLY
	if p.Append {
		flags |= os.O_APPEND
	} else {
		flags |= os.O_TRUNC
	}
	f, err := os.OpenFile(resolved, flags, 0o644)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	defer f.Close()
	if _, err := f.Write(data); err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	return map[string]any{"ok": true, "bytesWritten": len(data)}, nil
}

func handleFSTruncate(params json.RawMessage) (any, *RPCError) {
	var p struct {
		Path string `json:"path"`
		Cwd  string `json:"cwd"`
		Size int64  `json:"size"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: err.Error()}
	}
	resolved, err := resolveAndValidatePath(p.Path, p.Cwd, false)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	if err := os.Truncate(resolved, p.Size); err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	return map[string]any{"ok": true}, nil
}

func handleFSStat(params json.RawMessage) (any, *RPCError) {
	var p struct {
		Path     string `json:"path"`
		Cwd      string `json:"cwd"`
		NoFollow bool   `json:"noFollow"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: err.Error()}
	}
	resolved, err := resolveAndValidatePath(p.Path, p.Cwd, p.NoFollow)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	var info os.FileInfo
	if p.NoFollow {
		info, err = os.Lstat(resolved)
	} else {
		info, err = os.Stat(resolved)
	}
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	return fileInfoFromOS(resolved, info), nil
}

func handleFSList(params json.RawMessage) (any, *RPCError) {
	var p struct {
		Path string `json:"path"`
		Cwd  string `json:"cwd"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: err.Error()}
	}
	resolved, err := resolveAndValidatePath(p.Path, p.Cwd, false)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	stat, err := os.Stat(resolved)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	if !stat.IsDir() {
		return nil, &RPCError{Code: ErrCodeNotDirectory, Message: "path is not a directory"}
	}
	entries, err := os.ReadDir(resolved)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	result := make([]FSFileInfo, 0, len(entries))
	for _, e := range entries {
		full := filepath.Join(resolved, e.Name())
		info, err := os.Lstat(full)
		if err != nil {
			continue
		}
		result = append(result, fileInfoFromOS(full, info))
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	return map[string]any{"entries": result}, nil
}

func handleFSMkdir(params json.RawMessage) (any, *RPCError) {
	var p struct {
		Path      string `json:"path"`
		Cwd       string `json:"cwd"`
		Recursive bool   `json:"recursive"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: err.Error()}
	}
	resolved, err := resolveAndValidatePath(p.Path, p.Cwd, false)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	if p.Recursive {
		err = os.MkdirAll(resolved, 0o755)
	} else {
		err = os.Mkdir(resolved, 0o755)
	}
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	return map[string]any{"ok": true, "path": resolved}, nil
}

func handleFSRemove(params json.RawMessage) (any, *RPCError) {
	var p struct {
		Path      string `json:"path"`
		Cwd       string `json:"cwd"`
		Recursive bool   `json:"recursive"`
		Force     bool   `json:"force"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: err.Error()}
	}
	resolved, err := resolveAndValidatePath(p.Path, p.Cwd, false)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	// Never allow removing root workspace directories themselves.
	for _, root := range allowedRoots {
		if resolved == filepath.Clean(root) {
			return nil, &RPCError{Code: ErrCodePermission, Message: "cannot remove sandbox root directory"}
		}
	}
	if p.Recursive {
		err = os.RemoveAll(resolved)
	} else {
		err = os.Remove(resolved)
	}
	if err != nil {
		if p.Force && errors.Is(err, os.ErrNotExist) {
			return map[string]any{"ok": true}, nil
		}
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	return map[string]any{"ok": true}, nil
}

func handleFSRename(params json.RawMessage) (any, *RPCError) {
	var p struct {
		Source string `json:"sourcePath"`
		Dest   string `json:"destinationPath"`
		Cwd    string `json:"cwd"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: err.Error()}
	}
	src, err := resolveAndValidatePath(p.Source, p.Cwd, false)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	dst, err := resolveAndValidatePath(p.Dest, p.Cwd, false)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	if err := os.Rename(src, dst); err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	return map[string]any{"ok": true}, nil
}

func handleFSRealpath(params json.RawMessage) (any, *RPCError) {
	var p struct {
		Path string `json:"path"`
		Cwd  string `json:"cwd"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: err.Error()}
	}
	resolved, err := resolveAndValidatePath(p.Path, p.Cwd, false)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	return map[string]any{"path": resolved}, nil
}

func handleFSTemp(params json.RawMessage) (any, *RPCError) {
	var p struct {
		Kind   string `json:"kind"` // "file" | "dir"
		Prefix string `json:"prefix"`
		Suffix string `json:"suffix"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: err.Error()}
	}
	baseDir := "/tmp/harness-spill"
	if err := os.MkdirAll(baseDir, 0o755); err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	prefix := p.Prefix
	if prefix == "" {
		prefix = "tmp-"
	}
	if p.Kind == "dir" {
		dir, err := os.MkdirTemp(baseDir, prefix+"*")
		if err != nil {
			code, msg := mapFSError(err)
			return nil, &RPCError{Code: code, Message: msg}
		}
		return map[string]any{"path": dir}, nil
	}
	pattern := prefix + "*" + p.Suffix
	f, err := os.CreateTemp(baseDir, pattern)
	if err != nil {
		code, msg := mapFSError(err)
		return nil, &RPCError{Code: code, Message: msg}
	}
	name := f.Name()
	_ = f.Close()
	return map[string]any{"path": name}, nil
}
