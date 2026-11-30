import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ControlPlaneRepository } from "../store/repositories.js";
import type {
  EnvironmentBuildRecord,
  EnvironmentPackages,
  EnvironmentVersion,
} from "../store/types.js";
import type { DockerClient } from "./docker.js";

export const DOCKERFILE_TEMPLATE_VERSION = "v1";

export interface ImageHashInput {
  base_image_digest: string;
  packages: EnvironmentPackages;
  init_script: string | null;
  exclude_init_script: boolean;
  dockerfile_template_version?: string;
  platform: string;
}

function canonicalSortArray(arr?: string[]): string[] {
  if (!arr || arr.length === 0) return [];
  return [...arr].map((s) => s.trim()).filter(Boolean).sort();
}

export function computeEnvironmentImageHash(input: ImageHashInput): {
  image_hash: string;
  image_tag: string;
} {
  const canonicalObj = {
    base_image_digest: input.base_image_digest,
    dockerfile_template_version: input.dockerfile_template_version ?? DOCKERFILE_TEMPLATE_VERSION,
    init_script: input.exclude_init_script ? "" : (input.init_script ?? ""),
    packages: {
      apt: canonicalSortArray(input.packages.apt),
      cargo: canonicalSortArray(input.packages.cargo),
      gem: canonicalSortArray(input.packages.gem),
      go: canonicalSortArray(input.packages.go),
      npm: canonicalSortArray(input.packages.npm),
      pip: canonicalSortArray(input.packages.pip),
    },
    platform: input.platform,
  };
  const hash = crypto.createHash("sha256").update(JSON.stringify(canonicalObj)).digest("hex");
  return {
    image_hash: hash,
    image_tag: `local-harness-env:${hash.slice(0, 16)}`,
  };
}

export function validateEnvVars(env: Record<string, string>): void {
  for (const [k, v] of Object.entries(env)) {
    if (!k || /[\r\n=]/.test(k)) {
      throw new Error(`Invalid environment variable key: ${JSON.stringify(k)}`);
    }
    if (/[\r\n]/.test(v)) {
      throw new Error(`Environment variable "${k}" value must not contain CR or LF`);
    }
  }
}

export function hasCustomBuildLayers(version: Pick<EnvironmentVersion, "packages" | "init_script" | "exclude_init_script">): boolean {
  const pkgs = version.packages;
  const hasPackages = Boolean(
    (pkgs.apt && pkgs.apt.length > 0) ||
      (pkgs.cargo && pkgs.cargo.length > 0) ||
      (pkgs.gem && pkgs.gem.length > 0) ||
      (pkgs.go && pkgs.go.length > 0) ||
      (pkgs.npm && pkgs.npm.length > 0) ||
      (pkgs.pip && pkgs.pip.length > 0),
  );
  const hasBakedInit = !version.exclude_init_script && Boolean(version.init_script?.trim());
  return hasPackages || hasBakedInit;
}

