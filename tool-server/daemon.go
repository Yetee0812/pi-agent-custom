package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

const defaultSocketPath = "/tmp/tool-server.sock"

func getSocketPath() string {
	if s := os.Getenv("TOOL_SERVER_SOCKET"); s != "" {
		return s
	}
	// Try /run/tool-server.sock if writable, otherwise /tmp/tool-server.sock
	if f, err := os.OpenFile("/run/.tool-server-probe", os.O_CREATE|os.O_WRONLY, 0o600); err == nil {
		f.Close()
		_ = os.Remove("/run/.tool-server-probe")
		return "/run/tool-server.sock"
	}
	return defaultSocketPath
}

type ClientConn struct {
	conn net.Conn
	mu   sync.Mutex
}

func (c *ClientConn) sendJSON(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	c.mu.Lock()
	defer c.mu.Unlock()
	_, err = c.conn.Write(b)
	return err
}

type Daemon struct {
	socketPath string
	startTime  time.Time
	clientsMu  sync.Mutex
	clients    map[*ClientConn]struct{}
	pm         *ProcessManager
}

func newDaemon(socketPath string) *Daemon {
	d := &Daemon{
		socketPath: socketPath,
		startTime:  time.Now(),
		clients:    make(map[*ClientConn]struct{}),
	}
	d.pm = newProcessManager(d.broadcastNotification)
	return d
}

func (d *Daemon) broadcastNotification(method string, params any) {
	notif := RPCNotification{
		JSONRPC: "2.0",
		Method:  method,
		Params:  params,
	}
	d.clientsMu.Lock()
	conns := make([]*ClientConn, 0, len(d.clients))
	for c := range d.clients {
		conns = append(conns, c)
	}
	d.clientsMu.Unlock()

	for _, c := range conns {
		_ = c.sendJSON(notif)
	}
}

