import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface DockerContainerInfo {
  id: string;
  name: string;
  state: string; // running, paused, exited, created, dead
  labels: Record<string, string>;
}

export class DockerClient {
  async runCommand(args: string[], opts?: { timeoutMs?: number }): Promise<{ stdout: string; stderr: string }> {
    const { stdout, stderr } = await execFileAsync("docker", args, {
      timeout: opts?.timeoutMs ?? 60_000,
      // timeout 触发时默认只发 SIGTERM；docker CLI 等待网络响应时不响应它，
      // 实测会挂满上层超时（30s+）。SIGKILL 保证超时真的终止子进程。
      killSignal: "SIGKILL",
      maxBuffer: 10 * 1024 * 1024,
    });
    return { stdout: stdout.toString(), stderr: stderr.toString() };
  }

  async detectPlatform(): Promise<{ os: string; arch: "amd64" | "arm64"; platform: string }> {
    const { stdout } = await this.runCommand(["info", "--format", "{{.OSType}}/{{.Architecture}}"]);
    const raw = stdout.trim().toLowerCase();
    const arch: "amd64" | "arm64" = raw.includes("arm64") || raw.includes("aarch64") ? "arm64" : "amd64";
    return { os: "linux", arch, platform: `linux/${arch}` };
  }

  async imageExists(imageRef: string): Promise<boolean> {
    try {
      await this.runCommand(["image", "inspect", imageRef]);
      return true;
    } catch {
      return false;
    }
  }

  async resolveImageDigest(imageRef: string): Promise<string | null> {
    // daemon 不可达时 digest 必然拿不到；跳过 manifest inspect，避免它直连
    // registry 在离线/受限网络上挂满 30s（createEnvironment 每次都要调它）。
    try {
      await this.runCommand(["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 5_000 });
    } catch {
      return null;
    }
    try {
      const { stdout } = await this.runCommand([
        "image",
        "inspect",
        "--format",
        "{{index .RepoDigests 0}}",
        imageRef,
      ]);
      const digest = stdout.trim();
      if (digest && digest !== "<no value>") return digest;
    } catch {
      // Not local yet; try manifest inspect (best effort, may fail offline)
    }
    try {
      const { stdout } = await this.runCommand([
        "manifest",
        "inspect",
        "--verbose",
        imageRef,
      ], { timeoutMs: 15_000 });
      const parsed = JSON.parse(stdout) as unknown;
      if (Array.isArray(parsed) && parsed[0]?.Descriptor?.digest) {
        return `${imageRef.split(":")[0]}@${parsed[0].Descriptor.digest}`;
      }
      if (parsed && typeof parsed === "object" && "Descriptor" in parsed) {
        const d = (parsed as { Descriptor?: { digest?: string } }).Descriptor?.digest;
        if (d) return `${imageRef.split(":")[0]}@${d}`;
      }
    } catch {
      // Fallback to local image ID if present
    }
    try {
      const { stdout } = await this.runCommand(["image", "inspect", "--format", "{{.Id}}", imageRef]);
      const id = stdout.trim();
      return id || null;
    } catch {
      return null;
    }
  }

  async pullImage(imageRef: string): Promise<void> {
    await this.runCommand(["pull", imageRef], { timeoutMs: 300_000 });
  }

  buildImageStream(args: {
    contextDir: string;
    tag: string;
    dockerfilePath?: string;
    platform?: string;
    secrets?: Array<{ id: string; src: string }>;
    onLog?: (chunk: string) => void;
  }): Promise<void> {
    return new Promise((resolve, reject) => {
      const cmdArgs = ["build", "-t", args.tag];
      if (args.dockerfilePath) cmdArgs.push("-f", args.dockerfilePath);
      if (args.platform) cmdArgs.push("--platform", args.platform);
      for (const secret of args.secrets ?? []) {
        cmdArgs.push("--secret", `id=${secret.id},src=${secret.src}`);
      }
      cmdArgs.push(args.contextDir);

      const child = spawn("docker", cmdArgs, {
        env: { ...process.env, DOCKER_BUILDKIT: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stderrTail = "";
      child.stdout.on("data", (d: Buffer) => args.onLog?.(d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => {
        const str = d.toString("utf8");
        stderrTail = (stderrTail + str).slice(-4000);
        args.onLog?.(str);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`docker build exited with code ${code}: ${stderrTail}`));
      });
    });
  }

  async runDetachedContainer(args: string[]): Promise<string> {
    const { stdout } = await this.runCommand(["run", "-d", ...args], { timeoutMs: 60_000 });
    return stdout.trim();
  }

  spawnExecBridge(containerId: string, cmd: string[]): ChildProcess {
    return spawn("docker", ["exec", "-i", containerId, ...cmd], {
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  async execOneShot(containerId: string, cmd: string[], timeoutMs = 60_000): Promise<{ stdout: string; stderr: string }> {
    return this.runCommand(["exec", containerId, ...cmd], { timeoutMs });
  }

  async pauseContainer(containerId: string): Promise<void> {
    await this.runCommand(["pause", containerId]);
  }

  async unpauseContainer(containerId: string): Promise<void> {
    await this.runCommand(["unpause", containerId]);
  }

  async removeContainer(containerId: string): Promise<void> {
    try {
      await this.runCommand(["rm", "-f", containerId]);
    } catch {
      // Already removed
    }
  }

  async inspectContainerState(containerId: string): Promise<string | null> {
    try {
      const { stdout } = await this.runCommand(["inspect", "--format", "{{.State.Status}}", containerId]);
      return stdout.trim();
    } catch {
      return null;
    }
  }

  async listContainersByLabel(labelFilter: string): Promise<DockerContainerInfo[]> {
    const { stdout } = await this.runCommand([
      "ps",
      "-a",
      "--filter",
      `label=${labelFilter}`,
      "--format",
      "{{json .}}",
    ]);
    const lines = stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const out: DockerContainerInfo[] = [];
    for (const line of lines) {
      const raw = JSON.parse(line) as { ID?: string; Names?: string; State?: string; Labels?: string };
      const labels: Record<string, string> = {};
      if (raw.Labels) {
        for (const pair of raw.Labels.split(",")) {
          const idx = pair.indexOf("=");
          if (idx > 0) labels[pair.slice(0, idx)] = pair.slice(idx + 1);
        }
      }
      out.push({
        id: raw.ID ?? "",
        name: raw.Names ?? "",
        state: (raw.State ?? "").toLowerCase(),
        labels,
      });
    }
    return out;
  }

  async listLocalEnvImages(repoPrefix = "local-harness-env"): Promise<Array<{ tag: string; id: string; createdAt: string }>> {
    const { stdout } = await this.runCommand([
      "images",
      repoPrefix,
      "--format",
      "{{.Repository}}:{{.Tag}}\t{{.ID}}\t{{.CreatedAt}}",
    ]);
    return stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const [tag = "", id = "", createdAt = ""] = line.split("\t");
        return { tag, id, createdAt };
      });
  }

  async removeImage(tag: string): Promise<void> {
    try {
      await this.runCommand(["rmi", tag]);
    } catch {
      // Ignore if in use
    }
  }
}