export function generateDockerfile(version: EnvironmentVersion): string {
  const lines: string[] = [
    "# syntax=docker/dockerfile:1.7",
    `FROM ${version.base_image}`,
    "USER root",
  ];

  // Ensure /workspace and /home/agent exist and are writable by non-root users
  lines.push(
    "RUN mkdir -p /workspace /home/agent /tmp/harness-spill && chmod 0777 /workspace /home/agent /tmp/harness-spill",
  );

  // Order per PRD FR-1: apt -> cargo -> gem -> go -> npm -> pip
  const aptPkgs = canonicalSortArray(version.packages.apt);
  if (aptPkgs.length > 0) {
    lines.push(
      `RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${aptPkgs.map(shellQuote).join(" ")} && rm -rf /var/lib/apt/lists/*`,
    );
  }

  const cargoPkgs = canonicalSortArray(version.packages.cargo);
  if (cargoPkgs.length > 0) {
    lines.push(`RUN cargo install ${cargoPkgs.map(shellQuote).join(" ")}`);
  }

  const gemPkgs = canonicalSortArray(version.packages.gem);
  if (gemPkgs.length > 0) {
    lines.push(`RUN gem install --no-document ${gemPkgs.map(shellQuote).join(" ")}`);
  }

  const goPkgs = canonicalSortArray(version.packages.go);
  if (goPkgs.length > 0) {
    for (const pkg of goPkgs) {
      lines.push(`RUN go install ${shellQuote(pkg)}`);
    }
  }

  const npmPkgs = canonicalSortArray(version.packages.npm);
  if (npmPkgs.length > 0) {
    lines.push(`RUN npm install -g ${npmPkgs.map(shellQuote).join(" ")}`);
  }

  const pipPkgs = canonicalSortArray(version.packages.pip);
  if (pipPkgs.length > 0) {
    lines.push(
      `RUN pip install --no-cache-dir --break-system-packages ${pipPkgs.map(shellQuote).join(" ")} || pip install --no-cache-dir ${pipPkgs.map(shellQuote).join(" ")}`,
    );
  }

  if (!version.exclude_init_script && version.init_script?.trim()) {
    lines.push("COPY init.sh /tmp/harness-init.sh");
    lines.push(
      "RUN --mount=type=secret,id=build_secrets,target=/run/secrets/build_secrets,required=false sh -c 'if [ -f /run/secrets/build_secrets ]; then set -a; . /run/secrets/build_secrets; set +a; fi; chmod +x /tmp/harness-init.sh && /bin/sh /tmp/harness-init.sh && rm -f /tmp/harness-init.sh'",
    );
  }

  // Ensure an `agent` user exists for tools (git/ssh) that inspect /etc/passwd
  lines.push(
    "RUN (id -u agent >/dev/null 2>&1) || (adduser -D -h /home/agent -u 1000 agent 2>/dev/null || useradd -m -d /home/agent -u 1000 agent 2>/dev/null || true)",
  );
  lines.push("WORKDIR /workspace");

  return lines.join("\n") + "\n";
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export class EnvironmentBuilder {
  private readonly inFlightBuilds = new Map<string, Promise<EnvironmentBuildRecord>>();
  private cachedPlatform: string | null = null;

  constructor(
    private readonly docker: DockerClient,
    private readonly repo: ControlPlaneRepository,
  ) {}

  async getPlatform(): Promise<string> {
    if (!this.cachedPlatform) {
      try {
        const info = await this.docker.detectPlatform();
        this.cachedPlatform = info.platform;
      } catch {
        this.cachedPlatform = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
      }
    }
    return this.cachedPlatform;
  }

  async resolveHashForDefinition(input: {
    base_image: string;
    packages: EnvironmentPackages;
    init_script: string | null;
    exclude_init_script: boolean;
  }): Promise<{ base_image_digest: string | null; image_hash: string; image_tag: string }> {
    const platform = await this.getPlatform();
    const digest = await this.docker.resolveImageDigest(input.base_image).catch(() => null);
    const { image_hash, image_tag } = computeEnvironmentImageHash({
      base_image_digest: digest ?? input.base_image,
      packages: input.packages,
      init_script: input.init_script,
      exclude_init_script: input.exclude_init_script,
      platform,
    });
    return { base_image_digest: digest, image_hash, image_tag };
  }

  /**
   * Ensures the image for an EnvironmentVersion exists locally.
   * Reuses local cache when `image_hash` matches, deduplicates concurrent builds via Singleflight.
   */
  async ensureImageBuilt(
    version: EnvironmentVersion,
    buildSecrets?: Record<string, string>,
  ): Promise<{ imageTag: string; build?: EnvironmentBuildRecord; cacheHit: boolean }> {
    // Fast path: if no packages and no baked init_script, we can use base_image directly if present
    if (!hasCustomBuildLayers(version)) {
      const exists = await this.docker.imageExists(version.base_image);
      if (exists) {
        if (version.build_status !== "SUCCESS") {
          await this.repo.updateEnvironmentBuildStatus(
            version.environment_id,
            version.version,
            "SUCCESS",
          );
        }
        return { imageTag: version.base_image, cacheHit: true };
      }
    }

    // Content-addressable local cache hit
    if (await this.docker.imageExists(version.image_tag)) {
      if (version.build_status !== "SUCCESS") {
        await this.repo.updateEnvironmentBuildStatus(
          version.environment_id,
          version.version,
          "SUCCESS",
        );
      }
      return { imageTag: version.image_tag, cacheHit: true };
    }

    const build = await this.triggerBuild(version, buildSecrets);
    if (build.status !== "SUCCESS") {
      throw new Error(`Environment image build failed: ${build.error ?? "unknown error"}`);
    }
    return { imageTag: version.image_tag, build, cacheHit: false };
  }

  async triggerBuild(
    version: EnvironmentVersion,
    buildSecrets?: Record<string, string>,
  ): Promise<EnvironmentBuildRecord> {
    const existing = this.inFlightBuilds.get(version.image_hash);
    if (existing) return existing;

    const promise = this.runBuild(version, buildSecrets).finally(() => {
      this.inFlightBuilds.delete(version.image_hash);
    });
    this.inFlightBuilds.set(version.image_hash, promise);
    return promise;
  }

  private async runBuild(
    version: EnvironmentVersion,
    buildSecrets?: Record<string, string>,
  ): Promise<EnvironmentBuildRecord> {
    const build = await this.repo.createBuild({
      environment_id: version.environment_id,
      environment_version: version.version,
      image_hash: version.image_hash,
      image_tag: version.image_tag,
    });
    await this.repo.updateEnvironmentBuildStatus(
      version.environment_id,
      version.version,
      "BUILDING",
      build.id,
    );

    // If image already exists locally, short-circuit as cache hit
    if (await this.docker.imageExists(version.image_tag)) {
      await this.repo.appendBuildLog(build.id, `Cache hit: reusing local image ${version.image_tag}\n`);
      await this.repo.finishBuild(build.id, "SUCCESS");
      await this.repo.updateEnvironmentBuildStatus(
        version.environment_id,
        version.version,
        "SUCCESS",
        build.id,
      );
      return (await this.repo.getBuild(build.id))!;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-env-build-"));
    try {
      const dockerfile = generateDockerfile(version);
      const dockerfilePath = path.join(tmpDir, "Dockerfile");
      fs.writeFileSync(dockerfilePath, dockerfile, "utf8");
      if (!version.exclude_init_script && version.init_script?.trim()) {
        fs.writeFileSync(path.join(tmpDir, "init.sh"), version.init_script, "utf8");
      }

      const secretsArg: Array<{ id: string; src: string }> = [];
      if (buildSecrets && Object.keys(buildSecrets).length > 0) {
        const secretFile = path.join(tmpDir, "build.secrets");
        const lines = Object.entries(buildSecrets)
          .filter(([k, v]) => !/[\r\n=]/.test(k) && !/[\r\n]/.test(v))
          .map(([k, v]) => `${k}=${v}`);
        fs.writeFileSync(secretFile, lines.join("\n") + "\n", { mode: 0o600 });
        secretsArg.push({ id: "build_secrets", src: secretFile });
      }

      const platform = await this.getPlatform();
      let logBuffer = "";
      let flushTimer: NodeJS.Timeout | undefined;
      const flushLogs = async () => {
        if (!logBuffer) return;
        const toWrite = logBuffer;
        logBuffer = "";
        await this.repo.appendBuildLog(build.id, toWrite).catch(() => {});
      };

      await this.docker.buildImageStream({
        contextDir: tmpDir,
        tag: version.image_tag,
        dockerfilePath,
        platform,
        secrets: secretsArg,
        onLog: (chunk) => {
          logBuffer += chunk;
          if (!flushTimer) {
            flushTimer = setTimeout(() => {
              flushTimer = undefined;
              void flushLogs();
            }, 250);
          }
        },
      });
      if (flushTimer) clearTimeout(flushTimer);
      await flushLogs();

      await this.repo.finishBuild(build.id, "SUCCESS");
      await this.repo.updateEnvironmentBuildStatus(
        version.environment_id,
        version.version,
        "SUCCESS",
        build.id,
      );
      return (await this.repo.getBuild(build.id))!;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.repo.appendBuildLog(build.id, `\nERROR: ${message}\n`);
      await this.repo.finishBuild(build.id, "FAILED", message);
      await this.repo.updateEnvironmentBuildStatus(
        version.environment_id,
        version.version,
        "FAILED",
        build.id,
      );
      return (await this.repo.getBuild(build.id))!;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  /**
   * Prunes unused local-harness-env images while preserving images referenced by unarchived sessions.
   */
  async pruneUnusedImages(maxKeep = 20): Promise<string[]> {
    const referenced = await this.repo.listReferencedImageTags();
    const images = await this.docker.listLocalEnvImages("local-harness-env");
    const removed: string[] = [];
    const candidates = images.filter((img) => !referenced.has(img.tag));
    if (candidates.length <= maxKeep) return removed;
    for (const img of candidates.slice(maxKeep)) {
      await this.docker.removeImage(img.tag);
      removed.push(img.tag);
    }
    return removed;
  }
}
