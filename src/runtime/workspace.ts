import fs from "node:fs";
import path from "node:path";

export interface WorkspaceTreeEntry {
  name: string;
  path: string;
  kind: "file" | "directory";
  size_bytes: number;
  mtime_ms: number;
}

export class WorkspacePathError extends Error {
  constructor(
    public readonly code: "NOT_FOUND" | "FORBIDDEN_PATH" | "IS_DIRECTORY" | "NOT_DIRECTORY",
    message: string,
  ) {
    super(message);
    this.name = "WorkspacePathError";
  }
}

/**
 * Resolves a user-provided relative workspace path strictly inside `workspaceDir`,
 * following symlinks to prevent directory traversal outside the session workspace.
 */
export function resolveSafeWorkspacePath(workspaceDir: string, relativePath = ""): string {
  const realRoot = fs.existsSync(workspaceDir)
    ? fs.realpathSync(workspaceDir)
    : path.resolve(workspaceDir);

  const normalizedRel = relativePath.replace(/^\/+/, "");
  const candidate = path.resolve(realRoot, normalizedRel);

  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) {
    throw new WorkspacePathError("FORBIDDEN_PATH", "Path escapes session workspace");
  }

  if (!fs.existsSync(candidate)) {
    throw new WorkspacePathError("NOT_FOUND", `Path not found: ${relativePath || "/"}`);
  }

  const realTarget = fs.realpathSync(candidate);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw new WorkspacePathError("FORBIDDEN_PATH", "Symlink target escapes session workspace");
  }

  return realTarget;
}

export function listWorkspaceTree(
  workspaceDir: string,
  relativePath = "",
  includeHidden = false,
): WorkspaceTreeEntry[] {
  const realRoot = fs.existsSync(workspaceDir)
    ? fs.realpathSync(workspaceDir)
    : path.resolve(workspaceDir);
  const targetDir = resolveSafeWorkspacePath(workspaceDir, relativePath);
  const stat = fs.statSync(targetDir);
  if (!stat.isDirectory()) {
    throw new WorkspacePathError("NOT_DIRECTORY", "Target path is not a directory");
  }

  const entries = fs.readdirSync(targetDir, { withFileTypes: true });
  const result: WorkspaceTreeEntry[] = [];

  for (const entry of entries) {
    if (!includeHidden && (entry.name === ".harness" || entry.name.startsWith("."))) {
      continue;
    }
    const full = path.join(targetDir, entry.name);
    let st: fs.Stats;
    try {
      const real = fs.realpathSync(full);
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) continue;
      st = fs.statSync(real);
    } catch {
      continue;
    }
    const rel = path.relative(realRoot, full).split(path.sep).join("/");
    result.push({
      name: entry.name,
      path: rel,
      kind: st.isDirectory() ? "directory" : "file",
      size_bytes: st.isDirectory() ? 0 : st.size,
      mtime_ms: st.mtimeMs,
    });
  }

  result.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return result;
}

export function readWorkspaceFile(
  workspaceDir: string,
  relativePath: string,
): { buffer: Buffer; filename: string; size_bytes: number } {
  if (!relativePath) {
    throw new WorkspacePathError("IS_DIRECTORY", "File path is required");
  }
  const target = resolveSafeWorkspacePath(workspaceDir, relativePath);
  const stat = fs.statSync(target);
  if (stat.isDirectory()) {
    throw new WorkspacePathError("IS_DIRECTORY", "Cannot download a directory");
  }
  const buffer = fs.readFileSync(target);
  return {
    buffer,
    filename: path.basename(target),
    size_bytes: stat.size,
  };
}
