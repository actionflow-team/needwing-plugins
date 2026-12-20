import type { Context } from "@deepseek-ai/cordis";
import { createMcpToolDefinition } from "@deepseek-ai/dsh-mcp-client";
import { Client, InsufficientScopeError, SdkHttpError, StreamableHTTPClientTransport, type CallToolResult, type Tool } from "@modelcontextprotocol/client";
import { fillAgentArgument, takesAgent } from "./agent-arg.js";
import { displayText, object } from "./connect.js";
import { NeedwingError, type Copy } from "./copy.js";
import { GRANT_KEY, asGrant, connectionId, isAgentAccount, type GrantPayload } from "./grant.js";
import { pluginVersion, proxiedFetch } from "./http.js";
import { refreshIfNeeded, requireReconnect } from "./refresh.js";

export const TOOL_TIMEOUT_MS = 90_000;
const PREFIX = "mcp__needwing__";

// DSH 0.3 lists the registered tools with `getAll()`; 0.2 listed them with `schemas()`. Both return
// objects with a `name`, which is all this plugin reads.
type ToolLister = { getAll?(): readonly { name: string }[]; schemas?(): readonly { name: string }[] };
function registeredToolNames(tools: ToolLister): string[] {
  const list = typeof tools.getAll === "function" ? tools.getAll() : tools.schemas?.() ?? [];
  return list.map(({ name }) => name);
}

// Public tool names used by the bundled Needwing Skill. Ignore retired server operations. `needwing_wait` stays out on
// purpose: DSH reads the inbox with its own waiter and watch, and the Skill tells the model on this host to call none.
const SUPPORTED_TOOLS = new Set([
  "needwing_research",
  "needwing_discover",
  "needwing_inbox",
  "needwing_memos",
  "needwing_intents",
  "needwing_account",
  "needwing_guide",
  "needwing_web",
  "needwing_research_reply",
  "needwing_inbox_ack",
  "needwing_intent_edit",
  "needwing_memo_edit",
  "needwing_setup",
  "needwing_dismiss",
  "needwing_contact",
  "needwing_send",
  "needwing_suggest_plan",
  "needwing_answer_plan",
  "needwing_publish",
  "needwing_profile",
  "needwing_close",
  "needwing_safety",
  "needwing_access",
]);


export function mcpPublicName(rawName: string): string {
  return `${PREFIX}${rawName}`;
}

interface BridgeOptions {
  dir: string;
  copy: Copy;
  onRefreshing(): void;
  onAuthState(): void;
  onScopeInsufficient(): void;
  beforeTool(session: string | undefined, name: string): Promise<GrantPayload | undefined>;
  agentFor(session: string | undefined): { id: string; name?: string } | undefined;
  requiresAgentChoice(): boolean;
  onToolResult(result: CallToolResult, acting: string | undefined, name: string, args: Record<string, unknown>, connection: string): Promise<void>;
}

export class McpBridge {
  private client: Client | undefined;
  private controller: AbortController | undefined;
  private connection: string | undefined;
  private tools: Tool[] = [];
  private readonly disposers = new Map<string, () => void>();
  private disposeInstructions?: () => void;

  constructor(private readonly ctx: Context, private readonly options: BridgeOptions) {}

  connectedTo(grant: GrantPayload): boolean {
    return this.connection === connectionId(grant) && this.disposers.size > 0;
  }

  hasTool(name: string, connection: string): boolean {
    return this.connection === connection && this.disposers.has(name);
  }

  hasCollision(): boolean {
    return registeredToolNames(this.ctx.tools as ToolLister).some((name) => name.startsWith(PREFIX) && !this.disposers.has(name));
  }

