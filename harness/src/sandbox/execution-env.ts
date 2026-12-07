import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
  err,
  ExecutionError,
  FileError,
  LineScanner,
  ok,
  StreamDecoder,
  type BinaryReader,
  type DirReader,
  type ExecutionEnv,
  type FileChange,
  type FileErrorCode,
  type FileInfo,
  type FileWatcher,
  type LineScan,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLine,
  type TextLineReader,
  type WatchTarget,
} from "@earendil-works/pi-durable/env";
import type { LazySandboxManager } from "./manager.js";
import { ToolServerRpcError } from "./rpc-client.js";

function mapRpcToFileError(e: unknown, targetPath?: string): FileError {
  if (e instanceof FileError) return e;
  if (e instanceof ToolServerRpcError) {
    let code: FileErrorCode = "unknown";
    switch (e.code) {
      case -32001:
        code = "not_found";
        break;
      case -32002:
        code = "permission_denied";
        break;
      case -32003:
        code = "is_directory";
        break;
      case -32004:
        code = "not_directory";
        break;
      case -32005:
        code = "invalid";
        break;
    }
    return new FileError(code, e.message, targetPath, e);
  }
  const msg = e instanceof Error ? e.message : String(e);
  return new FileError("unknown", msg, targetPath, e instanceof Error ? e : undefined);
}

/**
 * Implements `pi-durable`'s `ExecutionEnv` over a lazy-loaded Docker container via `tool-server`.
 * Constructing this class starts ZERO containers; Docker is only touched when a tool invokes
 * an actual filesystem or shell execution method.
 */
export class LazyDockerExecutionEnv implements ExecutionEnv {
  readonly id: string;
  cwd: string;

  constructor(
    private readonly sessionId: string,
    private readonly manager: LazySandboxManager,
    cwd = "/workspace",
  ) {
    this.id = `sandbox:${sessionId}`;
    this.cwd = cwd;
  }

  private resolvePosix(inputPath: string): string {
    if (path.posix.isAbsolute(inputPath)) return path.posix.normalize(inputPath);
    return path.posix.normalize(path.posix.join(this.cwd, inputPath));
  }

  async absolutePath(p: string, _context: Context): Promise<Result<string, FileError>> {
    return ok(this.resolvePosix(p));
  }

  async joinPath(parts: string[], _context: Context): Promise<Result<string, FileError>> {
    return ok(path.posix.join(...parts));
  }

