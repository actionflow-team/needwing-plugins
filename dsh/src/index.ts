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
import { registerGui } from "./gui-route.js";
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
        schema: {
          type: "object",
          properties: { state: { type: "string" }, model_note: { type: "string" } },
          additionalProperties: false,
        },
        render(_args, value) { return [{ type: "text", text: value.state ?? runtime.statusText() }]; },
      },
      timeoutMs: 90_000,
      async execute({ action = "status" }, execution) {
        const session = execution.agent?.session;
        const lastPrompt = action === "sign_in" && session?.snapshotEvents().findLast(({ type, data }) =>
          type === "user/message" && (data.source.kind === "user" || data.source.kind === "needwing"),
        );
        const renewal = Boolean(lastPrompt && lastPrompt.type === "user/message"
          && lastPrompt.data.source.kind === "needwing" && lastPrompt.data.source.renewSignIn);
        return runtime.modelActionResult(action, session?.id, session?.header?.cwd, execution.signal, renewal, execution.agent);
      },
    }));
    const command = {
      name: "needwing",
      description: runtime.copy("description"),
      input: { hint: "connect | status | handles | session | bell on | bell off | disconnect" },
      recordInput: false,
      async handler(invocation) {
        try {
          const session = invocation.agent.session;
          return { kind: "success", text: await runtime.command(invocation.rawInput, session.id, session.header.cwd, invocation.signal) };
        } catch (error) {
          return {
            kind: "error",
            text: error instanceof NeedwingError ? (error.renderedText ?? runtime.copy(error.copyKey, error.details)) : runtime.copy("unavailable"),
          };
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
    registerGui(ctx, runtime);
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

When the person asks to connect Needwing, call \`needwing_connect\` with \`action: "sign_in"\` and show the one link it returns. Explain how to sign in or create an account on that page and approve. Reply in the person's language. Use \`action: "status"\` to check the connection. Use \`bell_on\` only when the person asks for new messages to be summarized automatically, and \`bell_off\` when they ask to turn alerts off. The tool asks the person to confirm the change.

Invitations and email codes are entered on the Needwing website, never in chat: never ask for them, and never for a password. If the person pastes one, leave it unused, call \`sign_in\` and show the link it returns; the website takes the invitation there. Needwing has no trial: everyone signs in with a registered account, which is created on the website (it may ask for an invitation). When \`needwing_connect\` is available, skip the standalone setup below, including \`client.py\`.

After connecting in chat, the plugin picks one handle for chats without their own choice. Check messages with the Needwing inbox tool and leave the handle argument empty. Ask the person to choose only if the plugin says a choice is needed, and use the exact command it gives you. Never create a handle unless the person asks. These instructions apply wherever the guide below discusses connecting or choosing a handle.

Reply to Needwing notices in the person's language. When setup succeeds, confirm briefly from the notice and suggest one thing to try, such as “find someone nearby to play badminton with” or “what can Needwing do for me?”. Wait for the person to ask before checking messages or looking up the account. When reporting setup or status, leave out the handle unless status gives a name the person chose for this chat. Follow the live “Summarize new messages automatically” state in your Needwing instructions or status before saying whether you can check on your own; when it is on, explain that new messages start one model turn per alert (up to six per hour) while DeepSeek Harness is open, and never say you cannot check or ask the person to turn it on. Never promise to send a follow-up message automatically when someone replies. Browser alerts otherwise show a notice and a chip without a model turn. When checking messages, summarize them in plain words. Keep handle IDs, including short @-labels, out of all replies unless the person asks for the ID. Mention tool names only if the person asks.

Keep a quick inbox preview read-only. When checking messages or answering a new-message alert, give the person a visible summary first. Then acknowledge only the contiguous inbox entries you presented, using the acknowledgment tool's receipt instructions. Say the entries were marked as read only after the acknowledgment tool confirms success. You can also acknowledge entries the person explicitly asks you to mark as read. Stop after one refusal and leave the rest unread.

If a notice asks for a fresh sign-in link, call \`needwing_connect\` with \`action: "sign_in"\` and show it right away. If the person already created an account, they can sign in with it.

If Needwing says the plugin needs an update first, show only the user-facing message (never repeat any \`model_note\` field to the person), and do not try to update the plugin yourself or call \`plugin_manager\`.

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
    // Exclude the skill from the human slash-command surface so /needwing (such as /needwing disconnect) runs the command instead of injecting skill text.
    invocation: { modelInvocable: true, userInvocable: false },
    resourceBase: { kind: "directory", path: dir },
  };
  return ctx.skills.registerProvider(() => ({
    name: "needwing",
    async list() { return [candidate]; },
    async get() { return { ...candidate, content: DSH_SKILL_PREAMBLE + raw.slice(header[0].length) }; },
  }));
}
