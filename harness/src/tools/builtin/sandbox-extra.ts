import { defineTool } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";

/**
 * Extra sandbox tools specified in PRD FR-4 (`grep`, `glob`, `list_dir`)
 * built on top of `pi-durable`'s `ExecutionEnv` (triggers LazyDockerExecutionEnv on demand).
 */
export function createListDirTool() {
  return defineTool({
    name: "list_dir",
    description: "List entries in a directory inside the sandbox workspace.",
    parameters: obj({
      path: opt(str({ description: "Directory path relative to /workspace (default: .)" })),
    }),
    replay: "safe",
    async execute(args, api, context) {
      if (!api.env) throw new Error("Sandbox environment is not configured");
      const target = args.path ?? ".";
      const res = await api.env.listDir(target, context);
      if (!res.ok) {
        return { output: [{ type: "text", text: res.error.message }], isError: true };
      }
      const lines = res.value.map(
        (e) => `${e.kind === "directory" ? "[DIR] " : "[FILE]"} ${e.name}${e.kind === "file" ? ` (${e.size}B)` : ""}`,
      );
      return {
        output: [{ type: "text", text: lines.join("\n") || "(empty directory)" }],
        details: { path: target, count: res.value.length },
      };
    },
  });
}

export function createGlobTool() {
  return defineTool({
    name: "glob",
    description: "Find files matching a glob pattern inside the sandbox workspace.",
    parameters: obj({
      pattern: str({ description: "Filename or glob pattern, e.g. *.ts or **/*.py" }),
      path: opt(str({ description: "Base directory (default: .)" })),
      max_results: opt(num({ description: "Max files to return (default: 200)" })),
    }),
    replay: "safe",
    async execute(args, api, context) {
      if (!api.env) throw new Error("Sandbox environment is not configured");
      const base = args.path ?? ".";
      const maxResults = Math.min(args.max_results ?? 200, 1000);
      const pattern = args.pattern.includes("/") ? args.pattern : `*${args.pattern.replace(/^\*+/, "")}`;
      const quotedBase = `'${base.replace(/'/g, "'\\''")}'`;
      const quotedPat = `'${args.pattern.replace(/'/g, "'\\''")}'`;
      const cmd = args.pattern.includes("/")
        ? `find ${quotedBase} -path ${quotedPat} -not -path '*/.harness/*' 2>/dev/null | head -n ${maxResults}`
        : `find ${quotedBase} -name ${quotedPat} -not -path '*/.harness/*' 2>/dev/null | head -n ${maxResults}`;

      let out = "";
      const res = await api.env.exec(
        cmd,
        {
          cwd: api.env.cwd,
          timeout: 30,
          onOutput: (chunk) => {
            out += chunk;
          },
        },
        context,
      );
      if (!res.ok) {
        return { output: [{ type: "text", text: res.error.message }], isError: true };
      }
      const trimmed = out.trim();
      return {
        output: [{ type: "text", text: trimmed || `No files matched pattern: ${pattern}` }],
      };
    },
  });
}

export function createGrepTool() {
  return defineTool({
    name: "grep",
    description: "Search file contents inside the sandbox workspace using grep.",
    parameters: obj({
      pattern: str({ description: "Regular expression or fixed text pattern to search for" }),
      path: opt(str({ description: "Directory or file path to search (default: .)" })),
      max_matches: opt(num({ description: "Max matching lines to return (default: 100)" })),
    }),
    replay: "safe",
    async execute(args, api, context) {
      if (!api.env) throw new Error("Sandbox environment is not configured");
      const target = args.path ?? ".";
      const maxMatches = Math.min(args.max_matches ?? 100, 500);
      const qPat = `'${args.pattern.replace(/'/g, "'\\''")}'`;
      const qTarget = `'${target.replace(/'/g, "'\\''")}'`;
      const cmd = `grep -rnE --exclude-dir=.harness --exclude-dir=.git --exclude-dir=node_modules -- ${qPat} ${qTarget} 2>/dev/null | head -n ${maxMatches}`;

      let out = "";
      const res = await api.env.exec(
        cmd,
        {
          cwd: api.env.cwd,
          timeout: 30,
          onOutput: (chunk) => {
            out += chunk;
          },
        },
        context,
      );
      if (!res.ok) {
        return { output: [{ type: "text", text: res.error.message }], isError: true };
      }
      const trimmed = out.trim();
      return {
        output: [{ type: "text", text: trimmed || "No matches found." }],
      };
    },
  });
}
