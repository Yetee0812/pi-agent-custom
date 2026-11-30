import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { SkillDefinition } from "../../store/types.js";

/**
 * Builds a `pi-durable` Extension for Agent Skills:
 * - Injects a stable `<skills>` system prompt section (never compacted)
 * - Provides `run_skill` which executes any skill script strictly INSIDE the container sandbox
 */
export function buildSkillsExtension(extensionName: string, skills: SkillDefinition[]): Extension {
  const skillMap = new Map(skills.map((s) => [s.name, s]));

  const skillsSection = section("skills", () => {
    if (skills.length === 0) return undefined;
    const lines = [
      "Available skills (follow their instructions when applicable; use `run_skill` to execute skill scripts inside the sandbox):",
    ];
    for (const s of skills) {
      lines.push(`\n## Skill: ${s.name}`);
      lines.push(`Description: ${s.description}`);
      if (s.script_path) lines.push(`Script: ${s.script_path}`);
      lines.push(s.instructions);
    }
    return lines.join("\n");
  });

  const runSkillTool = defineTool({
    name: "run_skill",
    description: "Execute a registered skill's script inside the isolated container sandbox.",
    parameters: obj({
      name: str({ description: "Skill name" }),
      args: opt(str({ description: "Optional arguments passed to the skill script" })),
    }),
    async execute(args, api, context) {
      const skill = skillMap.get(args.name);
      if (!skill) {
        return {
          output: [{ type: "text", text: `Unknown skill: ${args.name}` }],
          isError: true,
        };
      }
      if (!skill.script_path) {
        return {
          output: [{ type: "text", text: skill.instructions }],
        };
      }
      if (!api.env) {
        throw new Error("Sandbox environment is required to execute skill scripts");
      }
      const cmd = args.args ? `${skill.script_path} ${args.args}` : skill.script_path;
      let out = "";
      const res = await api.env.exec(
        cmd,
        {
          cwd: api.env.cwd,
          timeout: 120,
          onOutput: (chunk) => {
            out += chunk;
          },
        },
        context,
      );
      if (!res.ok) {
        return { output: [{ type: "text", text: res.error.message }], isError: true };
      }
      return {
        output: [{ type: "text", text: out || `(exited with code ${res.value.exitCode})` }],
        isError: res.value.exitCode !== 0,
      };
    },
  });

  return defineExtension({
    name: extensionName,
    sections: [skillsSection],
    tools: skills.length > 0 ? [runSkillTool] : [],
  });
}
