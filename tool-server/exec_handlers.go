package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// Linux PTY ioctl constants (identical on linux/amd64 and linux/arm64).
const (
	ioctlTIOCGPTN   = 0x80045430
	ioctlTIOCSPTLCK = 0x40045431
	ioctlTIOCSWINSZ = 0x5414
)

type winsize struct {
	Rows uint16
	Cols uint16
	X    uint16
	Y    uint16
}

func openPTY(rows, cols uint16) (ptmx *os.File, pts *os.File, err error) {
	ptmx, err = os.OpenFile("/dev/ptmx", os.O_RDWR, 0)
	if err != nil {
		return nil, nil, err
	}
	var unlock int32 = 0
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, ptmx.Fd(), ioctlTIOCSPTLCK, uintptr(unsafe.Pointer(&unlock))); errno != 0 {
		ptmx.Close()
		return nil, nil, errno
	}
	var ptn uint32
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, ptmx.Fd(), ioctlTIOCGPTN, uintptr(unsafe.Pointer(&ptn))); errno != 0 {
		ptmx.Close()
		return nil, nil, errno
	}
	sname := fmt.Sprintf("/dev/pts/%d", ptn)
	pts, err = os.OpenFile(sname, os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		ptmx.Close()
		return nil, nil, err
	}
	if rows > 0 && cols > 0 {
		_ = setPTYSize(ptmx, rows, cols)
	}
	return ptmx, pts, nil
}

func setPTYSize(ptmx *os.File, rows, cols uint16) error {
	ws := winsize{Rows: rows, Cols: cols}
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, ptmx.Fd(), ioctlTIOCSWINSZ, uintptr(unsafe.Pointer(&ws)))
	if errno != 0 {
		return errno
	}
	return nil
}

type ManagedProcess struct {
	ID         string
	Cmd        *exec.Cmd
	PGID       int
	Background bool
	PTYMaster  *os.File
	StdinPipe  io.WriteCloser
	mu         sync.Mutex
	exited     bool
	exitCode   int
	timedOut   bool
	killed     bool
	doneCh     chan struct{}
}

type PersistentShell struct {
	mu  sync.Mutex
	cwd string
	env map[string]string
}

type ProcessManager struct {
	mu       sync.Mutex
	procs    map[string]*ManagedProcess
	seq      int64
	shell    *PersistentShell
	emitFunc func(method string, params any)
}

func newProcessManager(emitFunc func(method string, params any)) *ProcessManager {
	return &ProcessManager{
		procs: make(map[string]*ManagedProcess),
		shell: &PersistentShell{
			cwd: "/workspace",
			env: make(map[string]string),
		},
		emitFunc: emitFunc,
	}
}

func (pm *ProcessManager) stats() (activeForeground int, activeBackground int) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	for _, p := range pm.procs {
		p.mu.Lock()
		exited := p.exited
		bg := p.Background
		p.mu.Unlock()
		if !exited {
			if bg {
				activeBackground++
			} else {
				activeForeground++
			}
		}
	}
	return
}

