import fs from "node:fs";
import path from "node:path";
import type { SandboxConfig } from "../config/schema.js";
import type { ControlPlaneRepository } from "../store/repositories.js";
import type { EnvironmentVersion, SandboxStatus, SessionRecord } from "../store/types.js";
import type { DockerClient } from "./docker.js";
import type { EnvironmentBuilder } from "./env-builder.js";
import { ToolServerBridgeClient } from "./rpc-client.js";

export interface SandboxHandle {
  sessionId: string;
  containerId: string;
  client: ToolServerBridgeClient;
  envVersion: EnvironmentVersion;
}

interface ManagedSandbox {
  sessionId: string;
  containerId: string | null;
  client: ToolServerBridgeClient | null;
  status: SandboxStatus;
  lastUsedAt: number;
  activeForegroundOps: number;
  consecutiveFailures: number;
  envVersion?: EnvironmentVersion;
}

export type SandboxStatusListener = (
  sessionId: string,
  status: SandboxStatus,
  detail?: string,
) => void | Promise<void>;

export class LazySandboxManager {
  private readonly sandboxes = new Map<string, ManagedSandbox>();
  private readonly inFlightAcquire = new Map<string, Promise<SandboxHandle>>();
  private readonly statusListeners = new Set<SandboxStatusListener>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private cachedArch: "amd64" | "arm64" | null = null;
  private readonly maxConsecutiveFailures = 3;

  constructor(
    private readonly docker: DockerClient,
    private readonly builder: EnvironmentBuilder,
    private readonly repo: ControlPlaneRepository,
    private readonly config: SandboxConfig,
    private readonly localDataDir?: string,
  ) {}

  onStatusChange(listener: SandboxStatusListener): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private async setStatus(sessionId: string, status: SandboxStatus, detail?: string): Promise<void> {
    const entry = this.getOrCreateEntry(sessionId);
    const prev = entry.status;
    entry.status = status;
    await this.repo.updateSessionSandboxStatus(sessionId, status).catch(() => {});
    if (prev !== status) {
      for (const listener of this.statusListeners) {
        try {
          await listener(sessionId, status, detail);
        } catch {
          // ignore listener errors
        }
      }
    }
  }

  private getOrCreateEntry(sessionId: string): ManagedSandbox {
    let entry = this.sandboxes.get(sessionId);
    if (!entry) {
      entry = {
        sessionId,
        containerId: null,
        client: null,
        status: "cold",
        lastUsedAt: Date.now(),
        activeForegroundOps: 0,
        consecutiveFailures: 0,
      };
      this.sandboxes.set(sessionId, entry);
    }
    return entry;
  }

  getStatus(sessionId: string): SandboxStatus {
    return this.sandboxes.get(sessionId)?.status ?? "cold";
  }