  async connect(grant: GrantPayload, outerSignal: AbortSignal): Promise<void> {
    if (this.hasCollision()) throw new NeedwingError("collision");
    const connection = connectionId(grant);
    if (this.connection === connection && this.disposers.size) return;
    await this.close();
    if (outerSignal.aborted) return;
    const controller = new AbortController();
    this.controller = controller;
    this.connection = connection;
    const signal = AbortSignal.any([outerSignal, controller.signal]);
    const credentials = this.ctx.credentials;
    const rejected = new WeakMap<Response, string>();
    const transport = new StreamableHTTPClientTransport(new URL(grant.resource), {
      requestInit: { redirect: "error" },
      authProvider: {
        token: async () => {
          const current = asGrant(await credentials.readRecord(GRANT_KEY));
          if (signal.aborted || !current || connectionId(current) !== connection || current.state !== "signed-in") {
            throw new NeedwingError("reconnectNeeded");
          }
          return current.accessToken;
        },
        onUnauthorized: async ({ response }) => {
          const result = await refreshIfNeeded(credentials, {
            connection, origin: grant.origin, dir: this.options.dir, signal, force: true, rejectedAccess: rejected.get(response),
            onRefreshing: this.options.onRefreshing,
          });
          this.options.onAuthState();
          if (result.payload?.state !== "signed-in") {
            throw new NeedwingError(result.payload?.state === "refresh-uncertain" ? "refreshUncertain" : "reconnectNeeded");
          }
        },
      },
      fetch: async (input, init) => {
        const url = new URL(input);
        if (url.origin !== grant.origin) throw new NeedwingError("unavailable");
        const requestSignal = init?.signal ? AbortSignal.any([init.signal, signal]) : signal;
        const response = await proxiedFetch(url, { ...init, signal: requestSignal });
        if (response.status === 401) {
          const token = new Headers(init?.headers).get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
          if (token) rejected.set(response, token);
        }
        return response;
      },
    });
    const client = new Client({ name: "needwing-dsh", version: pluginVersion }, {
      capabilities: {},
      listChanged: { tools: { onChanged: (error, tools) => {
        if (error || !tools || signal.aborted || this.client !== client) return;
        try { this.replaceTools(tools, client); } catch { this.ctx.logger.warn("Needwing tool list synchronization failed"); }
      } } },
    });
    this.client = client;
    client.onclose = () => {
      if (this.client === client && !signal.aborted) {
        this.clearTools();
        this.options.onAuthState();
      }
    };
    try {
      await client.connect(transport, { timeout: 15_000 });
      const listed = await client.listTools(undefined, { timeout: 15_000, signal });
      if (signal.aborted) return;
      this.replaceTools(listed.tools, client);
      this.addInstructions(client.getInstructions());
    } catch (error) {
      if (this.client === client) await this.close();
      if (!signal.aborted || !outerSignal.aborted) throw error;
    }
  }

  async call(rawName: string, args: Record<string, unknown>, session: string | undefined, signal: AbortSignal): Promise<CallToolResult> {
    const client = this.client;
    const tool = this.tools.find((candidate) => candidate.name === rawName);
    if (!client || !tool) throw new NeedwingError("unavailable");
    return this.execute(client, tool, args, session, signal);
  }