func (pm *ProcessManager) handleExecStart(params json.RawMessage) (any, *RPCError) {
	var p struct {
		ID         string            `json:"id"`
		Command    string            `json:"command"`
		Argv       []string          `json:"argv"`
		Cwd        string            `json:"cwd"`
		Env        map[string]string `json:"env"`
		InheritEnv *bool             `json:"inheritEnv"`
		TimeoutMs  int64             `json:"timeoutMs"`
		PTY        bool              `json:"pty"`
		Rows       uint16            `json:"rows"`
		Cols       uint16            `json:"cols"`
		Background bool              `json:"background"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: err.Error()}
	}
	if p.Command == "" && len(p.Argv) == 0 {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: "command or argv is required"}
	}

	cwd := p.Cwd
	if cwd == "" {
		cwd = "/workspace"
	}
	resolvedCwd, err := resolveAndValidatePath(cwd, "/workspace", false)
	if err != nil {
		return nil, &RPCError{Code: ErrCodePermission, Message: err.Error()}
	}
	// Ensure cwd exists if it's /workspace
	if _, err := os.Stat(resolvedCwd); err != nil {
		return nil, &RPCError{Code: ErrCodeNotFound, Message: fmt.Sprintf("cwd does not exist: %s", resolvedCwd)}
	}

	var cmd *exec.Cmd
	if len(p.Argv) > 0 {
		cmd = exec.Command(p.Argv[0], p.Argv[1:]...)
	} else {
		shellBin := "/bin/bash"
		if _, err := os.Stat(shellBin); err != nil {
			shellBin = "/bin/sh"
		}
		cmd = exec.Command(shellBin, "-c", p.Command)
	}
	cmd.Dir = resolvedCwd

	inherit := true
	if p.InheritEnv != nil {
		inherit = *p.InheritEnv
	}
	envMap := make(map[string]string)
	if inherit {
		for _, kv := range os.Environ() {
			if idx := strings.IndexByte(kv, '='); idx > 0 {
				envMap[kv[:idx]] = kv[idx+1:]
			}
		}
	}
	if _, ok := envMap["HOME"]; !ok {
		envMap["HOME"] = "/home/agent"
	}
	if _, ok := envMap["PATH"]; !ok {
		envMap["PATH"] = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	}
	for k, v := range p.Env {
		if strings.ContainsAny(k, "\r\n=") || strings.ContainsAny(v, "\r\n") {
			continue
		}
		envMap[k] = v
	}
	envList := make([]string, 0, len(envMap))
	for k, v := range envMap {
		envList = append(envList, k+"="+v)
	}
	cmd.Env = envList

	pm.mu.Lock()
	pm.seq++
	procID := p.ID
	if procID == "" {
		procID = fmt.Sprintf("proc-%d", pm.seq)
	}
	pm.mu.Unlock()

	mp := &ManagedProcess{
		ID:         procID,
		Cmd:        cmd,
		Background: p.Background,
		doneCh:     make(chan struct{}),
	}

	var stdoutPipe, stderrPipe io.ReadCloser
	var ptmx, pts *os.File

	if p.PTY {
		rows := p.Rows
		cols := p.Cols
		if rows == 0 {
			rows = 24
		}
		if cols == 0 {
			cols = 80
		}
		ptmx, pts, err = openPTY(rows, cols)
		if err != nil {
			return nil, &RPCError{Code: ErrCodeSpawnError, Message: fmt.Sprintf("failed to open pty: %v", err)}
		}
		cmd.Stdin = pts
		cmd.Stdout = pts
		cmd.Stderr = pts
		cmd.SysProcAttr = &syscall.SysProcAttr{
			Setsid:  true,
			Setctty: true,
		}
		mp.PTYMaster = ptmx
	} else {
		cmd.SysProcAttr = &syscall.SysProcAttr{
			Setpgid: true,
		}
		stdinPipe, err := cmd.StdinPipe()
		if err != nil {
			return nil, &RPCError{Code: ErrCodeSpawnError, Message: err.Error()}
		}
		stdoutPipe, err = cmd.StdoutPipe()
		if err != nil {
			return nil, &RPCError{Code: ErrCodeSpawnError, Message: err.Error()}
		}
		stderrPipe, err = cmd.StderrPipe()
		if err != nil {
			return nil, &RPCError{Code: ErrCodeSpawnError, Message: err.Error()}
		}
		mp.StdinPipe = stdinPipe
	}

	if err := cmd.Start(); err != nil {
		if ptmx != nil {
			ptmx.Close()
		}
		if pts != nil {
			pts.Close()
		}
		return nil, &RPCError{Code: ErrCodeSpawnError, Message: err.Error()}
	}
	if pts != nil {
		pts.Close()
	}

	mp.PGID = cmd.Process.Pid

	pm.mu.Lock()
	pm.procs[procID] = mp
	pm.mu.Unlock()

	var wg sync.WaitGroup
	streamReader := func(streamName string, r io.Reader) {
		defer wg.Done()
		buf := make([]byte, 16*1024)
		for {
			n, err := r.Read(buf)
			if n > 0 {
				pm.emitFunc("exec.output", map[string]any{
					"id":         procID,
					"stream":     streamName,
					"dataBase64": base64.StdEncoding.EncodeToString(buf[:n]),
				})
			}
			if err != nil {
				break
			}
		}
	}

	if p.PTY {
		wg.Add(1)
		go streamReader("stdout", ptmx)
	} else {
		wg.Add(2)
		go streamReader("stdout", stdoutPipe)
		go streamReader("stderr", stderrPipe)
	}

	var timer *time.Timer
	if p.TimeoutMs > 0 {
		timer = time.AfterFunc(time.Duration(p.TimeoutMs)*time.Millisecond, func() {
			mp.mu.Lock()
			if mp.exited {
				mp.mu.Unlock()
				return
			}
			mp.timedOut = true
			mp.mu.Unlock()
			pm.killProcessGroup(mp, 2000)
		})
	}

	go func() {
		wg.Wait()
		waitErr := cmd.Wait()
		if timer != nil {
			timer.Stop()
		}
		if ptmx != nil {
			ptmx.Close()
		}
		exitCode := 0
		if waitErr != nil {
			if exitErr, ok := waitErr.(*exec.ExitError); ok {
				exitCode = exitErr.ExitCode()
			} else {
				exitCode = -1
			}
		}
		mp.mu.Lock()
		mp.exited = true
		mp.exitCode = exitCode
		timedOut := mp.timedOut
		killed := mp.killed
		mp.mu.Unlock()
		close(mp.doneCh)

		pm.emitFunc("exec.exit", map[string]any{
			"id":       procID,
			"exitCode": exitCode,
			"timedOut": timedOut,
			"killed":   killed,
		})

		// Keep process entry briefly then clean up
		time.AfterFunc(30*time.Second, func() {
			pm.mu.Lock()
			delete(pm.procs, procID)
			pm.mu.Unlock()
		})
	}()

	return map[string]any{
		"id":   procID,
		"pid":  cmd.Process.Pid,
		"pgid": mp.PGID,
	}, nil
}

func (pm *ProcessManager) handleExecWrite(params json.RawMessage) (any, *RPCError) {
	var p struct {
		ID         string `json:"id"`
		DataBase64 string `json:"dataBase64"`
		EOF        bool   `json:"eof"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: err.Error()}
	}
	pm.mu.Lock()
	mp, ok := pm.procs[p.ID]
	pm.mu.Unlock()
	if !ok {
		return nil, &RPCError{Code: ErrCodeNotFound, Message: "process not found"}
	}
	data, err := base64.StdEncoding.DecodeString(p.DataBase64)
	if err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: "invalid base64"}
	}
	if len(data) > 0 {
		if mp.PTYMaster != nil {
			if _, err := mp.PTYMaster.Write(data); err != nil {
				return nil, &RPCError{Code: ErrCodeInternal, Message: err.Error()}
			}
		} else if mp.StdinPipe != nil {
			if _, err := mp.StdinPipe.Write(data); err != nil {
				return nil, &RPCError{Code: ErrCodeInternal, Message: err.Error()}
			}
		}
	}
	if p.EOF && mp.StdinPipe != nil {
		_ = mp.StdinPipe.Close()
	}
	return map[string]any{"ok": true}, nil
}