func (d *Daemon) dispatch(req RPCRequest) RPCResponse {
	switch req.Method {
	case "health":
		fg, bg := d.pm.stats()
		return newSuccessResponse(req.ID, map[string]any{
			"status":           "ok",
			"uptimeMs":         time.Since(d.startTime).Milliseconds(),
			"activeForeground": fg,
			"activeBackground": bg,
			"pid":              os.Getpid(),
		})
	case "exec.start":
		res, rpcErr := d.pm.handleExecStart(req.Params)
		if rpcErr != nil {
			return newErrorResponse(req.ID, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		}
		return newSuccessResponse(req.ID, res)
	case "exec.write":
		res, rpcErr := d.pm.handleExecWrite(req.Params)
		if rpcErr != nil {
			return newErrorResponse(req.ID, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		}
		return newSuccessResponse(req.ID, res)
	case "exec.resize":
		res, rpcErr := d.pm.handleExecResize(req.Params)
		if rpcErr != nil {
			return newErrorResponse(req.ID, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		}
		return newSuccessResponse(req.ID, res)
	case "exec.kill":
		res, rpcErr := d.pm.handleExecKill(req.Params)
		if rpcErr != nil {
			return newErrorResponse(req.ID, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		}
		return newSuccessResponse(req.ID, res)
	case "exec.killAll":
		d.pm.killAll()
		return newSuccessResponse(req.ID, map[string]any{"ok": true})
	case "shell.exec":
		res, rpcErr := d.pm.handleShellExec(req.Params)
		if rpcErr != nil {
			return newErrorResponse(req.ID, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		}
		return newSuccessResponse(req.ID, res)
	case "shell.cwd":
		d.pm.shell.mu.Lock()
		cwd := d.pm.shell.cwd
		d.pm.shell.mu.Unlock()
		return newSuccessResponse(req.ID, map[string]any{"cwd": cwd})
	case "fs.read":
		res, rpcErr := handleFSRead(req.Params)
		if rpcErr != nil {
			return newErrorResponse(req.ID, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		}
		return newSuccessResponse(req.ID, res)
	case "fs.write":
		res, rpcErr := handleFSWrite(req.Params)
		if rpcErr != nil {
			return newErrorResponse(req.ID, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		}
		return newSuccessResponse(req.ID, res)
	case "fs.truncate":
		res, rpcErr := handleFSTruncate(req.Params)
		if rpcErr != nil {
			return newErrorResponse(req.ID, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		}
		return newSuccessResponse(req.ID, res)
	case "fs.stat":
		res, rpcErr := handleFSStat(req.Params)
		if rpcErr != nil {
			return newErrorResponse(req.ID, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		}
		return newSuccessResponse(req.ID, res)
	case "fs.list":
		res, rpcErr := handleFSList(req.Params)
		if rpcErr != nil {
			return newErrorResponse(req.ID, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		}
		return newSuccessResponse(req.ID, res)
	case "fs.mkdir":
		res, rpcErr := handleFSMkdir(req.Params)
		if rpcErr != nil {
			return newErrorResponse(req.ID, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		}
		return newSuccessResponse(req.ID, res)
	case "fs.remove":
		res, rpcErr := handleFSRemove(req.Params)
		if rpcErr != nil {
			return newErrorResponse(req.ID, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		}
		return newSuccessResponse(req.ID, res)
	case "fs.rename":
		res, rpcErr := handleFSRename(req.Params)
		if rpcErr != nil {
			return newErrorResponse(req.ID, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		}
		return newSuccessResponse(req.ID, res)
	case "fs.realpath":
		res, rpcErr := handleFSRealpath(req.Params)
		if rpcErr != nil {
			return newErrorResponse(req.ID, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		}
		return newSuccessResponse(req.ID, res)
	case "fs.temp":
		res, rpcErr := handleFSTemp(req.Params)
		if rpcErr != nil {
			return newErrorResponse(req.ID, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		}
		return newSuccessResponse(req.ID, res)
	default:
		return newErrorResponse(req.ID, ErrCodeMethodNotFound, fmt.Sprintf("unknown method: %s", req.Method), nil)
	}
}

func (d *Daemon) handleConn(raw net.Conn) {
	client := &ClientConn{conn: raw}
	d.clientsMu.Lock()
	d.clients[client] = struct{}{}
	d.clientsMu.Unlock()

	defer func() {
		d.clientsMu.Lock()
		delete(d.clients, client)
		d.clientsMu.Unlock()
		raw.Close()
	}()

	reader := bufio.NewReaderSize(raw, 256*1024)
	for {
		line, err := reader.ReadBytes('\n')
		if err != nil {
			if err != io.EOF {
				fmt.Fprintf(os.Stderr, "tool-server read error: %v\n", err)
			}
			return
		}
		var req RPCRequest
		if err := json.Unmarshal(line, &req); err != nil {
			_ = client.sendJSON(newErrorResponse(nil, ErrCodeParseError, err.Error(), nil))
			continue
		}
		go func(r RPCRequest) {
			resp := d.dispatch(r)
			_ = client.sendJSON(resp)
		}(req)
	}
}

func runDaemon() error {
	initAllowedRoots()
	// Ensure workspace & spill directories exist
	_ = os.MkdirAll("/workspace", 0o755)
	_ = os.MkdirAll("/home/agent", 0o755)
	_ = os.MkdirAll("/tmp/harness-spill", 0o755)

	sockPath := getSocketPath()
	_ = os.MkdirAll(filepath.Dir(sockPath), 0o755)
	_ = os.Remove(sockPath)

	listener, err := net.Listen("unix", sockPath)
	if err != nil {
		return fmt.Errorf("listen %s: %w", sockPath, err)
	}
	_ = os.Chmod(sockPath, 0o600)

	// Also write active socket path to /tmp/tool-server.sock.path so bridge always finds it
	_ = os.WriteFile("/tmp/tool-server.sock.path", []byte(sockPath), 0o600)

	d := newDaemon(sockPath)

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-sigCh
		d.pm.killAll()
		listener.Close()
		_ = os.Remove(sockPath)
		os.Exit(0)
	}()

	for {
		conn, err := listener.Accept()
		if err != nil {
			return err
		}
		go d.handleConn(conn)
	}
}

func runBridge() error {
	sockPath := os.Getenv("TOOL_SERVER_SOCKET")
	if sockPath == "" {
		if b, err := os.ReadFile("/tmp/tool-server.sock.path"); err == nil && len(b) > 0 {
			sockPath = string(b)
		} else {
			sockPath = defaultSocketPath
		}
	}
	var conn net.Conn
	var err error
	// Retry briefly in case daemon just started
	for i := 0; i < 40; i++ {
		conn, err = net.Dial("unix", sockPath)
		if err == nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if err != nil {
		return fmt.Errorf("connect to daemon %s: %w", sockPath, err)
	}
	defer conn.Close()

	done := make(chan error, 2)
	go func() {
		_, err := io.Copy(conn, os.Stdin)
		if uc, ok := conn.(*net.UnixConn); ok {
			_ = uc.CloseWrite()
		}
		done <- err
	}()
	go func() {
		_, err := io.Copy(os.Stdout, conn)
		done <- err
	}()

	<-done
	return nil
}