  startReaper(intervalMs = 10_000): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      void this.reapIdleSandboxes();
    }, intervalMs);
    this.sweepTimer.unref();
  }

  stopReaper(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /**
   * Scans containers matching `harness.instance` on Brain startup:
   * - Adopts containers belonging to active sessions
   * - Removes orphaned/archived containers
   */
  async recoverOrphanContainers(): Promise<{ adopted: string[]; removed: string[] }> {
    const adopted: string[] = [];
    const removed: string[] = [];
    let containers;
    try {
      containers = await this.docker.listContainersByLabel(
        `harness.instance=${this.config.instance_id}`,
      );
    } catch {
      return { adopted, removed };
    }

    for (const c of containers) {
      const sessionId = c.labels["harness.session_id"];
      if (!sessionId) {
        await this.docker.removeContainer(c.id);
        removed.push(c.id);
        continue;
      }
      const session = await this.repo.getSession(sessionId);
      if (!session || session.status === "archived") {
        await this.docker.removeContainer(c.id);
        removed.push(c.id);
        continue;
      }

      const envVersion = await this.repo.getEnvironmentVersion(
        session.environment_id,
        session.environment_version,
      );
      const entry = this.getOrCreateEntry(sessionId);
      entry.containerId = c.id;
      entry.envVersion = envVersion;
      entry.lastUsedAt = Date.now();

      if (c.state === "running") {
        try {
          const client = new ToolServerBridgeClient(this.docker, c.id);
          await client.connect();
          entry.client = client;
          await this.setStatus(sessionId, "running", "recovered_running_container");
          adopted.push(sessionId);
        } catch {
          await this.docker.removeContainer(c.id);
          entry.containerId = null;
          entry.client = null;
          await this.setStatus(sessionId, "destroyed", "unhealthy_orphan_removed");
          removed.push(c.id);
        }
      } else if (c.state === "paused") {
        await this.setStatus(sessionId, "paused", "recovered_paused_container");
        adopted.push(sessionId);
      } else {
        await this.docker.removeContainer(c.id);
        entry.containerId = null;
        await this.setStatus(sessionId, "destroyed", "exited_orphan_removed");
        removed.push(c.id);
      }
    }

    return { adopted, removed };
  }

  /**
   * Acquires a ready SandboxHandle for the session with Singleflight concurrency deduplication.
   */
  async acquire(sessionId: string): Promise<SandboxHandle> {
    const existing = this.inFlightAcquire.get(sessionId);
    if (existing) return existing;

    const entry = this.getOrCreateEntry(sessionId);
    if (entry.status === "running" && entry.containerId && entry.client && entry.envVersion) {
      entry.lastUsedAt = Date.now();
      // Verify container still alive quickly if bridge dropped
      try {
        await entry.client.call("health", {}, 5_000);
        return {
          sessionId,
          containerId: entry.containerId,
          client: entry.client,
          envVersion: entry.envVersion,
        };
      } catch {
        // Container might have been killed externally (`docker rm`); fall through to restart!
        entry.client.close();
        entry.client = null;
        const state = await this.docker.inspectContainerState(entry.containerId);
        if (!state) {
          entry.containerId = null;
          await this.setStatus(sessionId, "destroyed", "container_missing");
        }
      }
    }

    const promise = this.doAcquire(sessionId).finally(() => {
      this.inFlightAcquire.delete(sessionId);
    });
    this.inFlightAcquire.set(sessionId, promise);
    return promise;
  }

  beginOp(sessionId: string): void {
    const entry = this.getOrCreateEntry(sessionId);
    entry.activeForegroundOps++;
    entry.lastUsedAt = Date.now();
  }

  endOp(sessionId: string): void {
    const entry = this.getOrCreateEntry(sessionId);
    entry.activeForegroundOps = Math.max(0, entry.activeForegroundOps - 1);
    entry.lastUsedAt = Date.now();
  }

  private async doAcquire(sessionId: string): Promise<SandboxHandle> {
    const entry = this.getOrCreateEntry(sessionId);
    const session = await this.repo.getSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (session.status === "archived") {
      throw new Error(`Session is archived: ${sessionId}`);
    }
    const envVersion = await this.repo.getEnvironmentVersion(
      session.environment_id,
      session.environment_version,
    );
    if (!envVersion) {
      throw new Error(
        `Environment version not found: ${session.environment_id}@v${session.environment_version}`,
      );
    }

    // Fast path: unpause paused container
    if (entry.status === "paused" && entry.containerId) {
      const state = await this.docker.inspectContainerState(entry.containerId);
      if (state === "paused") {
        await this.evictIfAtCapacity(sessionId);
        await this.docker.unpauseContainer(entry.containerId);
        const client = new ToolServerBridgeClient(this.docker, entry.containerId);
        await client.connect();
        entry.client = client;
        entry.envVersion = envVersion;
        entry.lastUsedAt = Date.now();
        entry.consecutiveFailures = 0;
        await this.setStatus(sessionId, "running", "unpaused");
        return {
          sessionId,
          containerId: entry.containerId,
          client,
          envVersion,
        };
      }
      // Container disappeared while paused
      entry.containerId = null;
      await this.setStatus(sessionId, "destroyed", "paused_container_missing");
    }

    if (entry.status === "failed" && entry.consecutiveFailures >= this.maxConsecutiveFailures) {
      throw new Error(
        `Sandbox startup exceeded retry limit (${this.maxConsecutiveFailures}) for session ${sessionId}`,
      );
    }

    await this.setStatus(sessionId, "starting");
    try {
      await this.evictIfAtCapacity(sessionId);
      const { imageTag } = await this.builder.ensureImageBuilt(envVersion);
      const toolServerBin = await this.resolveToolServerBinary();

      // Ensure host persistence dirs exist and are writable by non-root container user
      fs.mkdirSync(session.workspace_dir, { recursive: true });
      fs.mkdirSync(session.home_dir, { recursive: true });
      try {
        fs.chmodSync(session.workspace_dir, 0o777);
        fs.chmodSync(session.home_dir, 0o777);
      } catch {
        // best effort
      }

      const runArgs = this.buildDockerRunArgs(session, envVersion, imageTag, toolServerBin);
      const containerId = await this.docker.runDetachedContainer(runArgs);
      const client = new ToolServerBridgeClient(this.docker, containerId);

      // Wait until tool-server daemon health check succeeds
      await this.waitForHealth(client, this.config.startup_timeout_ms);

      // If exclude_init_script is true and init_script exists, execute dynamically on startup
      if (envVersion.exclude_init_script && envVersion.init_script?.trim()) {
        await this.runDynamicInitScript(client, envVersion.init_script, envVersion.environment);
      }

      entry.containerId = containerId;
      entry.client = client;
      entry.envVersion = envVersion;
      entry.lastUsedAt = Date.now();
      entry.consecutiveFailures = 0;
      await this.setStatus(sessionId, "running", "started");

      return {
        sessionId,
        containerId,
        client,
        envVersion,
      };
    } catch (err) {
      entry.consecutiveFailures++;
      const msg = err instanceof Error ? err.message : String(err);
      await this.setStatus(sessionId, "failed", msg);
      throw err;
    }
  }

  private toHostMountPath(localPath: string): string {
    const absLocal = path.resolve(localPath);
    if (this.config.host_data_dir && this.localDataDir) {
      const absLocalData = path.resolve(this.localDataDir);
      if (absLocal === absLocalData || absLocal.startsWith(absLocalData + path.sep)) {
        const rel = path.relative(absLocalData, absLocal);
        return path.posix.join(this.config.host_data_dir.replace(/\\/g, "/"), rel.replace(/\\/g, "/"));
      }
    }
    return absLocal;
  }

  private toHostToolServerPath(localBinPath: string): string {
    const absLocal = path.resolve(localBinPath);
    if (this.config.host_tool_server_dir) {
      const filename = path.basename(absLocal);
      return path.posix.join(this.config.host_tool_server_dir.replace(/\\/g, "/"), filename);
    }
    return absLocal;
  }

  private buildDockerRunArgs(
    session: SessionRecord,
    envVersion: EnvironmentVersion,
    imageTag: string,
    toolServerBin: string,
  ): string[] {
    const hostWorkspace = this.toHostMountPath(session.workspace_dir);
    const hostHome = this.toHostMountPath(session.home_dir);
    const hostToolBin = this.toHostToolServerPath(toolServerBin);

    const args: string[] = [
      "--init",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--cpus",
      String(envVersion.spec.cpus),
      "--memory",
      `${envVersion.spec.memory_mb}m`,
      "--pids-limit",
      String(envVersion.spec.pids_limit),
      "--workdir",
      "/workspace",
      "-e",
      "HOME=/home/agent",
      "-v",
      `${hostWorkspace}:/workspace`,
      "-v",
      `${hostHome}:/home/agent`,
      "-v",
      `${hostToolBin}:/usr/local/bin/tool-server:ro`,
      "--label",
      `harness.session_id=${session.id}`,
      "--label",
      `harness.instance=${this.config.instance_id}`,
      "--label",
      `harness.image_hash=${envVersion.image_hash}`,
      "--name",
      `harness-${session.id}-${Date.now().toString(36)}`,
    ];

    // Non-root user baseline (PRD section 5.1); never run sandbox as uid 0 even if Brain runs as root inside Docker
    const hostUid =
      process.platform === "linux" && typeof process.getuid === "function" ? process.getuid() : 0;
    const hostGid =
      process.platform === "linux" && typeof process.getgid === "function" ? process.getgid() : 0;
    if (hostUid > 0 && hostGid > 0) {
      args.push("--user", `${hostUid}:${hostGid}`);
    } else {
      args.push("--user", "1000:1000");
    }

    // Network isolation (default: none)
    if (envVersion.networking.mode === "none") {
      args.push("--network", "none");
    }

    // Runtime environment variables (never baked into image)
    for (const [k, v] of Object.entries(envVersion.environment)) {
      if (!/[\r\n=]/.test(k) && !/[\r\n]/.test(v)) {
        args.push("-e", `${k}=${v}`);
      }
    }

    args.push(imageTag, "/usr/local/bin/tool-server", "daemon");
    return args;
  }

  private async waitForHealth(client: ToolServerBridgeClient, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        await client.connect();
        await client.call("health", {}, 5_000);
        return;
      } catch (err) {
        lastError = err;
        client.close();
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    throw new Error(
      `Sandbox tool-server health check timed out after ${timeoutMs}ms: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }

  private async runDynamicInitScript(
    client: ToolServerBridgeClient,
    script: string,
    env: Record<string, string>,
  ): Promise<void> {
    const procId = `init-${Date.now()}`;
    await new Promise<void>((resolve, reject) => {
      const off = client.onNotification((method, params) => {
        if (method === "exec.exit" && params.id === procId) {
          off();
          const code = Number(params.exitCode ?? 0);
          if (code === 0) resolve();
          else reject(new Error(`Dynamic init_script exited with code ${code}`));
        }
      });
      client
        .call("exec.start", {
          id: procId,
          command: script,
          cwd: "/workspace",
          env,
          timeoutMs: 120_000,
        })
        .catch((err) => {
          off();
          reject(err);
        });
    });
  }

  private async resolveToolServerBinary(): Promise<string> {
    if (!this.cachedArch) {
      const info = await this.docker.detectPlatform();
      this.cachedArch = info.arch;
    }
    const binPath = path.resolve(
      this.config.tool_server_dir,
      `tool-server-linux-${this.cachedArch}`,
    );
    if (!fs.existsSync(binPath)) {
      throw new Error(
        `tool-server binary not found at ${binPath}. Run "npm run build:tool-server" first.`,
      );
    }
    return binPath;
  }

  private async evictIfAtCapacity(excludingSessionId: string): Promise<void> {
    const running = [...this.sandboxes.values()]
      .filter(
        (s) =>
          s.sessionId !== excludingSessionId &&
          s.status === "running" &&
          s.activeForegroundOps === 0,
      )
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);

    if (running.length < this.config.max_running_sandboxes) return;

    const toEvict = running.slice(0, running.length - this.config.max_running_sandboxes + 1);
    for (const victim of toEvict) {
      try {
        await this.pause(victim.sessionId);
      } catch {
        await this.destroy(victim.sessionId);
      }
    }
  }

  async pause(sessionId: string): Promise<void> {
    const entry = this.sandboxes.get(sessionId);
    if (!entry || entry.status !== "running" || !entry.containerId) return;
    if (entry.activeForegroundOps > 0) return;

    // Check daemon for active foreground or background processes
    if (entry.client) {
      try {
        const health = await entry.client.call<{
          activeForeground?: number;
          activeBackground?: number;
        }>("health", {}, 3_000);
        if ((health.activeForeground ?? 0) > 0 || (health.activeBackground ?? 0) > 0) {
          return; // Do not pause while foreground or background processes are running
        }
      } catch {
        // Proceed to close & inspect
      }
      entry.client.close();
      entry.client = null;
    }

    await this.docker.pauseContainer(entry.containerId);
    await this.setStatus(sessionId, "paused", "idle_pause");
  }

  async destroy(sessionId: string, reason = "destroy"): Promise<void> {
    const entry = this.sandboxes.get(sessionId);
    if (!entry) return;
    if (entry.client) {
      entry.client.close();
      entry.client = null;
    }
    if (entry.containerId) {
      await this.docker.removeContainer(entry.containerId);
      entry.containerId = null;
    }
    if (entry.status !== "cold" && entry.status !== "destroyed") {
      await this.setStatus(sessionId, "destroyed", reason);
    }
  }

  async killActiveProcesses(sessionId: string): Promise<void> {
    const entry = this.sandboxes.get(sessionId);
    if (!entry || entry.status !== "running" || !entry.client) return;
    try {
      await entry.client.call("exec.killAll", {}, 5_000);
    } catch {
      // ignore if container died
    }
  }

  async reapIdleSandboxes(): Promise<void> {
    const now = Date.now();
    const pauseMs = this.config.idle_pause_sec * 1000;
    const destroyMs = this.config.idle_destroy_sec * 1000;

    for (const entry of this.sandboxes.values()) {
      const idleMs = now - entry.lastUsedAt;
      if (entry.status === "running" && entry.activeForegroundOps === 0) {
        if (idleMs >= destroyMs) {
          await this.destroy(entry.sessionId, "idle_destroy").catch(() => {});
        } else if (idleMs >= pauseMs) {
          await this.pause(entry.sessionId).catch(() => {});
        }
      } else if (entry.status === "paused" && idleMs >= destroyMs) {
        await this.destroy(entry.sessionId, "idle_destroy").catch(() => {});
      }
    }
  }

  /**
   * Checks whether a session's persisted workspace + home directories exceed disk_quota_mb.
   */
  async checkDiskQuota(sessionId: string): Promise<{ exceeded: boolean; usedBytes: number; quotaBytes: number }> {
    const session = await this.repo.getSession(sessionId);
    if (!session) return { exceeded: false, usedBytes: 0, quotaBytes: Infinity };
    const envVersion = await this.repo.getEnvironmentVersion(
      session.environment_id,
      session.environment_version,
    );
    const quotaMb = envVersion?.spec.disk_quota_mb ?? this.config.default_disk_quota_mb;
    const quotaBytes = quotaMb * 1024 * 1024;
    const usedBytes =
      computeDirSizeBytes(session.workspace_dir) + computeDirSizeBytes(session.home_dir);
    return { exceeded: usedBytes > quotaBytes, usedBytes, quotaBytes };
  }

  async shutdownAll(): Promise<void> {
    this.stopReaper();
    for (const entry of this.sandboxes.values()) {
      entry.client?.close();
    }
  }
}

function computeDirSizeBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      try {
        if (e.isDirectory()) {
          stack.push(full);
        } else if (e.isFile()) {
          total += fs.statSync(full).size;
        }
      } catch {
        // ignore transient files
      }
    }
  }
  return total;
}