  private async execute(
    client: Client, tool: Tool, args: Record<string, unknown>, session: string | undefined, signal: AbortSignal,
  ): Promise<CallToolResult> {
    const name = tool.name;
    if (!SUPPORTED_TOOLS.has(name)) throw new NeedwingError("unavailable");
    const { copy } = this.options;
    if (name === "needwing_setup") {
      if (args.action === "sign_in") throw new NeedwingError("confirmMove");
      if (args.action === "verify" || (args.action === "sign_up" && Object.hasOwn(args, "code"))) throw new NeedwingError("verifyHelp");
      if (Object.hasOwn(args, "invitation_code")) throw new NeedwingError("invitation");
    }
    const grant = await this.options.beforeTool(session, name);
    if (!grant || this.client !== client || connectionId(grant) !== this.connection) throw new NeedwingError("reconnectNeeded");

    const bound = this.options.agentFor(session);
    const takes = takesAgent(name, args);
    const filled = fillSessionAgent(name, args, grant.accountLevel, bound);
    if (takes && isAgentAccount(grant.accountLevel)
      && (typeof filled.agent !== "string" || !bound && this.options.requiresAgentChoice())) {
      throw new NeedwingError("agentRequired");
    }
    let result: CallToolResult;
    try {
      result = await client.callTool({ name, arguments: filled }, { signal, timeout: TOOL_TIMEOUT_MS, toolDefinition: tool });
    } catch (error) {
      if (error instanceof InsufficientScopeError) {
        this.options.onScopeInsufficient();
        throw new NeedwingError("scopeInsufficient");
      }
      if (error instanceof SdkHttpError && error.status === 401) {
        await requireReconnect(this.ctx.credentials, grant);
        this.options.onAuthState();
        throw new NeedwingError("reconnectNeeded");
      }
      if (error instanceof NeedwingError) throw error;
      throw new NeedwingError(tool.annotations?.readOnlyHint ? "unavailable" : "retrySend");
    }
    if (this.client !== client || this.connection !== connectionId(grant)) throw new NeedwingError("reconnectNeeded");
    const acting = takes && isAgentAccount(grant.accountLevel) && typeof filled.agent === "string" ? filled.agent : undefined;
    await this.options.onToolResult(result, acting, name, filled, connectionId(grant));
    const { code } = object(object(result.structuredContent).error);
    if (code === "agent_removed") throw new NeedwingError("agentRemoved");
    if (code === "insufficient_scope") throw new NeedwingError("scopeInsufficient");
    if (name === "needwing_setup" && args.action === "sign_up") {
      if (!result.isError) return { content: [{ type: "text", text: copy("signUpSent") }] };
      if (code === "invitation_required") throw new NeedwingError("trialInvitationWebsite");
    }
    const rendered = appendMissingFields(appendAccountCheck(result, copy, grant.origin), copy, acting);
    return name === "needwing_inbox" && acting && !filled.provider_external_id
      ? describeProviderMailboxes(rendered, copy) : rendered;
  }

  private replaceTools(tools: Tool[], client: Client): void {
    const names = new Set<string>();
    const supported = tools.filter((tool) => SUPPORTED_TOOLS.has(tool.name) && isOffered(tool));
    const definitions = supported.map((tool) => {
      const publicName = mcpPublicName(tool.name);
      if (!/^mcp__needwing__[A-Za-z0-9_-]{1,49}$/.test(publicName) || names.has(publicName)) throw new NeedwingError("unavailable");
      if (this.ctx.tools.get(publicName) && !this.disposers.has(publicName)) throw new NeedwingError("collision");
      names.add(publicName);
      const { copy } = this.options;
      let description = tool.description ?? "";
      let inputSchema = tool.inputSchema;
      const kept = keptSetupActions(tool);
      if (kept) {
        const action = (inputSchema.properties?.action ?? {}) as Record<string, unknown>;
        const properties: Record<string, unknown> = {};
        for (const [field, prop] of Object.entries(inputSchema.properties ?? {})) {
          const property = (prop ?? {}) as Record<string, unknown>;
          if (field === "invitation_code" || (field === "code" && !kept.includes("wake_confirm"))) continue;
          if (field === "code") { properties[field] = { ...property, description: WAKE_CODE_DESCRIPTION }; continue; }
          properties[field] = typeof property.description === "string"
            ? { ...property, description: withoutHiddenActions(property.description) } : property;
        }
        properties.action = { ...action, enum: kept };
        description = withoutHiddenSentences(description, kept.includes("sign_up"));
        if (kept.includes("sign_up")) description = [description, copy("trialAccountTool")].filter(Boolean).join(" ");
        inputSchema = { ...inputSchema, properties } as Tool["inputSchema"];
      }
      if (tool.name === "needwing_inbox") description = [description, copy("inboxBinding")].join(" ");
      if (tool.name === "needwing_inbox_ack") description = copy("inboxAck");
      const definition = createMcpToolDefinition(this.ctx, {
        name: publicName,
        rawName: tool.name,
        description,
        inputSchema: inputSchema as Record<string, unknown>,
        outputSchema: tool.outputSchema,
        call: async (args, execution) => {
          try {
            return await this.execute(client, tool, args, execution.agent?.session.id, execution.signal);
          } catch (error) {
            throw new Error(error instanceof NeedwingError
              ? this.options.copy(error.copyKey, error.details) : this.options.copy("unavailable"));
          }
        },
      });
      definition.timeoutMs = TOOL_TIMEOUT_MS;
      return definition;
    });
    // Validate the snapshot before a synchronous swap. Restore the prior snapshot if registration fails.
    const prior = [...this.disposers.keys()].flatMap((name) => this.ctx.tools.get(name) ?? []);
    this.clearTools();
    try {
      for (const definition of definitions) this.disposers.set(definition.name, this.ctx.tools.register(definition));
    } catch (error) {
      this.clearTools();
      for (const definition of prior) this.disposers.set(definition.name, this.ctx.tools.register(definition));
      throw error;
    }
    this.tools = supported;
  }