func (pm *ProcessManager) handleExecResize(params json.RawMessage) (any, *RPCError) {
	var p struct {
		ID   string `json:"id"`
		Rows uint16 `json:"rows"`
		Cols uint16 `json:"cols"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: err.Error()}
	}
	pm.mu.Lock()
	mp, ok := pm.procs[p.ID]
	pm.mu.Unlock()
	if !ok {
		return nil, &RPCError{Code: ErrCodeNotFound, Message: "process not found"}
	}
	if mp.PTYMaster == nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: "process does not have a PTY"}
	}
	if err := setPTYSize(mp.PTYMaster, p.Rows, p.Cols); err != nil {
		return nil, &RPCError{Code: ErrCodeInternal, Message: err.Error()}
	}
	return map[string]any{"ok": true}, nil
}

func (pm *ProcessManager) handleExecKill(params json.RawMessage) (any, *RPCError) {
	var p struct {
		ID            string `json:"id"`
		GracePeriodMs int64  `json:"gracePeriodMs"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: err.Error()}
	}
	pm.mu.Lock()
	mp, ok := pm.procs[p.ID]
	pm.mu.Unlock()
	if !ok {
		return map[string]any{"ok": true, "alreadyExited": true}, nil
	}
	grace := p.GracePeriodMs
	if grace <= 0 {
		grace = 1500
	}
	mp.mu.Lock()
	mp.killed = true
	mp.mu.Unlock()
	pm.killProcessGroup(mp, grace)
	return map[string]any{"ok": true}, nil
}

func (pm *ProcessManager) killProcessGroup(mp *ManagedProcess, graceMs int64) {
	if mp.PGID <= 0 {
		return
	}
	// Send SIGTERM to entire process group (-pgid)
	_ = syscall.Kill(-mp.PGID, syscall.SIGTERM)
	select {
	case <-mp.doneCh:
		return
	case <-time.After(time.Duration(graceMs) * time.Millisecond):
		// Escalate to SIGKILL on entire process group
		_ = syscall.Kill(-mp.PGID, syscall.SIGKILL)
		<-mp.doneCh
	}
}

