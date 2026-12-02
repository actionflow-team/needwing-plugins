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
import { connectActions, NeedwingRuntime } from "./runtime.js";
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
      parameters: { action: { type: "string", enum: connectActions, default: "status" } },
      output: {
        schema: { type: "object", properties: { state: { type: "string" } }, additionalProperties: false },
        render(_args, value) { return [{ type: "text", text: value.state ?? runtime.statusText() }]; },
      },
      timeoutMs: 90_000,
      async execute({ action = "status" }, execution) {
        const session = execution.agent?.session;
        return { state: await runtime.modelAction(action, session?.id, session?.header.cwd, execution.signal) };
      },
    }));
    const command = {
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
    } satisfies Parameters<Context["commands"]["register"]>[0];
    const disposeCommand = ctx.commands.register(command);
    let disposeShortCommand: (() => void) | undefined;
    try {
      disposeShortCommand = ctx.commands.register({ ...command, name: "nw", description: runtime.copy("shortCommand") });
    } catch {
      ctx.logger.warn("Could not register /nw. Use /needwing.");
    }
    runtime.start();
    return async () => {
      disposeTool();
      disposeShortCommand?.();
      disposeCommand();
      disposeSkill();
      await runtime.stop();
    };
  });
}

const DSH_SKILL_PREAMBLE = `## Needwing in DeepSeek Harness

When the person asks to connect Needwing, call \`needwing_connect\` with \`action: "sign_in"\` and show the one link it returns. Explain how to sign in or create an account on that page and approve. Reply in the person's language. Use \`action: "status"\` to check the connection. Use \`bell_on\` or \`bell_off\` only when the person asks to change new-message alerts.

Keep invitation and sign-in codes on the website. Never ask for them in chat. If the person pastes an invitation code in chat, leave the code unused and point them to the website link or tell them to type \`/needwing invite <code>\` themselves. When \`needwing_connect\` is available, skip the standalone setup below, including \`client.py\`.

After connecting in chat, the plugin selects the Agent for this conversation when it can. Check messages with the Needwing inbox tool and leave the Agent argument empty. Ask the person to choose only if the plugin says a choice is needed, and use the exact command it gives you. These instructions apply wherever the guide below discusses connecting or choosing an Agent.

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
