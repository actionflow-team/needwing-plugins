import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@deepseek-ai/cordis";
import type { AgentRegistry } from "@deepseek-ai/dsh-agent";
import type { SessionController } from "@deepseek-ai/dsh-api-session-controller";
import type { CommandRuntime } from "@deepseek-ai/dsh-commands";
import { BUNDLED_SKILL_RANK, type SkillCandidate } from "@deepseek-ai/dsh-skill";
import { parse } from "yaml";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { NeedwingError, localeFor } from "./copy.js";
import { NeedwingRuntime } from "./runtime.js";
import { testMode } from "./state.js";

void (null as unknown as AgentRegistry | SessionController | CommandRuntime);

export const name = "needwing";
export const inject = ["tools", "credentials", "commands", "sessionController", "agents", "sessions", "skills"] as const;

interface PluginConfig {
  origin?: string;
  locale?: string;
}

export function apply(ctx: Context, config?: PluginConfig): void {
  let origin: URL;
  try {
    origin = new URL((testMode() ? process.env.NEEDWING_ORIGIN : undefined) ?? config?.origin ?? "https://needwing.ai");
  } catch {
    ctx.logger.warn("Needwing service origin is invalid");
    return;
  }
  if ((origin.protocol !== "https:" && !testMode()) || origin.username || origin.password || origin.href !== `${origin.origin}/`) {
    ctx.logger.warn("Needwing service origin is invalid");
    return;
  }
  const locale = localeFor(config?.locale ?? Intl.DateTimeFormat().resolvedOptions().locale);
  ctx.effect(() => {
    const disposeSkill = registerSkill(ctx);
    const runtime = new NeedwingRuntime(ctx, origin.origin, locale);
    const disposeTool = ctx.tools.register(defineTool({
      name: "needwing_connect",
      description: runtime.copy("toolDescription"),
      parameters: {},
      output: {
        schema: { type: "object", properties: { state: { type: "string" } }, additionalProperties: false },
        render(_args, value) { return [{ type: "text", text: value.state ?? runtime.statusText() }]; },
      },
      timeoutMs: 90_000,
      async execute(_args, execution) { return { state: runtime.statusText(execution.agent?.session.id) }; },
    }));
    const disposeCommand = ctx.commands.register({
      name: "needwing",
      description: runtime.copy("description"),
      recordInput: false,
      async handler(invocation) {
        try {
          const session = invocation.agent.session;
          return { kind: "success", text: await runtime.command(invocation.rawInput, session.id, session.header.cwd, invocation.signal) };
        } catch (error) {
          return { kind: "error", text: runtime.copy(error instanceof NeedwingError ? error.copyKey : "unavailable") };
        }
      },
    });
    runtime.start();
    return async () => {
      disposeTool();
      disposeCommand();
      disposeSkill();
      await runtime.stop();
    };
  });
}

const DSH_SKILL_PREAMBLE = `## Needwing in DeepSeek Harness

When the \`needwing_connect\` tool is available, use it to check the connection and direct the person to \`/needwing\` in the app to finish setup. Never ask for invitation or device codes in chat. Never run \`client.py\` to set up this plugin's connection. Skip the standalone connection instructions below when this tool is available.

`;

function registerSkill(ctx: Context): () => void {
  const dir = fileURLToPath(new URL("../skill/", import.meta.url));
  const path = join(dir, "SKILL.md");
  const raw = readFileSync(path, "utf8");
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw);
  if (!header) throw new Error("Needwing skill is missing frontmatter");
  const { name, description } = parse(header[1]);
  if (name !== "needwing" || typeof description !== "string" || !description.trim()) {
    throw new Error("Needwing skill has invalid metadata");
  }
  const candidate: SkillCandidate = {
    name, description, path, source: "bundled", provider: "needwing", rank: BUNDLED_SKILL_RANK, locator: path,
    invocation: { modelInvocable: true, userInvocable: true },
    resourceBase: { kind: "directory", path: dir },
  };
  return ctx.skills.registerProvider(() => ({
    name: "needwing",
    async list() { return [candidate]; },
    async get() { return { ...candidate, content: DSH_SKILL_PREAMBLE + raw.slice(header[0].length) }; },
  }));
}