  async readBinaryFile(p: string, context: Context): Promise<Result<Uint8Array, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "Aborted", p));
    this.manager.beginOp(this.sessionId);
    try {
      const handle = await this.manager.acquire(this.sessionId);
      const res = await handle.client.call<{ dataBase64: string }>("fs.read", {
        path: p,
        cwd: this.cwd,
      });
      return ok(new Uint8Array(Buffer.from(res.dataBase64, "base64")));
    } catch (e) {
      return err(mapRpcToFileError(e, p));
    } finally {
      this.manager.endOp(this.sessionId);
    }
  }

  async readTextFile(p: string, context: Context): Promise<Result<string, FileError>> {
    const bin = await this.readBinaryFile(p, context);
    if (!bin.ok) return bin;
    return ok(new TextDecoder("utf-8").decode(bin.value));
  }

  async readTextLines(
    p: string,
    options: { maxLines?: number } | undefined,
    context: Context,
  ): Promise<Result<string[], FileError>> {
    const textRes = await this.readTextFile(p, context);
    if (!textRes.ok) return textRes;
    const lines = textRes.value.split(/\r?\n/);
    if (options?.maxLines !== undefined) {
      return ok(lines.slice(0, options.maxLines));
    }
    return ok(lines);
  }

  async openTextLineReader(p: string, context: Context): Promise<Result<TextLineReader, FileError>> {
    const textRes = await this.readTextFile(p, context);
    if (!textRes.ok) return textRes;
    const raw = textRes.value;
    let offset = 0;
    let closed = false;

    const reader: TextLineReader = {
      async readLine(_ctx: Context): Promise<Result<TextLine | undefined, FileError>> {
        if (closed || offset >= raw.length) return ok(undefined);
        const nl = raw.indexOf("\n", offset);
        if (nl === -1) {
          const text = raw.slice(offset);
          offset = raw.length;
          return ok({ text, terminated: false });
        }
        const text = raw.slice(offset, nl);
        offset = nl + 1;
        return ok({ text, terminated: true });
      },
      async close(): Promise<void> {
        closed = true;
      },
    };
    return ok(reader);
  }

  async openBinaryReader(
    p: string,
    options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "Aborted", p));
    this.manager.beginOp(this.sessionId);
    try {
      const handle = await this.manager.acquire(this.sessionId);
      const stat = await handle.client.call<FileInfo>("fs.stat", {
        path: p,
        cwd: this.cwd,
        noFollow: Boolean(options?.noFollow),
      });
      if (stat.kind === "directory") {
        return err(new FileError("is_directory", "Path is a directory", p));
      }
      if (stat.kind !== "file") {
        return err(new FileError("invalid", `Unsupported file kind: ${stat.kind}`, p));
      }
      const res = await handle.client.call<{ dataBase64: string }>("fs.read", {
        path: p,
        cwd: this.cwd,
        noFollow: Boolean(options?.noFollow),
      });
      const bytes = new Uint8Array(Buffer.from(res.dataBase64, "base64"));
      const snapshotInfo: FileInfo = { ...stat, size: bytes.byteLength };

      const reader: BinaryReader = {
        async info(): Promise<Result<FileInfo, FileError>> {
          return ok(snapshotInfo);
        },
        async read(offset: number, length: number): Promise<Result<Uint8Array, FileError>> {
          const start = Math.max(0, Math.min(offset, bytes.byteLength));
          const end = Math.max(start, Math.min(start + length, bytes.byteLength));
          return ok(bytes.subarray(start, end));
        },
        async scanLines(scanOpts: {
          startLine: number;
          endLine?: number;
        }): Promise<Result<LineScan, FileError>> {
          const scanner = new LineScanner(scanOpts.startLine, scanOpts.endLine);
          scanner.push(bytes);
          return ok(scanner.finish());
        },
        async close(): Promise<void> {},
      };
      return ok(reader);
    } catch (e) {
      return err(mapRpcToFileError(e, p));
    } finally {
      this.manager.endOp(this.sessionId);
    }
  }

  async writeFile(
    p: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "Aborted", p));
    const quota = await this.manager.checkDiskQuota(this.sessionId);
    if (quota.exceeded) {
      return err(
        new FileError(
          "permission_denied",
          `Workspace disk quota exceeded (${Math.round(quota.usedBytes / 1024 / 1024)}MB / ${Math.round(quota.quotaBytes / 1024 / 1024)}MB)`,
          p,
        ),
      );
    }
    this.manager.beginOp(this.sessionId);
    try {
      const handle = await this.manager.acquire(this.sessionId);
      const buf = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
      await handle.client.call("fs.write", {
        path: p,
        cwd: this.cwd,
        dataBase64: buf.toString("base64"),
        append: false,
        createDirs: true,
      });
      return ok(undefined);
    } catch (e) {
      return err(mapRpcToFileError(e, p));
    } finally {
      this.manager.endOp(this.sessionId);
    }
  }

  async appendFile(
    p: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "Aborted", p));
    const quota = await this.manager.checkDiskQuota(this.sessionId);
    if (quota.exceeded) {
      return err(new FileError("permission_denied", "Workspace disk quota exceeded", p));
    }
    this.manager.beginOp(this.sessionId);
    try {
      const handle = await this.manager.acquire(this.sessionId);
      const buf = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
      await handle.client.call("fs.write", {
        path: p,
        cwd: this.cwd,
        dataBase64: buf.toString("base64"),
        append: true,
        createDirs: true,
      });
      return ok(undefined);
    } catch (e) {
      return err(mapRpcToFileError(e, p));
    } finally {
      this.manager.endOp(this.sessionId);
    }
  }

  async truncateFile(p: string, size: number, context: Context): Promise<Result<void, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "Aborted", p));
    this.manager.beginOp(this.sessionId);
    try {
      const handle = await this.manager.acquire(this.sessionId);
      await handle.client.call("fs.truncate", { path: p, cwd: this.cwd, size });
      return ok(undefined);
    } catch (e) {
      return err(mapRpcToFileError(e, p));
    } finally {
      this.manager.endOp(this.sessionId);
    }
  }

  async flushFile(_p: string, _context: Context): Promise<Result<void, FileError>> {
    return ok(undefined);
  }

  async renameFile(
    sourcePath: string,
    destinationPath: string,
    context: Context,
  ): Promise<Result<void, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "Aborted", sourcePath));
    this.manager.beginOp(this.sessionId);
    try {
      const handle = await this.manager.acquire(this.sessionId);
      await handle.client.call("fs.rename", {
        sourcePath,
        destinationPath,
        cwd: this.cwd,
      });
      return ok(undefined);
    } catch (e) {
      return err(mapRpcToFileError(e, sourcePath));
    } finally {
      this.manager.endOp(this.sessionId);
    }
  }

  async fileInfo(p: string, context: Context): Promise<Result<FileInfo, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "Aborted", p));
    this.manager.beginOp(this.sessionId);
    try {
      const handle = await this.manager.acquire(this.sessionId);
      const info = await handle.client.call<FileInfo>("fs.stat", { path: p, cwd: this.cwd });
      return ok(info);
    } catch (e) {
      return err(mapRpcToFileError(e, p));
    } finally {
      this.manager.endOp(this.sessionId);
    }
  }

  async listDir(p: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "Aborted", p));
    this.manager.beginOp(this.sessionId);
    try {
      const handle = await this.manager.acquire(this.sessionId);
      const res = await handle.client.call<{ entries: FileInfo[] }>("fs.list", {
        path: p,
        cwd: this.cwd,
      });
      return ok(res.entries ?? []);
    } catch (e) {
      return err(mapRpcToFileError(e, p));
    } finally {
      this.manager.endOp(this.sessionId);
    }
  }

  async openDirReader(p: string, context: Context): Promise<Result<DirReader, FileError>> {
    const listed = await this.listDir(p, context);
    if (!listed.ok) return listed;
    const all = listed.value;
    let idx = 0;
    let closed = false;
    const reader: DirReader = {
      async next(maxEntries: number): Promise<Result<{ entries: FileInfo[]; done: boolean }, FileError>> {
        if (closed || idx >= all.length) return ok({ entries: [], done: true });
        const entries = all.slice(idx, idx + Math.max(1, maxEntries));
        idx += entries.length;
        return ok({ entries, done: idx >= all.length });
      },
      async close(): Promise<void> {
        closed = true;
      },
    };
    return ok(reader);
  }

  async watch(
    _targets: readonly WatchTarget[],
    _onChange: (change: FileChange) => void,
    _context: Context,
  ): Promise<Result<FileWatcher, FileError>> {
    return err(new FileError("not_supported", "watch is not supported on Docker sandbox env"));
  }

  async canonicalPath(p: string, context: Context): Promise<Result<string, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "Aborted", p));
    this.manager.beginOp(this.sessionId);
    try {
      const handle = await this.manager.acquire(this.sessionId);
      const res = await handle.client.call<{ path: string }>("fs.realpath", {
        path: p,
        cwd: this.cwd,
      });
      return ok(res.path);
    } catch (e) {
      return err(mapRpcToFileError(e, p));
    } finally {
      this.manager.endOp(this.sessionId);
    }
  }

  async exists(p: string, context: Context): Promise<Result<boolean, FileError>> {
    const info = await this.fileInfo(p, context);
    if (info.ok) return ok(true);
    if (info.error.code === "not_found") return ok(false);
    return info;
  }

  async createDir(
    p: string,
    options: { recursive?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "Aborted", p));
    this.manager.beginOp(this.sessionId);
    try {
      const handle = await this.manager.acquire(this.sessionId);
      await handle.client.call("fs.mkdir", {
        path: p,
        cwd: this.cwd,
        recursive: Boolean(options?.recursive),
      });
      return ok(undefined);
    } catch (e) {
      return err(mapRpcToFileError(e, p));
    } finally {
      this.manager.endOp(this.sessionId);
    }
  }

  async remove(
    p: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "Aborted", p));
    this.manager.beginOp(this.sessionId);
    try {
      const handle = await this.manager.acquire(this.sessionId);
      await handle.client.call("fs.remove", {
        path: p,
        cwd: this.cwd,
        recursive: Boolean(options?.recursive),
        force: Boolean(options?.force),
      });
      return ok(undefined);
    } catch (e) {
      return err(mapRpcToFileError(e, p));
    } finally {
      this.manager.endOp(this.sessionId);
    }
  }

  async createTempDir(
    prefix: string | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "Aborted"));
    this.manager.beginOp(this.sessionId);
    try {
      const handle = await this.manager.acquire(this.sessionId);
      const res = await handle.client.call<{ path: string }>("fs.temp", {
        kind: "dir",
        prefix: prefix ?? "tmp-",
      });
      return ok(res.path);
    } catch (e) {
      return err(mapRpcToFileError(e));
    } finally {
      this.manager.endOp(this.sessionId);
    }
  }

  async createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "Aborted"));
    this.manager.beginOp(this.sessionId);
    try {
      const handle = await this.manager.acquire(this.sessionId);
      const res = await handle.client.call<{ path: string }>("fs.temp", {
        kind: "file",
        prefix: options?.prefix ?? "tmp-",
        suffix: options?.suffix ?? "",
      });
      return ok(res.path);
    } catch (e) {
      return err(mapRpcToFileError(e));
    } finally {
      this.manager.endOp(this.sessionId);
    }
  }

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    if (context.abortSignal?.aborted) {
      return err(new ExecutionError("aborted", "Command aborted before start"));
    }

    this.manager.beginOp(this.sessionId);
    try {
      const handle = await this.manager.acquire(this.sessionId);
      const procId = `exec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      const stdoutDecoder = new StreamDecoder();
      const stderrDecoder = new StreamDecoder();
      const collectedChunks: Buffer[] = [];
      let totalBytes = 0;
      let totalLines = 0;

      const execParams: Record<string, unknown> = {
        id: procId,
        cwd: options?.cwd ?? this.cwd,
        env: options?.env ?? {},
        inheritEnv: options?.inheritEnv ?? true,
      };
      if (Array.isArray(command)) {
        execParams.argv = [...command];
      } else {
        execParams.command = command;
      }
      if (options?.timeout !== undefined) {
        execParams.timeoutMs = Math.round(options.timeout * 1000);
      }

      return await new Promise<Result<ShellExecResult, ExecutionError>>((resolve) => {
        let settled = false;
        let aborted = false;

        const finish = (result: Result<ShellExecResult, ExecutionError>) => {
          if (settled) return;
          settled = true;
          off();
          context.abortSignal?.removeEventListener("abort", onAbort);
          resolve(result);
        };

        const onAbort = () => {
          aborted = true;
          void handle.client.call("exec.kill", { id: procId, gracePeriodMs: 1000 }, 5_000).catch(() => {});
        };

        if (context.abortSignal) {
          context.abortSignal.addEventListener("abort", onAbort, { once: true });
        }

        const off = handle.client.onNotification((method, params) => {
          if (params.id !== procId) return;
          if (method === "exec.output") {
            const stream = params.stream === "stderr" ? "stderr" : "stdout";
            const rawBuf = Buffer.from(String(params.dataBase64 ?? ""), "base64");
            if (options?.spill) {
              collectedChunks.push(rawBuf);
              totalBytes += rawBuf.byteLength;
              for (const b of rawBuf) {
                if (b === 10) totalLines++;
              }
            }
            const decoder = stream === "stderr" ? stderrDecoder : stdoutDecoder;
            const text = decoder.decode(rawBuf);
            if (text && options?.onOutput) {
              try {
                options.onOutput(text, context, { stream });
              } catch {
                // ignore callback errors
              }
            }
          } else if (method === "exec.exit") {
            // Flush trailing bytes from decoders
            const tailOut = stdoutDecoder.decode();
            if (tailOut && options?.onOutput) options.onOutput(tailOut, context, { stream: "stdout" });
            const tailErr = stderrDecoder.decode();
            if (tailErr && options?.onOutput) options.onOutput(tailErr, context, { stream: "stderr" });

            const exitCode = Number(params.exitCode ?? -1);
            const timedOut = Boolean(params.timedOut);
            const killed = Boolean(params.killed);

            const finalize = async () => {
              let spillPath: string | undefined;
              if (
                options?.spill &&
                (totalBytes > options.spill.afterBytes || totalLines > options.spill.afterLines)
              ) {
                try {
                  const tmp = await handle.client.call<{ path: string }>("fs.temp", {
                    kind: "file",
                    prefix: "bash-spill-",
                    suffix: ".log",
                  });
                  const combined = Buffer.concat(collectedChunks);
                  await handle.client.call("fs.write", {
                    path: tmp.path,
                    cwd: this.cwd,
                    dataBase64: combined.toString("base64"),
                    createDirs: true,
                  });
                  spillPath = tmp.path;
                } catch {
                  // best effort spill
                }
              }

              if (aborted || context.abortSignal?.aborted) {
                const e = new ExecutionError("aborted", "Command aborted");
                if (spillPath) e.spillPath = spillPath;
                finish(err(e));
              } else if (timedOut) {
                const e = new ExecutionError("timeout", "Command timed out");
                if (spillPath) e.spillPath = spillPath;
                finish(err(e));
              } else if (killed) {
                const e = new ExecutionError("aborted", "Command killed");
                if (spillPath) e.spillPath = spillPath;
                finish(err(e));
              } else {
                finish(ok({ exitCode, ...(spillPath ? { spillPath } : {}) }));
              }
            };
            void finalize();
          }
        });

        handle.client
          .call("exec.start", execParams, 30_000)
          .catch((e) => {
            const msg = e instanceof Error ? e.message : String(e);
            const code =
              e instanceof ToolServerRpcError && e.code === -32010 ? "spawn_error" : "unknown";
            finish(err(new ExecutionError(code, msg, e instanceof Error ? e : undefined)));
          });
      });
    } catch (e) {
      return err(
        new ExecutionError(
          "unknown",
          e instanceof Error ? e.message : String(e),
          e instanceof Error ? e : undefined,
        ),
      );
    } finally {
      this.manager.endOp(this.sessionId);
    }
  }

  async cleanup(_context: Context): Promise<void> {
    await this.manager.killActiveProcesses(this.sessionId);
  }
}