func (pm *ProcessManager) killAll() {
	pm.mu.Lock()
	list := make([]*ManagedProcess, 0, len(pm.procs))
	for _, mp := range pm.procs {
		list = append(list, mp)
	}
	pm.mu.Unlock()
	for _, mp := range list {
		mp.mu.Lock()
		exited := mp.exited
		mp.mu.Unlock()
		if !exited {
			pm.killProcessGroup(mp, 500)
		}
	}
}

// handleShellExec runs a command while preserving cwd and exported env vars across calls.
func (pm *ProcessManager) handleShellExec(params json.RawMessage) (any, *RPCError) {
	var p struct {
		Command   string            `json:"command"`
		Env       map[string]string `json:"env"`
		TimeoutMs int64             `json:"timeoutMs"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, &RPCError{Code: ErrCodeInvalidParams, Message: err.Error()}
	}
	pm.shell.mu.Lock()
	defer pm.shell.mu.Unlock()

	stateFile, err := os.CreateTemp("/tmp", "shell-state-*")
	if err != nil {
		return nil, &RPCError{Code: ErrCodeInternal, Message: err.Error()}
	}
	statePath := stateFile.Name()
	stateFile.Close()
	defer os.Remove(statePath)

	envFile, err := os.CreateTemp("/tmp", "shell-env-*")
	if err != nil {
		return nil, &RPCError{Code: ErrCodeInternal, Message: err.Error()}
	}
	envPath := envFile.Name()
	envFile.Close()
	defer os.Remove(envPath)

	wrapped := fmt.Sprintf("%s\n__ec=$?\npwd > %q\nenv -0 > %q 2>/dev/null || true\nexit $__ec", p.Command, statePath, envPath)

	mergedEnv := make(map[string]string)
	for k, v := range pm.shell.env {
		mergedEnv[k] = v
	}
	for k, v := range p.Env {
		mergedEnv[k] = v
	}

	shellBin := "/bin/bash"
	if _, err := os.Stat(shellBin); err != nil {
		shellBin = "/bin/sh"
	}
	cmd := exec.Command(shellBin, "-c", wrapped)
	cmd.Dir = pm.shell.cwd
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	envList := os.Environ()
	for k, v := range mergedEnv {
		envList = append(envList, k+"="+v)
	}
	cmd.Env = envList

	var outBuf strings.Builder
	cmd.Stdout = &outBuf
	cmd.Stderr = &outBuf

	if err := cmd.Start(); err != nil {
		return nil, &RPCError{Code: ErrCodeSpawnError, Message: err.Error()}
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()

	timedOut := false
	var waitErr error
	if p.TimeoutMs > 0 {
		select {
		case waitErr = <-done:
		case <-time.After(time.Duration(p.TimeoutMs) * time.Millisecond):
			timedOut = true
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
			time.Sleep(500 * time.Millisecond)
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			waitErr = <-done
		}
	} else {
		waitErr = <-done
	}

	if newCwdBytes, err := os.ReadFile(statePath); err == nil {
		newCwd := strings.TrimSpace(string(newCwdBytes))
		if newCwd != "" {
			if validated, err := resolveAndValidatePath(newCwd, "/workspace", false); err == nil {
				pm.shell.cwd = filepath.Clean(validated)
			}
		}
	}
	if newEnvBytes, err := os.ReadFile(envPath); err == nil && len(newEnvBytes) > 0 {
		entries := strings.Split(string(newEnvBytes), "\x00")
		for _, entry := range entries {
			if idx := strings.IndexByte(entry, '='); idx > 0 {
				k := entry[:idx]
				v := entry[idx+1:]
				if k != "_" && k != "PWD" && k != "OLDPWD" && k != "SHLVL" {
					pm.shell.env[k] = v
				}
			}
		}
	}

	exitCode := 0
	if waitErr != nil {
		if ee, ok := waitErr.(*exec.ExitError); ok {
			exitCode = ee.ExitCode()
		} else {
			exitCode = -1
		}
	}
	return map[string]any{
		"output":   outBuf.String(),
		"exitCode": exitCode,
		"timedOut": timedOut,
		"cwd":      pm.shell.cwd,
	}, nil
}