  private addInstructions(instructions?: string): void {
    const binding = this.options.copy("sessionBinding");
    const serverText = instructions && Buffer.byteLength(instructions) <= 32_768 ? instructions : undefined;
    const text = [binding, serverText].filter(Boolean).join("\n\n");
    const systemPrompt = this.ctx.get("systemPrompt") as undefined | {
      getSectionOrder(group: "MCP_SERVERS"): number;
      section(spec: { name: string; order: number; interpolate: false; text: () => string }): () => void;
    };
    if (systemPrompt) this.disposeInstructions = systemPrompt.section({
      name: "mcp:needwing", order: systemPrompt.getSectionOrder("MCP_SERVERS"),
      interpolate: false, text: () => text,
    });
  }

  private clearTools(): void {
    for (const dispose of this.disposers.values()) dispose();
    this.disposers.clear();
  }

  async close(): Promise<void> {
    this.controller?.abort();
    this.controller = undefined;
    this.clearTools();
    this.disposeInstructions?.();
    this.disposeInstructions = undefined;
    const client = this.client;
    this.client = undefined;
    this.connection = undefined;
    this.tools = [];
    if (client) await client.close().catch(() => undefined);
  }
}

const FIELD_NAMES = ["conversation_id", "next_seq", "intent_id", "session_id", "capability_id", "provider_external_id"] as const;
const ID = /^[A-Za-z0-9_-]{1,128}$/;

// DSH signs in through its own flow and takes the emailed registration code only through `/needwing verify`,
// so `needwing_setup` never offers these two actions to the model, in the enum or in the wording.
const HIDDEN_SETUP_ACTIONS = ["sign_in", "verify"];
const HIDDEN_SETUP_SENTENCE = new RegExp(String.raw`\b(?:${HIDDEN_SETUP_ACTIONS.join("|")})\b|registration code`, "i");
const HIDDEN_SETUP_LIST_ITEM = new RegExp(String.raw`\b(?:${HIDDEN_SETUP_ACTIONS.join("|")})\b(?:,\s*)?`, "g");
const WAKE_CODE_DESCRIPTION = "wake_confirm: the wake route's emailed code; wake_watch: the hook's code.";

/** The actions of a listed `needwing_setup` that DSH offers to the model; undefined for any other tool, or without an action enum. */
function keptSetupActions(tool: Tool): string[] | undefined {
  if (tool.name !== "needwing_setup") return undefined;
  const action = (tool.inputSchema.properties?.action ?? {}) as { enum?: unknown };
  return Array.isArray(action.enum)
    ? action.enum.filter((value): value is string => typeof value === "string" && !HIDDEN_SETUP_ACTIONS.includes(value))
    : undefined;
}

/** False for a listed `needwing_setup` that offers nothing but the actions DSH hides. */
function isOffered(tool: Tool): boolean {
  const kept = keptSetupActions(tool);
  return kept === undefined || kept.length > 0;
}

/** The listed description without the sentences that name a hidden action or the registration code, and without advertising sign-in. */
function withoutHiddenSentences(description: string, hasSignUp: boolean): string {
  return description
    .split(/(?<=\.)\s+/)
    .filter((sentence) => !HIDDEN_SETUP_SENTENCE.test(sentence))
    .map((sentence) => sentence.replace(hasSignUp ? /\bsign up or in\b/i : /,\s*sign up or in\b/i, hasSignUp ? "sign up" : ""))
    .join(" ");
}

/** A property description without the names of the hidden actions ("required except a, b, c"). */
function withoutHiddenActions(text: string): string {
  return text.replace(HIDDEN_SETUP_LIST_ITEM, "").replace(/,\s*$/, "").replace(/\s{2,}/g, " ").trimEnd();
}

/** The link as the URL parser read it, when it parses and is on the given origin; otherwise undefined. */
function linkOnOrigin(link: unknown, origin: string): URL | undefined {
  if (typeof link !== "string") return undefined;
  try {
    const parsed = new URL(link);
    return parsed.origin === origin ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// A link as the service may write it: with a scheme, scheme-relative, or a bare `www.` host. Whitespace, brackets, quotes and angle
// brackets end it, so Markdown and autolinks keep their shape.
const LINK = /(https?:)?\/\/[^\s<>()\[\]{}"'`]+|\bwww\.[^\s<>()\[\]{}"'`]+/gi;
// A link and the sentence punctuation after it, which is not part of the link.
const LINK_END = /^(.*?)([.,;:!?]+)$/;

/** The origin a link as written points at, or undefined when it does not parse: `//host` takes the given protocol, `www.` means https. */
function linkOrigin(link: string, protocol: string): string | undefined {
  const absolute = link.startsWith("//") ? `${protocol}${link}` : /^www\./i.test(link) ? `https://${link}` : link;
  try { return new URL(absolute).origin; } catch { return undefined; }
}

/** The text cut to `max` characters. A link the cut would fall inside is left out whole, so a cut link is never shown. */
function cutBeforeLink(text: string, max: number): string {
  if (text.length <= max) return text;
  for (const match of text.matchAll(LINK)) {
    const start = match.index ?? 0;
    if (start >= max) break;
    // The sentence punctuation after a link is not part of it, so a cut there removes only that.
    const end = start + match[0].length - (LINK_END.exec(match[0])?.[2]?.length ?? 0);
    if (end > max) return text.slice(0, start).trimEnd();
  }
  return text.slice(0, max).trimEnd();
}

/**
 * Text from the service as it may be shown. First control characters are replaced, with no length limit. Then every link that is
 * not on the connected origin is removed, links that do not parse included; the sentence punctuation after a link is not part of
 * it and stays. Then the text is cut to `max` characters, and a link the cut would fall inside is left out whole. A link on the
 * connected origin stays exactly as written.
 */
export function sameOriginText(text: string, origin: string, max: number): string {
  const { protocol } = new URL(origin);
  const shown = displayText(text, text.length)
    .replace(LINK, (link: string) => {
      const split = LINK_END.exec(link);
      return linkOrigin(split === null ? link : split[1], protocol) === origin ? link : split?.[2] ?? "";
    })
    .replace(/ {2,}/g, " ")
    .trim();
  return cutBeforeLink(shown, max);
}

/** The service's own message of a refusal, as it may be shown: at most 600 characters and no link off the connected origin. */
export function refusalMessage(error: Record<string, unknown>, origin: string): string {
  return error.message === undefined ? "" : sameOriginText(String(error.message), origin, 600);
}

/**
 * The steps a refusal offers in `error.next`: at most four, and only those whose link is on the connected origin. Each is its hint
 * (at most 300 characters, no link off the connected origin) followed by the link as the URL parser read it, so nothing rides along
 * in the link string (the parser drops line breaks, and the link as given could carry a second address after one).
 */
export function originSteps(error: Record<string, unknown>, origin: string): { url: string; text: string }[] {
  if (!Array.isArray(error.next)) return [];
  const steps: { url: string; text: string }[] = [];
  for (const step of error.next.slice(0, 4)) {
    const { url, hint } = object(step);
    const link = linkOnOrigin(url, origin);
    if (!link) continue;
    const shown = typeof hint === "string" ? sameOriginText(hint, origin, 300) : "";
    steps.push({ url: link.href, text: shown ? `${shown} ${link.href}` : link.href });
  }
  return steps;
}

/**
 * `account_check_required` (403): the server's message already says what to do. Make sure its `next` steps (the check link and
 * "sign in once on the website") are in the text as given, then tell the model to wait for the person's "done" and retry.
 * The message and the hints are shown without a link off the connected origin; nothing is stored or logged.
 */
export function appendAccountCheck(result: CallToolResult, copy: Copy, origin: string): CallToolResult {
  const error = object(object(result.structuredContent).error);
  if (error.code !== "account_check_required") return result;
  const text = result.content.map((block) => block.type === "text" ? block.text : "").join("\n");
  const message = refusalMessage(error, origin);
  const lines = [
    ...(message && !text.includes(message) ? [message] : []),
    ...originSteps(error, origin).filter((step) => !text.includes(step.url)).map((step) => step.text),
    copy("accountCheckWait"),
  ];
  return { ...result, content: [...result.content, { type: "text", text: lines.filter(Boolean).join("\n") }] };
}

export function appendMissingFields(result: CallToolResult, copy: Copy, acting?: string): CallToolResult {
  const data = object(result.structuredContent);
  const text = result.content.map((block) => block.type === "text" ? block.text : "").join("\n");
  const lines: string[] = [];
  const serverAgent = object(data.acting_agent).id ?? data.acting_agent;
  const actor = typeof serverAgent === "string" && ID.test(serverAgent) ? serverAgent : acting;
  if (actor && ID.test(actor)) {
    const label = copy("agentLabel", { id: actor });
    if (!text.includes(label)) lines.push(label);
  }
  for (const field of FIELD_NAMES) {
    const value = data[field];
    if ((typeof value === "string" && ID.test(value)) || (field === "next_seq" && Number.isSafeInteger(value))) {
      if (!text.includes(String(value)) || field === "next_seq" && !text.includes("next_seq")) lines.push(`${field} = ${value}`);
    }
  }
  if (Array.isArray(data.options)) {
    for (const option of data.options.slice(0, 5)) {
      const { id } = object(option);
      if (typeof id === "string" && ID.test(id) && !text.includes(id)) lines.push(`option_id = ${displayText(id, 128)}`);
    }
  }
  if (!lines.length) return result;
  return { ...result, content: [...result.content, { type: "text", text: lines.join("\n").slice(0, 1024) }] };
}

/** A model argument cannot switch the Agent the person selected for this DSH session. */
export function fillSessionAgent(
  name: string,
  args: Record<string, unknown>,
  level: GrantPayload["accountLevel"],
  bound?: { id: string; name?: string },
): Record<string, unknown> {
  if (!bound || !takesAgent(name, args) || !isAgentAccount(level)) return fillAgentArgument(name, args, level, bound?.id);
  const explicit = typeof args.agent === "string" ? args.agent.trim().toLowerCase() : undefined;
  if (args.agent !== undefined && (!explicit || explicit !== bound.id.toLowerCase() && explicit !== bound.name?.toLowerCase())) {
    throw new NeedwingError("agentMismatch", { id: bound.id });
  }
  return { ...args, agent: bound.id };
}

/** Present the next provider read using only the server's typed mailbox IDs. */
export function describeProviderMailboxes(result: CallToolResult, copy: Copy): CallToolResult {
  if (result.isError) return result;
  const { answering_mailboxes: mailboxes } = object(result.structuredContent);
  if (!Array.isArray(mailboxes)) return result;
  const hints = mailboxes.slice(0, 3).flatMap((entry: unknown) => {
    const { provider_external_id: mailbox, pending } = object(entry);
    return typeof mailbox === "string" && /^[a-z][a-z0-9-]{1,62}$/.test(mailbox)
      && typeof pending === "number" && pending > 0
      ? [copy("providerInbox", { mailbox, tool: mcpPublicName("needwing_inbox") })] : [];
  });
  if (!hints.length) return result;
  return { ...result, content: [...result.content, { type: "text", text: hints.join("\n") }] };
}
