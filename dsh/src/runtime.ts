import type { Agent } from "@deepseek-ai/dsh-agent";
import { createHash, randomUUID } from "node:crypto";
import { realpath, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { acknowledgeInbox, BellJournal, handledInbox, clearInbox, enqueueFollowup, migrateUnreadInbox, type BellTarget } from "./bell.js";
import {
  PENDING_KEY, accountAgents, activateLink, beginChallenge, object, pause, readAccount, readPending, redeemDevice,
  requestTrial, retirePending, reuseOrStartSignIn, revokeGrant, savePending, verifyTrial, type Account, type Pending, type Terms,
} from "./connect.js";
import { copyFor, NeedwingError, type Copy, type CopyKey, type Locale } from "./copy.js";
import { GRANT_KEY, asGrant, connectionId, grantRecord, installedGrant, isAgentAccount, type GrantPayload } from "./grant.js";
import { clearReadRequests, saveGuiRead, type GuiReadResult } from "./gui-read.js";
import { displayLabel, guiAuth, qrFor, type GuiAction, type GuiAgent } from "./gui-state.js";
import { pluginVersion, serviceSupported } from "./http.js";
import { WaiterLease } from "./lease.js";
import { McpBridge, mcpPublicName, originSteps, refusalMessage } from "./mcp-bridge.js";
import { refreshIfNeeded } from "./refresh.js";
import { InboxProjection } from "./inbox-index.js";
import { pluginStateDir, privateDirectory, readJson, testNumber, writeJson } from "./state.js";
import { runWaiter } from "./waiter.js";
import { WatchController } from "./watch-mode.js";

const emptyInbox = { unread: 0, rows: [] };

interface BoundAgent { id: string; name?: string }

interface Settings {
  connection: string;
  generation: string;
  session?: string;
  bell: "ask" | "on" | "off";
  alerts?: boolean;
  maskedAccount?: string;
  agents: Record<string, BoundAgent>;
  defaultAgent?: BoundAgent;
  agentFallbacks?: Record<string, string>;
  agentChoiceRequired?: true;
  recoverFrom?: BellTarget;
}

interface Background {
  target: BellTarget;
  abort: AbortController;
  journal: BellJournal;
  tasks: Map<string, { abort: AbortController; promise: Promise<void> }>;
}

export const connectActions = ["status", "sign_in", "cancel", "bell_on", "bell_off"] as const;
type ConnectAction = typeof connectActions[number];

interface SignInFollowup {
  attempt: string;
  session: string;
  connection?: string;
  outcome: "connected" | "chooseAgent" | "denied" | "expired" | "expiredAgain";
  messageId?: UserMessage["id"];
}

export class NeedwingRuntime {
  readonly copy: Copy;
  private readonly dir = resolve(pluginStateDir());
  private readonly inboxProjection = new InboxProjection(this.dir);
  private readonly abort = new AbortController();
  private readonly lease: WaiterLease;
  private readonly challengeLease: WaiterLease;
  private readonly bridge: McpBridge;
  private readonly watch: WatchController;
  private readonly settingsPath = join(this.dir, "connection.json");
  private readonly followupPath = join(this.dir, "sign-in.json");
  private ready?: Promise<void>;
  private settings?: Settings;
  private pending?: Pending;
  private challengeAbort?: AbortController;
  private challengeTask?: Promise<void>;
  private loop?: Promise<void>;
  private background?: Background;
  private stopping?: Promise<void>;
  private state: CopyKey = "signedOut";
  private issue?: CopyKey;
  private notice?: CopyKey;
  private account?: Account;
  private busy = false;
  private reconcileTask?: Promise<void>;
  private commandTask?: Promise<unknown>;
  private refreshNext = 0;
  private guiListeners = new Set<(snapshot: string | undefined) => void>();
  private guiSnapshot?: string;
  private guiParts?: { header: string; inbox: ReturnType<InboxProjection["read"]> };
  private guiUpdate = 0;

  constructor(private readonly ctx: Context, private readonly origin: string, private readonly locale: Locale) {
    this.copy = copyFor(locale);
    this.lease = new WaiterLease(ctx.credentials, this.dir);
    this.challengeLease = new WaiterLease(ctx.credentials, this.dir, {
      name: "sign-in", key: PENDING_KEY,
      matches: (record, id) => record?.kind === "grant" && object(record.payload).id === id && object(record.payload).origin === origin,
    });
    this.watch = new WatchController({
      ctx, dir: this.dir, origin, copy: this.copy, signal: this.abort.signal,
      settings: () => this.settings,
      grant: () => this.grant(),
      ownsLease: (connection) => this.lease.owns(connection),
      tick: () => this.tick(),
      sessionMissing: () => { this.issue = "sessionMissing"; this.tick(); },
    });
    this.bridge = new McpBridge(ctx, {
      dir: this.dir,
      copy: this.copy,
      onRefreshing: () => { this.state = "refreshing"; this.publishGui(); },
      onAuthState: () => this.tick(),
      onScopeInsufficient: () => { this.issue = "scopeInsufficient"; this.tick(); },
      beforeTool: (session, name) => this.beforeTool(session, name),
      agentFor: (session) => boundAgent(this.settings, session),
      requiresAgentChoice: () => this.settings?.agentChoiceRequired === true,
      onToolResult: (result, acting, name, args, connection) => this.onToolResult(result, acting, name, args, connection),
    });
  }

  start(): void {
    this.ctx.agents.withoutInitiator(() => {
      this.ready = this.initialize();
      this.loop = this.maintain().catch(() => this.ctx.logger.warn("Needwing background work stopped"));
    });
  }

  async stop(): Promise<void> {
    this.abort.abort();
    for (const listener of this.guiListeners) listener(undefined);
    this.guiListeners.clear();
    this.challengeAbort?.abort();
    const stopping = this.stopBackground();
    await this.bridge.close();
    await Promise.allSettled([this.ready, this.loop, this.challengeTask, this.commandTask, this.reconcileTask, stopping]);
    this.inboxProjection.close();
    this.state = "pluginDisabled";
  }

  statusText(session?: string, includeMaskedAccount = false): string {
    const state = [this.state, this.issue].filter((key): key is CopyKey => key !== undefined).map((key) => this.copy(key));
    const chosen = session && isAgentAccount(this.state) ? this.settings?.agents[session] : undefined;
    const name = chosen?.name?.trim();
    if (name && chosen?.id !== this.settings?.defaultAgent?.id && !/^@[a-f\d]{4,16}$/i.test(name)) {
      state.push(this.copy("agentBound", { name }));
    }
    const email = includeMaskedAccount && !this.pending ? maskEmail(this.account?.email) : undefined;
    if (email) state.push(this.copy("accountLabel", { email }));
    if (includeMaskedAccount && !this.pending && this.account?.humanChecked === true) state.push(this.copy("humanChecked"));
    if (session && this.settings?.bell === "on") {
      const here = this.settings.session === session;
      state.push(this.copy(this.alertsNeedAgent()
        ? here ? "bellAfterSelection" : "bellOtherAfterSelection"
        : here ? "bellLocation" : "bellOtherLocation"));
    } else if (session && this.settings?.bell === "off") {
      const key = !alertsEnabled(this.settings) ? "bellOff"
        : this.alertsNeedAgent() ? "quietAlertsAfterSelection" : "quietAlerts";
      state.push(this.copy(key));
    }
    return state.join(" ");
  }

  command(input: string, session: string, cwd: string | undefined, signal: AbortSignal): Promise<string> {
    return this.runCommand(signal, (active) => this.dispatch(input, session, cwd, active));
  }

  async modelAction(action: ConnectAction, session: string | undefined, cwd: string | undefined, signal: AbortSignal, renewed = false, agent?: Agent): Promise<string> {
    try {
      if (action === "status") {
        await this.ready;
        const grant = await this.grant();
        if (!grant || this.account?.id !== grant.accountId) this.account = undefined;
        if (!this.account && grant?.state === "signed-in" && isAgentAccount(grant.accountLevel)) {
          await this.confirmAccount(grant, signal);
        }
        return this.statusText(session, true);
      }
      if (!session) throw new NeedwingError("sessionMissing");
      if (action === "bell_on" || action === "bell_off") {
        return await this.confirmModelBell(action === "bell_on", session, cwd, signal, agent);
      }
      return await this.runCommand(signal, async (active) => {
        switch (action) {
          case "sign_in": return this.signInFromChat(session, cwd, active, renewed);
          case "cancel": return this.cancelSignInFromChat(session);
          default: return this.copy("help");
        }
      });
    } catch (error) {
      return this.copy(error instanceof NeedwingError ? error.copyKey : "unavailable");
    }
  }

  private async confirmModelBell(
    enabled: boolean, session: string, cwd: string | undefined, signal: AbortSignal, agent?: Agent,
  ): Promise<string> {
    const service = this.ctx.get("userQuestions") as {
      ask(request: {
        agent: Agent; signal: AbortSignal;
        questions: { id: string; question: string; options: { label: string }[] }[];
      }): Promise<{ answers: { id: string; selected: string[]; custom?: string }[] }>;
    } | undefined;
    if (!agent || typeof service?.ask !== "function") return this.copy("bellManual");
    const active = AbortSignal.any([signal, this.abort.signal]);
    await this.ready;
    const grant = await this.grant();
    if (grant?.state !== "signed-in") throw new NeedwingError("reconnectNeeded");
    if (enabled) {
      await this.safeSession(cwd);
      const settings = await readJson<Settings>(this.settingsPath);
      if (settings?.connection === connectionId(grant) && settings.session && settings.session !== session) {
        return this.copy("sessionMismatch");
      }
    }
    const id = "needwing-bell";
    const accept = this.copy(enabled ? "bellConfirmOn" : "bellConfirmOff");
    const result = await service.ask({
      agent, signal: active,
      questions: [{
        id, question: this.copy(enabled ? "bellQuestionOn" : "bellQuestionOff"),
        options: [{ label: accept }, { label: this.copy("bellConfirmLater") }],
      }],
    }).catch(() => undefined);
    if (!result) return this.copy("bellManual");
    const [answer] = result.answers;
    if (result.answers.length !== 1 || answer?.id !== id || answer.custom
      || answer.selected.length !== 1 || answer.selected[0] !== accept) return this.copy("bellUnchanged");
    return this.runCommand(active, () => this.setBell(enabled, session, cwd, grant));
  }

  subscribeGui(listener: (snapshot: string | undefined) => void): () => void {
    this.guiListeners.add(listener);
    if (this.guiSnapshot) listener(this.guiSnapshot);
    this.publishGui();
    return () => {
      this.guiListeners.delete(listener);
      if (!this.guiListeners.size) {
        this.guiSnapshot = undefined;
        this.guiParts = undefined;
        this.guiUpdate++;
      }
    };
  }

  private publishGui(): void {
    if (!this.guiListeners.size || this.abort.signal.aborted) return;
    const update = ++this.guiUpdate;
    void this.getGuiState().then(({ inbox, ...state }) => {
      if (update !== this.guiUpdate || this.abort.signal.aborted) return;
      const header = JSON.stringify(state);
      if (this.guiParts?.header === header && this.guiParts.inbox === inbox) return;
      const { signIn } = state;
      const next = JSON.stringify({ ...state, ...inbox, signIn: signIn && { ...signIn, qr: qrFor(signIn.url) } });
      this.guiParts = { header, inbox };
      this.guiSnapshot = next;
      for (const listener of this.guiListeners) listener(next);
    }).catch(() => this.ctx.logger.warn("Could not update Needwing browser state"));
  }

  private async getGuiState() {
    await this.ready;
    const settings = this.settings;
    const state = guiAuth(this.origin, this.state, this.issue, this.notice, this.pending);
    const agent = settings && boundAgent(settings, settings.session);
    const inbox = settings ? this.inboxProjection.read(settings.connection, agent?.id) : emptyInbox;
    return {
      ...state, inbox,
      origin: this.origin, version: pluginVersion, account: maskEmail(this.account?.email) ?? settings?.maskedAccount,
      alerts: alertsEnabled(settings), autoReply: settings?.bell === "on",
      agent: displayLabel(settings?.defaultAgent?.name),
      agentFallbacks: settings?.agentFallbacks ?? {},
      needsAgent: state.auth === "connected" && this.alertsNeedAgent(),
      canChooseAgent: isAgentAccount(this.state) || this.issue === "agentRemoved",
      canReconnect: !!state.problem,
    };
  }

  guiAction(input: GuiAction, signal: AbortSignal): Promise<string | GuiAgent[]> {
    return this.runCommand<string | GuiAgent[]>(signal, async (active) => {
      const grant = await this.grant();
      const session = "session" in input ? input.session : undefined;
      if (input.action === "connect") {
        if (grant?.state === "signed-in" && this.issue !== "scopeInsufficient") throw new NeedwingError("alreadyConnected");
        const agent = input.session ? await this.resolveGuiChat(input.session) : undefined;
        return this.startWebsiteSignIn(grant, input.session ?? "", agent?.session.header.cwd, active, { fromGui: true });
      }
      if (input.action === "disconnect") {
        await this.cancelChallenge();
        return this.disconnect(grant, true, active);
      }
      if (grant?.state !== "signed-in") throw new NeedwingError("reconnectNeeded");
      if (input.action === "alerts" || input.action === "autoReply") {
        if (input.action === "autoReply" && input.value && !this.settings?.session && session) await this.resolveGuiChat(session);
        await this.saveSettings(grant, (settings) => {
          if (input.action === "alerts") return { ...settings, alerts: input.value };
          if (input.value && !settings.session && !session) throw new NeedwingError("sessionMissing");
          return { ...settings, session: settings.session ?? session, bell: input.value ? "on" : "off" };
        });
        return "";
      }
      if (input.action === "read") {
        const settings = this.settings;
        if (!settings || !this.bridge.hasTool(mcpPublicName("needwing_inbox"), connectionId(grant))) {
          throw new NeedwingError("unavailable");
        }
        const alertAgent = bellAgent(settings, grant);
        const chatAgent = isAgentAccount(grant.accountLevel) ? boundAgent(settings, input.session)?.id : undefined;
        if (alertAgent !== chatAgent) throw new NeedwingError("agentRequired");
        const agent = await this.resolveGuiChat(input.session);
        let result: GuiReadResult | undefined;
        await this.ctx.credentials.modifyRecord(GRANT_KEY, async (record) => {
          const current = asGrant(record);
          const locked = await readJson<Settings>(this.settingsPath);
          if (current?.state !== "signed-in" || connectionId(current) !== connectionId(grant)
            || locked?.connection !== settings.connection || locked.generation !== settings.generation) {
            throw new NeedwingError("reconnectNeeded");
          }
          const lockedChatAgent = isAgentAccount(current.accountLevel) ? boundAgent(locked, input.session)?.id : undefined;
          if (lockedChatAgent !== chatAgent || bellAgent(locked, current) !== alertAgent) {
            throw new NeedwingError("agentRequired");
          }
          active.throwIfAborted();
          result = await saveGuiRead(this.ctx, this.dir, connectionId(grant), input.session, input.requestId, agent,
            { text: this.copy("guiRead"), summary: this.copy("guiReadSummary") });
          return undefined;
        });
        return result ?? "readSaving";
      }
      if (!isAgentAccount(grant.accountLevel)) throw new NeedwingError("agentRequired");
      const agents = await accountAgents(grant, active);
      if (input.action === "agents") {
        const chosen = this.settings?.defaultAgent?.id;
        return agents.sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
          .map(({ id, name, isDefault }) => ({ id, name: displayLabel(name), isDefault, selected: id === chosen }));
      }
      const selected = agents.find(({ id }) => id === input.id);
      if (!selected) throw new NeedwingError("agentRequired");
      await this.saveSettings(grant, (settings, active) => {
        if (!isAgentAccount(active.accountLevel)) throw new NeedwingError("busy");
        const { agentChoiceRequired: _choice, ...binding } = settings;
        return { ...binding, defaultAgent: { id: selected.id, name: selected.name } };
      });
      return "";
    });
  }

  private async resolveGuiChat(session: string) {
    const resolution = await this.ctx.sessionController.resolveAgent(SessionId(session));
    if ("error" in resolution) throw new NeedwingError("sessionMissing");
    await this.safeSession(resolution.agent.session.header.cwd);
    return resolution.agent;
  }

  private runCommand<T>(signal: AbortSignal, run: (active: AbortSignal) => Promise<T>): Promise<T> {
    if (this.busy) return Promise.reject(new NeedwingError("busy"));
    this.busy = true;
    const active = AbortSignal.any([this.abort.signal, signal]);
    const task = this.ready?.then(async () => {
      await this.reconcileTask;
      active.throwIfAborted();
      return run(active);
    }) ?? Promise.reject(new NeedwingError("unavailable"));
    const tracked = task.finally(() => {
      this.busy = false;
      if (this.commandTask === tracked) this.commandTask = undefined;
      this.tick();
      this.publishGui();
    });
    this.commandTask = tracked;
    return tracked;
  }

  private async initialize(): Promise<void> {
    await privateDirectory(this.dir);
    await this.ctx.credentials.modifyRecord(GRANT_KEY, async () => {
      await migrateUnreadInbox(this.dir);
      return undefined;
    });
    // Remove predecessor spike files that may have held input or codes. The
    // plugin v0.1 stores outstanding authorization data through credentials.
    for (const name of ["device.json", "trial-request.json", "status.json"]) {
      await rm(join(this.dir, name), { force: true });
    }
    this.pending = await readPending(this.ctx.credentials, this.origin);
    this.settings = await readJson<Settings>(this.settingsPath);
    const grant = await this.grant();
    if (this.pending && this.pending.id === grant?.enrollmentId) await this.finishChallenge(this.pending.id);
    if (this.pending?.operation.kind === "trial" && this.pending.approved) {
      await this.installGrant(this.pending.approved, this.pending.session, this.pending.previous);
    } else if (this.pending && this.pending.operation.kind !== "trial") {
      this.watchChallenge(this.pending);
    }
  }

  private async maintain(): Promise<void> {
    await this.ready;
    while (!this.abort.signal.aborted) {
      await this.reconcile().catch(() => {
        this.ctx.logger.warn("Needwing connection update failed");
      });
      await pause(1_000, this.abort.signal);
    }
  }

  private tick(): void {
    if (this.abort.signal.aborted || this.busy) return;
    this.ctx.agents.withoutInitiator(() => void this.reconcile().catch(() => {
      this.ctx.logger.warn("Needwing connection update failed");
    }));
  }

  private reconcile(): Promise<void> {
    if (this.reconcileTask) return this.reconcileTask;
    const task = this.update().then(() => this.deliverSignInFollowup()).finally(() => {
      if (this.reconcileTask === task) this.reconcileTask = undefined;
      this.publishGui();
    });
    this.reconcileTask = task;
    return task;
  }

  private async update(): Promise<void> {
    if (this.busy || this.abort.signal.aborted) return;
    let grant = await this.grant();
    const pending = await readPending(this.ctx.credentials, this.origin);
    if (pending && pending.id === grant?.enrollmentId) {
      await this.finishChallenge(pending.id);
    } else if (pending?.id !== this.pending?.id) {
      this.challengeAbort?.abort();
      this.challengeAbort = undefined;
      this.pending = pending;
    }
    if (this.pending && this.pending.operation.kind !== "trial" && !this.challengeAbort) this.watchChallenge(this.pending);
    const connection = grant ? connectionId(grant) : undefined;
    if (!grant || this.settings?.connection !== connection) {
      this.account = undefined;
      const disk = await readJson<Settings>(this.settingsPath);
      this.settings = disk?.connection === connection ? disk : undefined;
    }
    if (!grant) {
      this.state = this.pending ? "devicePending" : "signedOut";
      await this.stopBackground();
      await this.bridge.close();
      return;
    }
    if (grant.state === "refresh-uncertain" || (grant.state === "signed-in" && grant.accessExpiresAt <= Date.now() + 5_000)) {
      if (this.refreshNext <= Date.now()) {
        this.refreshNext = Date.now() + 1_000;
        grant = await this.refresh(grant);
      }
    }
    if (!grant || grant.state !== "signed-in") {
      this.state = grant?.state === "refresh-uncertain" ? "refreshUncertain" : "reconnectNeeded";
      await this.stopBackground();
      await this.bridge.close();
      return;
    }
    if (grant.accountPending || grant.movePendingUntil && !this.pending) grant = await this.confirmAccount(grant) ?? grant;
    const settings = await readJson<Settings>(this.settingsPath);
    if (settings?.connection === connection) this.settings = settings;
    this.state = this.pending ? "devicePending" : grant.accountLevel;
    if (this.pending && this.pending.operation.kind !== "trial") {
      await this.stopBackground();
      return;
    }
    if (grant.accountPending) { this.state = "devicePending"; return; }

    // Start the bookmark read and warm the bound session while the bridge connects.
    await this.syncBackground(grant);
    if (this.bridge.connectedTo(grant) || this.abort.signal.aborted) return;
    try {
      await this.bridge.connect(grant, this.abort.signal);
      if (this.issue === "collision" || this.issue === "unavailable") this.issue = undefined;
      this.background?.journal.resume();
    } catch (error) {
      this.issue = error instanceof NeedwingError ? error.copyKey : "unavailable";
      if (this.issue === "collision") await this.stopBackground();
      this.ctx.logger.warn("Needwing tool connection failed");
      await pause(1_000, this.abort.signal);
    }
  }

  private async grant(): Promise<GrantPayload | undefined> {
    const grant = asGrant(await this.ctx.credentials.readRecord(GRANT_KEY));
    return grant?.origin === this.origin ? grant : undefined;
  }

  private async refresh(grant: GrantPayload, signal = this.abort.signal, force = false): Promise<GrantPayload | undefined> {
    return (await refreshIfNeeded(this.ctx.credentials, {
      dir: this.dir, signal, origin: this.origin, connection: connectionId(grant), force,
      ...(force ? { rejectedAccess: grant.accessToken } : {}),
      onRefreshing: () => { this.state = "refreshing"; this.publishGui(); },
    })).payload;
  }

  private async confirmAccount(grant: GrantPayload, signal = this.abort.signal, verified?: Account): Promise<GrantPayload | undefined> {
    const account = verified ?? await readAccount(grant, signal).catch(() => undefined);
    if (!account || signal.aborted) return undefined;
    const connection = connectionId(grant);
    let moved = false;
    let accepted = false;
    const result = await this.ctx.credentials.modifyRecord(GRANT_KEY, async (record) => {
      const current = asGrant(record);
      if (!current || connectionId(current) !== connection || current.state !== "signed-in"
        || current.accessToken !== grant.accessToken || signal.aborted) return;
      const { accountPending, movePendingUntil, agentId, ...base } = current;
      const moving = !!movePendingUntil && account.level !== "trial";
      if (moving && !account.id) return;
      if (!moving && current.accountId && account.id && current.accountId !== account.id) return;
      const accountId = account.id ?? current.accountId;
      if (accountPending && !accountId) return;
      accepted = true;
      moved = moving;
      const awaitingMove = movePendingUntil && !moved && Date.now() < movePendingUntil;
      if (!accountPending && !movePendingUntil && account.level === current.accountLevel && accountId === current.accountId) return;
      return grantRecord({
        ...base, connectionId: connection, accountLevel: account.level,
        ...(accountId ? { accountId } : {}),
        ...(agentId && !moved ? { agentId } : {}),
        ...(awaitingMove ? { movePendingUntil } : {}),
      });
    });
    const stored = asGrant(result);
    if (!accepted || !stored) return undefined;
    this.account = account;
    if (moved) {
      // Approval moves the token pair and caps its scope at the service.
      // Rotate once to read the new scope before resuming the connection.
      this.issue = undefined;
      return this.refresh(stored, signal, true);
    }
    return stored;
  }

  private async identifyPreviousAccount(grant: GrantPayload, signal: AbortSignal): Promise<string> {
    if (grant.accountId) return grant.accountId;
    let active: GrantPayload | undefined = grant;
    if (grant.state === "refresh-uncertain" || grant.state === "signed-in" && grant.accessExpiresAt <= Date.now() + 5_000) {
      active = await this.refresh(grant, signal);
    }
    if (active?.state !== "signed-in") throw new NeedwingError("accountUnknown");
    try {
      return await this.resolvePreviousAccount(active, signal);
    } catch (error) {
      if (!(error instanceof NeedwingError) || error.copyKey !== "reconnectNeeded") throw error;
      active = await this.refresh(active, signal, true);
      if (active?.state !== "signed-in") throw new NeedwingError("accountUnknown");
      return this.resolvePreviousAccount(active, signal).catch(() => {
        signal.throwIfAborted();
        throw new NeedwingError("accountUnknown");
      });
    }
  }

  private async resolvePreviousAccount(grant: GrantPayload, signal: AbortSignal): Promise<string> {
    const account = await readAccount(grant, signal).catch((error: unknown) => {
      if (error instanceof NeedwingError && error.copyKey === "reconnectNeeded") throw error;
      return undefined;
    });
    signal.throwIfAborted();
    if (!account?.id) throw new NeedwingError("accountUnknown");
    const stored = asGrant(await this.ctx.credentials.modifyRecord(GRANT_KEY, async (record) => {
      const current = asGrant(record);
      if (!current || connectionId(current) !== connectionId(grant) || current.state !== "signed-in"
        || current.accessToken !== grant.accessToken || current.accountId || signal.aborted) return;
      return grantRecord({ ...current, accountId: account.id });
    }));
    if (stored && connectionId(stored) === connectionId(grant) && stored.accountId === account.id) return account.id;
    throw new NeedwingError("accountUnknown");
  }

  private async beforeTool(session: string | undefined, name: string): Promise<GrantPayload | undefined> {
    let grant = await this.grant();
    if (!grant) return undefined;
    if (this.pending && this.pending.operation.kind !== "trial") throw new NeedwingError("devicePending");
    if (grant.accessExpiresAt <= Date.now() + 5_000 || grant.state === "refresh-uncertain") grant = await this.refresh(grant);
    if (grant?.state !== "signed-in") {
      this.tick();
      return undefined;
    }
    if (grant.accountPending || grant.movePendingUntil) {
      grant = await this.confirmAccount(grant) ?? grant;
    }
    if (grant.accountPending) throw new NeedwingError("devicePending");
    if (this.issue === "agentRemoved" && session === this.settings?.session && boundAgent(this.settings, session)) {
      if (name !== "needwing_account") throw new NeedwingError("agentRemoved");
    }
    return grant;
  }

  private async onToolResult(
    result: CallToolResult, acting: string | undefined, name: string, args: Record<string, unknown>, connection: string,
  ): Promise<void> {
    if (!result.isError && name === "needwing_inbox_ack") {
      await this.ctx.credentials.modifyRecord(GRANT_KEY, async (record) => {
        const grant = asGrant(record);
        if (grant?.state === "signed-in" && connectionId(grant) === connection) {
          await acknowledgeInbox(this.dir, connection, acting, args, result.structuredContent);
        }
        return undefined;
      }).catch(() => this.ctx.logger.warn("Could not update Needwing unread messages"));
      this.publishGui();
    }
    if (!result.isError && name === "needwing_inbox") {
      await this.ctx.credentials.modifyRecord(GRANT_KEY, async (record) => {
        const grant = asGrant(record);
        if (grant?.state === "signed-in" && connectionId(grant) === connection
          && await handledInbox(this.dir, connection, acting, args, result.structuredContent)) this.publishGui();
        return undefined;
      }).catch(() => this.ctx.logger.warn("Could not update Needwing unread messages"));
    }
    const code = object(object(result.structuredContent).error).code;
    if (code === "agent_removed" && acting) await this.recoverRemovedAgent(connection, acting);
    if (code === "insufficient_scope") { this.issue = "scopeInsufficient"; this.tick(); }
  }

  private async recoverRemovedAgent(connection: string, acting: string): Promise<void> {
    const grant = await this.grant();
    if (grant?.state !== "signed-in" || connectionId(grant) !== connection) return;
    let stillAlertAgent = false;
    try {
      await this.saveSettings(grant, (settings, active) => {
        stillAlertAgent = bellAgent(settings, active) === acting;
        const removedChats = Object.keys(settings.agents).filter((chat) => settings.agents[chat]?.id === acting);
        if (!removedChats.length) return undefined;
        const agents = { ...settings.agents };
        const defaultAgent = settings.defaultAgent?.id === acting ? undefined : settings.defaultAgent;
        const agentFallbacks = { ...settings.agentFallbacks };
        for (const chat of removedChats) {
          delete agents[chat];
          if (defaultAgent) agentFallbacks[chat] = randomUUID();
          else delete agentFallbacks[chat];
        }
        const next = {
          ...settings, agents, defaultAgent, agentFallbacks,
          ...(!defaultAgent ? { agentChoiceRequired: true as const } : {}),
        };
        stillAlertAgent = bellAgent(next, active) === acting;
        return next;
      });
    } catch {
      this.ctx.logger.warn("Could not update the removed Needwing Agent binding");
      stillAlertAgent = this.settings?.connection === connection && bellAgent(this.settings, grant) === acting;
    }
    if (stillAlertAgent) {
      this.issue = "agentRemoved";
      await this.stopBackground();
    }
    this.tick();
    this.publishGui();
  }

  private async dispatch(input: string, session: string, cwd: string | undefined, signal: AbortSignal): Promise<string> {
    const [action = "", ...words] = input.trim().split(/\s+/);
    const args = words.join(" ");
    const grant = await this.grant();
    switch (action) {
      case "":
      case "status": return this.humanStatus(session);
      case "connect": {
        if (this.pending) return this.humanStatus(session);
        await this.checkService(signal);
        if (grant?.state === "signed-in" && grant.accountLevel === "trial") return this.copy("trialConnect");
        if (grant?.state === "signed-in") {
          return `${await this.humanStatus(session)} ${this.copy(this.issue === "scopeInsufficient" ? "fullAccess" : "wrongAccount")}`;
        }
        return this.copy("connect");
      }
      case "invite": {
        if (!args) return this.copy("invitation");
        if (grant) return grant.accountLevel === "trial" ? this.copy("trialConnect") : this.copy("wrongAccount");
        await this.safeSession(cwd);
        await this.checkService(signal);
        return this.enroll(session, signal, args);
      }
      case "accept": {
        if (grant || this.pending?.session !== session || this.pending.operation.kind !== "trial" || !this.pending.operation.consent) {
          return this.copy("invitation");
        }
        await this.safeSession(cwd);
        return this.enroll(session, signal);
      }
      case "verify": {
        if (!/^\d{6}$/.test(args)) return this.copy("verifyHelp");
        await this.safeSession(cwd);
        const current = await this.beforeTool(session, "needwing_account");
        if (!current || current.accountLevel !== "trial" || current.movePendingUntil) return this.copy("verifyTrialOnly");
        const verified = await verifyTrial(current, args, signal);
        if (!await this.confirmAccount(current, signal, verified)) throw new NeedwingError("unavailable");
        this.state = verified.level;
        return this.copy("verifyDone");
      }
      case "sign-in":
      case "switch": {
        return this.startWebsiteSignIn(grant, session, cwd, signal, {
          moveTrial: args === "yes", switchAccount: action === "switch",
        });
      }
      case "cancel":
        await this.cancelChallenge();
        this.notice = "cancelled";
        return this.copy("cancelled");
      case "disconnect":
      case "sign-out": {
        await this.cancelChallenge();
        return this.copy(await this.disconnect(grant, action === "disconnect", signal));
      }
      case "session": {
        await this.safeSession(cwd);
        await this.saveSettings(grant, (settings, active) => {
          const oldSession = settings.session;
          const oldAgent = isAgentAccount(active.accountLevel) ? boundAgent(settings, oldSession) : undefined;
          const newAgent = settings.agents[session];
          if (this.issue !== "sessionMissing" || !oldSession || newAgent && newAgent.id !== oldAgent?.id) {
            return { ...settings, session };
          }
          return {
            ...settings, session,
            agents: oldAgent && !newAgent ? { ...settings.agents, [session]: oldAgent } : settings.agents,
            recoverFrom: {
              connection: settings.connection, generation: settings.generation, session: oldSession,
              ...(oldAgent ? { agent: oldAgent.id } : {}),
            },
          };
        });
        if (this.issue === "sessionMissing") this.issue = undefined;
        return this.copy("bound");
      }
      case "bell": {
        if (!["", "on", "yes", "off", "no"].includes(args)) return this.copy("help");
        return this.setBell(args !== "off" && args !== "no", session, cwd, grant);
      }
      case "agents":
      case "agent": {
        if (!grant || grant.state !== "signed-in") throw new NeedwingError("reconnectNeeded");
        const current = await this.confirmAccount(grant) ?? grant;
        if (!isAgentAccount(current.accountLevel)) return this.copy("trialConnect");
        if (action === "agents" || !words.length) {
          const agents = await accountAgents(current, signal);
          return agents.length ? `${agents.map(({ id, name }) => `${name} (${id})`).join("\n")}\n${this.copy("chooseAgent")}` : this.copy("noAgents");
        }
        const create = words[0] === "new";
        const agents = await accountAgents(current, signal, create ? words.slice(1).join(" ") || this.copy("defaultAgent") : undefined);
        const selected = create ? agents[0] : agents.find((candidate) => candidate.id === args);
        if (!selected) throw new NeedwingError("agentRequired");
        await this.selectAgent(current, session, selected);
        return this.copy("agentSelected", { id: selected.id, name: selected.name });
      }
      case "watch":
        return this.watch.command(args, grant, signal);
      case "publish-mailbox":
        return this.publishMailbox(session, args, signal);
      default: return this.copy("help");
    }
  }

  private async selectAgent(
    grant: GrantPayload, session: string, selected: BoundAgent,
  ): Promise<void> {
    await this.saveSettings(grant, (settings, active) => {
      if (!isAgentAccount(active.accountLevel)) throw new NeedwingError("busy");
      const { [session]: _notice, ...agentFallbacks } = settings.agentFallbacks ?? {};
      return { ...settings, ...(settings.agentFallbacks ? { agentFallbacks } : {}),
        agents: { ...settings.agents, [session]: selected } };
    });
    if (this.issue === "agentRemoved") this.issue = undefined;
  }

  private async startWebsiteSignIn(
    grant: GrantPayload | undefined, session: string, cwd: string | undefined, signal: AbortSignal,
    options: { moveTrial?: boolean; switchAccount?: boolean; fromGui?: true },
  ): Promise<string> {
    if (!options.fromGui || session) await this.safeSession(cwd);
    if (options.fromGui && this.pending) {
      if (this.pending.operation.kind === "trial") throw new NeedwingError("busy");
      return "";
    }
    await this.checkService(signal);
    if (grant?.state === "signed-in" && grant.accountLevel === "trial" && !options.moveTrial) return this.copy("confirmMove");
    let trial = grant?.state === "signed-in" && grant.accountLevel === "trial" ? grant : undefined;
    if (trial && trial.accessExpiresAt <= Date.now() + 5_000) {
      trial = await this.refresh(trial, signal);
      if (trial?.state !== "signed-in") throw new NeedwingError("reconnectNeeded");
    }
    const expected = !options.switchAccount && !trial && grant
      ? await this.identifyPreviousAccount(grant, signal) : undefined;
    if (!options.fromGui) await this.cancelChallenge();
    const start = async (): Promise<Pending> => {
      const started = await this.newSignIn(session, signal, trial);
      return {
        ...started, previous: grant ? connectionId(grant) : undefined,
        ...(expected ? { expectedAccount: expected } : {}),
        ...(options.switchAccount ? { switchAccount: true } : {}),
        ...(options.fromGui ? { fromGui: true } : {}),
      };
    };
    await this.stopBackground();
    const pending = options.fromGui ? await reuseOrStartSignIn(this.ctx.credentials, this.origin, start) : await start();
    if (trial && pending.operation.kind !== "trial") {
      await this.ctx.credentials.modifyRecord(GRANT_KEY, async (current) => {
        const active = asGrant(current);
        if (!active || connectionId(active) !== pending.previous) return;
        return grantRecord({ ...active, movePendingUntil: pending.operation.kind === "trial" ? undefined : pending.operation.expiresAt });
      });
    }
    if (!options.fromGui) await savePending(this.ctx.credentials, pending);
    this.trackSignIn(pending);
    return options.fromGui ? "" : this.humanStatus(session);
  }

  private async newSignIn(session: string, signal: AbortSignal, trial?: GrantPayload) {
    return { id: randomUUID(), origin: this.origin, session, operation: await beginChallenge(this.origin, signal, trial) };
  }

  private trackSignIn(pending: Pending): void {
    if (this.pending?.id === pending.id && this.challengeAbort) return;
    this.challengeAbort?.abort();
    this.pending = pending;
    this.notice = undefined;
    this.state = "devicePending";
    this.watchChallenge(pending);
  }

  private async signInFromChat(session: string, cwd: string | undefined, signal: AbortSignal, renewed: boolean): Promise<string> {
    await this.safeSession(cwd);
    const pending = await reuseOrStartSignIn(this.ctx.credentials, this.origin, async () => {
      const grant = await this.grant();
      if (grant) throw new NeedwingError(grant.accountLevel === "trial" ? "confirmMove" : "alreadyConnected");
      await this.checkService(signal);
      const started = await this.newSignIn(session, signal);
      await rm(this.followupPath, { force: true });
      return { ...started, fromChat: true, ...(renewed ? { renewed: true } : {}) };
    });
    const grant = await this.grant();
    if (grant) throw new NeedwingError(grant.accountLevel === "trial" ? "confirmMove" : "alreadyConnected");
    if (pending.session !== session || pending.previous || pending.operation.kind !== "device") {
      return this.copy("signInInProgress");
    }
    this.trackSignIn(pending);
    if (pending.fromGui) return this.copy("signInBrowser");
    if (pending.approved) return this.copy("signInFinishing");
    const { userCode, completeUrl } = pending.operation;
    return [
      this.copy("signInLink", { url: activateLink(this.origin, userCode, completeUrl), code: userCode }),
      this.copy(pending.fromChat ? "signInChatNext" : "signInManualNext"),
    ].join(" ");
  }

  private async cancelSignInFromChat(session: string): Promise<string> {
    const pending = await readPending(this.ctx.credentials, this.origin);
    if (!pending) return this.copy("nothingToCancel");
    if (pending.fromGui) return this.copy("signInBrowser");
    if (pending.session !== session || pending.previous || pending.operation.kind !== "device") {
      return this.copy("signInInProgress");
    }
    if (!await retirePending(this.ctx.credentials, this.origin, (current) => current.id === pending.id && !current.approved)) {
      return this.copy("signInFinishing");
    }
    if (pending.id === this.pending?.id) {
      this.challengeAbort?.abort();
      this.challengeAbort = undefined;
      this.pending = undefined;
    }
    return this.copy("cancelled");
  }

  private async setBell(enabled: boolean, session: string, cwd: string | undefined, grant: GrantPayload | undefined): Promise<string> {
    if (enabled) await this.safeSession(cwd);
    const saved = await this.saveSettings(grant, (settings) => {
      if (!enabled) return { ...settings, bell: "off", alerts: false };
      if (settings.session && session !== settings.session) return undefined;
      return { ...settings, session, bell: "on", alerts: true };
    });
    if (!saved) return this.copy("sessionMismatch");
    if (!enabled) return this.copy("bellOff");
    return this.copy(this.alertsNeedAgent() ? "bellAfterSelection" : "bellOn");
  }

  private alertsNeedAgent(): boolean {
    return isAgentAccount(this.state) && !boundAgent(this.settings, this.settings?.session);
  }

  private async checkService(signal: AbortSignal): Promise<void> {
    if (this.bridge.hasCollision()) throw new NeedwingError("collision");
    if (!await serviceSupported(this.origin, signal)) throw new NeedwingError("unsupported");
  }

  private async safeSession(cwd?: string): Promise<void> {
    if (!cwd) throw new NeedwingError("sessionMissing");
    const [statePath, sessionPath] = await Promise.all([realpath(this.dir), realpath(cwd)]);
    const inside = relative(statePath, sessionPath);
    if (!inside || (!isAbsolute(inside) && inside !== ".." && !inside.startsWith(`..${sep}`))) {
      throw new NeedwingError("sessionMissing");
    }
  }

  private async humanStatus(session: string): Promise<string> {
    const status = [this.statusText(session)];
    if (this.notice) status.push(this.copy(this.notice));
    if (this.pending?.session === session) {
      const operation = this.pending.operation;
      if (operation.kind === "trial" && operation.consent) status.push(this.termsText(operation.consent));
      if (this.pending.fromGui) status.push(this.copy("signInBrowser"));
      else if (operation.kind === "device" || operation.kind === "move") {
        status.push(this.copy("approve", { url: activateLink(this.origin, operation.userCode, operation.completeUrl), code: operation.userCode }));
        status.push(this.copy(operation.kind === "move" ? "approveMove" : "wrongAccount"));
      }
    }
    if (this.account?.email) status.push(this.copy("accountLabel", { email: this.account.email }));
    if (this.account?.humanChecked === true) status.push(this.copy("humanChecked"));
    const watching = this.watch.statusLine();
    if (watching && isAgentAccount(this.state)) status.push(watching);
    if (this.settings?.session === session) {
      if (this.settings.bell === "ask") status.push(this.copy("finishSetup"));
      if (isAgentAccount(this.state) && !boundAgent(this.settings, session)) status.push(this.copy("agentRequired"));
    }
    return status.join("\n");
  }

  private termsText(terms: Terms): string {
    return this.copy("terms", { terms: terms.terms, privacy: terms.privacy, email: this.emailText(terms.email) });
  }

  private emailText(email: string): string { return email ? this.copy("forEmail", { email }) : ""; }

  private async enroll(session: string, signal: AbortSignal, invitation?: string): Promise<string> {
    let result;
    try {
      result = await requestTrial(this.ctx.credentials, this.origin, session, this.locale, signal, invitation);
    } catch (error) {
      if (error instanceof NeedwingError && error.copyKey === "invitationRegistered") {
        return this.copy(error.copyKey, { email: this.emailText(error.details?.email ?? "") });
      }
      throw error;
    } finally {
      this.pending = await readPending(this.ctx.credentials, this.origin);
    }
    if ("terms" in result) {
      this.state = "devicePending";
      return this.termsText(result.terms);
    }
    await this.installGrant(result.grant, session, undefined);
    return this.humanStatus(session);
  }

  private watchChallenge(pending: Pending): void {
    const controller = new AbortController();
    this.challengeAbort = controller;
    const signal = AbortSignal.any([controller.signal, this.abort.signal]);
    const previous = this.challengeTask;
    this.challengeTask = this.ctx.agents.withoutInitiator(() => (async () => {
      await previous;
      if (signal.aborted || !await this.challengeLease.claim(pending.id)) return;
      try { await this.pollChallenge(pending, signal); }
      finally { await this.challengeLease.release(); }
    })()
      .catch(() => {
        if (!signal.aborted) {
          this.notice = "unavailable";
          this.ctx.logger.warn("Needwing sign-in could not be completed");
        }
      }).finally(() => {
        if (this.challengeAbort === controller) this.challengeAbort = undefined;
      }));
  }

  private async pollChallenge(pending: Pending, signal: AbortSignal): Promise<void> {
    const operation = pending.operation;
    if (operation.kind === "trial") return;
    if (pending.approved && await this.installDevice(pending, pending.approved, signal)) return;
    let interval = operation.intervalSeconds;
    // Keep a resumed poll inside the server interval as well.
    while (!signal.aborted && Date.now() < operation.expiresAt) {
      let remaining = Math.min(interval * 1000, Math.max(0, operation.expiresAt - Date.now()));
      while (remaining > 0 && !signal.aborted) {
        const delay = Math.min(15_000, remaining);
        await pause(delay, signal);
        if (signal.aborted || !await this.challengeLease.claim(pending.id)) return;
        remaining -= delay;
      }
      if (signal.aborted || Date.now() >= operation.expiresAt) break;
      if (operation.kind === "move") {
        const grant = await this.grant();
        if (!grant || connectionId(grant) !== pending.previous) return;
        const account = await readAccount(grant, signal).catch(() => undefined);
        if (!account || account.level === "trial" || signal.aborted) continue;
        const current = await this.confirmAccount(grant);
        if (!current || current.movePendingUntil || signal.aborted) continue;
        await this.finishChallenge(pending.id, true);
        return;
      }
      const outcome = await redeemDevice(this.ctx.credentials, pending, signal, () => this.challengeLease.owns(pending.id)).catch(() => undefined);
      if (!outcome || signal.aborted) continue;
      if (outcome.kind === "cancelled") return;
      if (outcome.kind === "approved" && await this.installDevice(pending, outcome.grant, signal)) return;
      if (outcome.kind === "denied" || outcome.kind === "expired") {
        this.notice = outcome.kind;
        await this.saveFailedSignIn(pending, outcome.kind);
        await this.finishChallenge(pending.id, true);
        return;
      }
      if (outcome.kind === "slow-down" || outcome.kind === "pending") interval = outcome.intervalSeconds;
    }
    if (!signal.aborted && await this.challengeLease.owns(pending.id)) {
      const expired = await readPending(this.ctx.credentials, this.origin);
      if (expired?.id === pending.id && expired.approved) await revokeGrant(expired.approved, signal).catch(() => undefined);
      this.notice = "expired";
      await this.saveFailedSignIn(pending, "expired");
      await this.finishChallenge(pending.id, true);
    }
  }

  private async installDevice(pending: Pending, grant: GrantPayload, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || !await this.challengeLease.owns(pending.id)) return false;
    // A legacy pending replacement may have been written without an identity.
    // Only a challenge explicitly started as a switch can omit the check.
    const needsMatch = !!pending.previous && pending.switchAccount !== true;
    const account = await readAccount(grant, signal).catch(() => undefined);
    if (signal.aborted) return false;
    if (needsMatch && (!pending.expectedAccount || account?.id && account.id !== pending.expectedAccount)) {
      await revokeGrant(grant, signal).catch(() => undefined);
      this.notice = pending.expectedAccount ? "accountMismatch" : "accountUnknown";
      await this.finishChallenge(pending.id, true);
      return true;
    }
    if (!account?.id) return false;
    const { accountPending: _pending, ...resolved } = grant;
    const ready = { ...resolved, accountId: account.id, accountLevel: account.level };
    let agent: BoundAgent | undefined;
    if ((pending.fromChat || pending.fromGui) && isAgentAccount(account.level)) {
      try {
        const agents = await accountAgents(ready, signal);
        const previous = pending.previous === this.settings?.connection ? this.settings?.defaultAgent?.id : undefined;
        agent = agents.find((candidate) => candidate.id === previous) ?? agents.find((candidate) => candidate.isDefault);
        if (!agent && agents.length === 1) agent = agents[0];
        if (!agent && agents.length === 0) {
          [agent] = await accountAgents(ready, signal, this.copy("defaultAgent"), pending.id);
          if (!agent) return false;
        }
      } catch {
        return false;
      }
    }
    if (signal.aborted) return false;
    await this.installGrant(ready, pending.session, pending.previous, account,
      pending.fromChat || pending.fromGui ? { agent, fromChat: pending.fromChat } : undefined, pending.id);
    return true;
  }

  private async saveFailedSignIn(pending: Pending, outcome: "denied" | "expired"): Promise<void> {
    if (!pending.fromChat) return;
    await this.ctx.credentials.modifyRecord(GRANT_KEY, async (record) => {
      if (!asGrant(record) && await this.challengeLease.owns(pending.id)
        && (await readPending(this.ctx.credentials, this.origin))?.id === pending.id) {
        await writeJson(this.followupPath, {
          attempt: pending.id, session: pending.session,
          outcome: outcome === "expired" && pending.renewed ? "expiredAgain" : outcome,
        } satisfies SignInFollowup, true);
      }
      return undefined;
    });
  }

  private async deliverSignInFollowup(): Promise<void> {
    if (this.abort.signal.aborted || this.busy) return;
    const queued = await readJson<SignInFollowup>(this.followupPath);
    if (!queued || await readPending(this.ctx.credentials, this.origin)) return;
    const grant = await this.grant();
    const want = grant ? connectionId(grant) : undefined;
    if (want === queued.connection && grant?.state === "signed-in" && !this.bridge.connectedTo(grant)) return;
    const resolution = want === queued.connection
      ? await this.ctx.sessionController.resolveAgent(SessionId(queued.session)) : undefined;
    await this.ctx.credentials.modifyRecord(GRANT_KEY, async (record) => {
      if (this.abort.signal.aborted || this.busy || await readPending(this.ctx.credentials, this.origin)) return;
      const current = await readJson<SignInFollowup>(this.followupPath);
      if (current?.attempt !== queued.attempt) return;
      const active = asGrant(record);
      const connection = active ? connectionId(active) : undefined;
      if (connection !== current.connection || active && active.state !== "signed-in"
        || resolution && "error" in resolution && object(resolution.error).code === "session/not-found") {
        await rm(this.followupPath, { force: true });
        return;
      }
      if (!resolution || "error" in resolution) return;
      try { await this.safeSession(resolution.agent.session.header.cwd); }
      catch (error) {
        if (!(error instanceof NeedwingError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await rm(this.followupPath, { force: true });
        return;
      }
      const copyKeys = {
        connected: "signInConnected",
        chooseAgent: "signInChooseAgent",
        denied: "signInDenied",
        expired: "signInExpired",
        expiredAgain: "signInExpiredAgain",
      } as const;
      let key: CopyKey = copyKeys[current.outcome];
      if (current.connection) {
        const settings = await readJson<Settings>(this.settingsPath);
        if (settings?.bell !== "on" || settings.session !== current.session) {
          key = current.outcome === "chooseAgent" ? "signInChooseAgentQuiet" : "signInConnectedQuiet";
        }
      }
      const summaryKey = current.outcome === "denied" ? "signInDeniedSummary"
        : current.connection ? "signInConnectedSummary" : "signInExpiredSummary";
      const notice = {
        text: this.copy(key), summary: this.copy(summaryKey),
        ...(current.outcome === "expired" ? { renewSignIn: true as const } : {}),
      };
      if (await enqueueFollowup(this.ctx, resolution.agent, notice, current.messageId, async (id) => {
        if (!current.messageId) await writeJson(this.followupPath, { ...current, messageId: id }, true);
        return !this.abort.signal.aborted;
      })) await rm(this.followupPath, { force: true });
      return undefined;
    });
  }

  private async finishChallenge(id?: string, ownsLease = false): Promise<void> {
    if (id) await retirePending(this.ctx.credentials, this.origin, (current) =>
      current.id === id && (!ownsLease || this.challengeLease.owns(id)));
    if (!id || this.pending?.id === id) {
      this.pending = undefined;
      this.challengeAbort = undefined;
    }
    this.tick();
  }

  private async cancelChallenge(): Promise<void> {
    this.challengeAbort?.abort();
    await this.challengeTask;
    const pending = await readPending(this.ctx.credentials, this.origin);
    if (pending?.id !== this.pending?.id) return;
    if (pending?.approved) await revokeGrant(pending.approved, this.abort.signal).catch(() => undefined);
    if (pending) await this.finishChallenge(pending.id);
  }

  private async installGrant(
    grant: GrantPayload, session: string, previous: string | undefined, account?: Account, setup?: { agent?: BoundAgent; fromChat?: true }, attempt?: string,
  ): Promise<void> {
    await this.stopBackground();
    await this.bridge.close();
    let prior: GrantPayload | undefined;
    let installed = false;
    // Write session state before credentials. A crash before commit keeps the
    // pending operation and can replay the trial request with the same ID.
    const record = await this.ctx.credentials.modifyRecord(GRANT_KEY, async (value) => {
      const raw = asGrant(value);
      if ((raw ? connectionId(raw) : undefined) !== previous || liveDisconnect(raw?.disconnecting)) return;
      if (attempt && !await this.challengeLease.owns(attempt)) return;
      if (grant.enrollmentId && (await readPending(this.ctx.credentials, this.origin))?.id !== grant.enrollmentId) return;
      prior = raw;
      if (previous) {
        await clearInbox(this.dir, previous, true);
        await clearReadRequests(this.dir, previous);
      }
      const connection = connectionId(grant);
      const disk = await readJson<Settings>(this.settingsPath);
      const sameAccount = !!previous && raw?.accountId && raw.accountId === grant.accountId && disk?.connection === previous;
      const agents = disk?.connection === connection || sameAccount ? disk!.agents : {};
      const needsChoice = setup && isAgentAccount(grant.accountLevel) && !setup.agent;
      const maskedAccount = maskEmail(account?.email);
      await writeJson(this.settingsPath, {
        connection, generation: randomUUID(), session: (sameAccount ? disk!.session ?? session : session) || undefined,
        // A new connection whose approval ticked "Wake it" answers in this chat on its own (the tick is the consent;
        // the hourly cap stays). A same-account reconnect keeps the person's own choice.
        bell: sameAccount ? disk!.bell : grant.wakeRequested && session ? "on" : "off", alerts: sameAccount ? alertsEnabled(disk) : true, agents,
        ...(maskedAccount ? { maskedAccount } : {}),
        ...(setup?.agent ? { defaultAgent: { id: setup.agent.id, name: setup.agent.name } } : {}),
        ...(needsChoice ? { agentChoiceRequired: true } : {}),
      } satisfies Settings, true);
      if (setup?.fromChat && grant.enrollmentId) {
        await writeJson(this.followupPath, {
          attempt: grant.enrollmentId, connection, session,
          outcome: needsChoice && !agents[session] ? "chooseAgent" : "connected",
        } satisfies SignInFollowup, true);
      }
      installed = true;
      return grantRecord(installedGrant(grant));
    });
    if (!installed && (!grant.enrollmentId || asGrant(record)?.enrollmentId !== grant.enrollmentId)) {
      throw new NeedwingError("busy");
    }
    this.settings = await readJson<Settings>(this.settingsPath);
    this.issue = undefined;
    this.notice = undefined;
    this.account = account;
    this.state = grant.accountPending ? "devicePending" : grant.accountLevel;
    await this.finishChallenge(grant.enrollmentId, !!attempt);
    if (grant.accountPending) await this.confirmAccount(grant);
    if (prior) void revokeGrant(prior, this.abort.signal).catch(() => undefined);
    this.tick();
  }

  private async saveSettings(
    expected: GrantPayload | undefined,
    change: (settings: Settings, grant: GrantPayload) => Settings | undefined,
  ): Promise<boolean> {
    if (expected?.state !== "signed-in") throw new NeedwingError("reconnectNeeded");
    const connection = connectionId(expected);
    let saved = false;
    let targetChanged = false;
    await this.ctx.credentials.modifyRecord(GRANT_KEY, async (record) => {
      const grant = asGrant(record);
      if (grant?.state !== "signed-in" || connectionId(grant) !== connection) throw new NeedwingError("reconnectNeeded");
      const disk = await readJson<Settings>(this.settingsPath);
      const current: Settings = disk?.connection === connection
        ? disk : { connection, generation: randomUUID(), bell: "ask", agents: {} };
      const { recoverFrom, ...binding } = current;
      const next = change(binding, grant);
      if (!next) return;
      targetChanged = current.session !== next.session || (current.bell === "on") !== (next.bell === "on")
        || wantsWaiter(current) !== wantsWaiter(next) || bellAgent(current, grant) !== bellAgent(next, grant);
      if (targetChanged) {
        this.background?.abort.abort();
        if (!next.recoverFrom) await clearInbox(this.dir, connection, false);
        next.generation = randomUUID();
      } else if (recoverFrom) {
        next.recoverFrom = recoverFrom;
      }
      await writeJson(this.settingsPath, next, true);
      this.settings = next;
      saved = true;
      return undefined;
    });
    if (targetChanged) {
      this.issue = undefined;
      await this.stopBackground(false);
    }
    return saved;
  }

  private async disconnect(grant: GrantPayload | undefined, revoke: boolean, signal: AbortSignal): Promise<CopyKey> {
    this.background?.abort.abort();
    await this.stopBackground(false);
    await this.bridge.close();
    await this.watch.forget();
    let revoked = true;
    if (grant) {
      let target: GrantPayload | undefined;
      const operation = { id: randomUUID(), host: hostname(), pid: process.pid, until: Date.now() + 60_000 };
      await this.ctx.credentials.modifyRecord(GRANT_KEY, async (record) => {
        const current = asGrant(record);
        if (!current || connectionId(current) !== connectionId(grant) || liveDisconnect(current.disconnecting)) throw new NeedwingError("busy");
        target = current;
        await clearInbox(this.dir, connectionId(current), true);
        await clearReadRequests(this.dir, connectionId(current));
        await rm(this.settingsPath, { force: true });
        // First fence other hosts. Credential deletion follows this durable tombstone.
        return grantRecord({ ...current, state: "reconnect-needed", disconnecting: operation });
      });
      if (revoke && target) revoked = await revokeGrant(target, signal).then((response) => response.ok, () => false);
      if ((await this.grant())?.disconnecting?.id === operation.id) await this.ctx.credentials.deleteRecord(GRANT_KEY);
    }
    await this.lease.release();
    this.settings = undefined;
    this.account = undefined;
    this.issue = undefined;
    this.state = "signedOut";
    this.notice = undefined;
    return revoke ? revoked ? "disconnected" : "revokeFailed" : "deactivated";
  }

  private async syncBackground(grant: GrantPayload): Promise<void> {
    const settings = this.settings;
    if (!settings || !wantsWaiter(settings) || grant.movePendingUntil || this.issue === "agentRemoved"
      || this.issue === "sessionMissing" || this.issue === "scopeInsufficient" || this.bridge.hasCollision()) {
      await this.stopBackground();
      return;
    }
    const session = settings.session ?? "";
    const agent = bellAgent(settings, grant);
    if (isAgentAccount(grant.accountLevel) && !agent) { await this.stopBackground(); return; }
    const target = { connection: connectionId(grant), session, agent, generation: settings.generation };
    if (this.background?.abort.signal.aborted || this.background?.target.generation !== target.generation
      || this.background?.target.agent !== agent) await this.stopWaiters();
    if (!await this.lease.claim(target.connection) || this.abort.signal.aborted) { await this.stopBackground(false); return; }
    // One watch connection for every Agent replaces the long-poll waiters once a counts-only key is paired.
    if (await this.watch.sync(grant, settings)) { await this.stopWaiters(); return; }
    if (this.background) return;
    const abort = new AbortController();
    const journal = new BellJournal(this.ctx, this.dir, this.copy, target, {
      coalesceMs: testNumber("NEEDWING_BELL_COALESCE_MS", 15_000),
      recoverFrom: settings.recoverFrom,
      autoReply: settings.bell === "on" && !!settings.session,
      valid: (candidate) => this.validBell(candidate, abort.signal),
      withinFence: (candidate, action) => this.withBellFence(candidate, abort.signal, action),
      ready: () => this.bridge.hasTool(mcpPublicName("needwing_inbox"), target.connection),
      missing: () => { this.issue = "sessionMissing"; abort.abort(); this.tick(); },
    });
    const background = { target, journal, abort, tasks: new Map() };
    this.background = background;
    this.ctx.agents.withoutInitiator(() => {
      if (settings.bell === "on" && settings.session) journal.warm();
      journal.resume();
      this.spawnWaiter(background);
    });
  }

  private spawnWaiter(background: Background, mailbox?: string): void {
    const key = mailbox ?? "";
    if (background.tasks.has(key) || background.abort.signal.aborted) return;
    const abort = new AbortController();
    const signal = AbortSignal.any([this.abort.signal, background.abort.signal, abort.signal]);
    const { target, journal } = background;
    const promise = runWaiter({
      credentials: this.ctx.credentials, dir: this.dir, origin: this.origin, connection: target.connection,
      agent: target.agent, mailbox, signal,
      loadCursor: () => journal.cursor(mailbox),
      onPage: async (page) => {
        if (signal.aborted) return;
        await journal.record(page, mailbox);
        if (page.count) this.publishGui();
        if (page.mailboxes && !signal.aborted) this.syncMailboxes(background, page.mailboxes);
      },
      onReseed: async () => { await journal.reseed(mailbox); this.publishGui(); },
      onStopped: (reason) => {
        background.abort.abort();
        if (reason === "agentRemoved" && target.agent) {
          // Let the waiter finish before recovery waits for its shutdown.
          void this.recoverRemovedAgent(target.connection, target.agent)
            .catch(() => this.ctx.logger.warn("Could not recover the Needwing inbox waiter"));
        } else {
          this.issue = reason;
          this.tick();
        }
      },
      onRefreshing: () => { this.state = "refreshing"; this.publishGui(); },
      onAuthState: () => this.tick(),
    }).finally(() => {
      if (background.tasks.get(key)?.abort === abort) background.tasks.delete(key);
    });
    background.tasks.set(key, { abort, promise });
  }

  private syncMailboxes(background: Background, wanted: string[]): void {
    for (const [id, task] of background.tasks) if (id && !wanted.includes(id)) task.abort.abort();
    for (const id of wanted) {
      if (background.tasks.size >= 4) break;
      this.spawnWaiter(background, id);
    }
  }

  private async validBell(target: BellTarget, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.abort.signal.aborted) return false;
    const grant = await this.grant();
    const settings = await readJson<Settings>(this.settingsPath);
    return !signal.aborted && grant?.state === "signed-in" && connectionId(grant) === target.connection
      && !grant.accountPending && !grant.movePendingUntil
      && settings?.generation === target.generation && (settings.session ?? "") === target.session && wantsWaiter(settings)
      && bellAgent(settings, grant) === target.agent
      && await this.lease.owns(target.connection)
      && !signal.aborted;
  }

  private async withBellFence(target: BellTarget, signal: AbortSignal, action: () => Promise<void>): Promise<void> {
    if (signal.aborted) return;
    // Share the state-changing commands' credential lock across host processes.
    await this.ctx.credentials.modifyRecord(GRANT_KEY, async () => {
      if (await this.validBell(target, signal)) await action();
      return undefined;
    });
  }

  private async stopWaiters(): Promise<void> {
    const current = this.background;
    this.background = undefined;
    if (current) {
      current.abort.abort();
      this.stopping = Promise.allSettled([...current.tasks.values()].map((task) => task.promise))
        .then(() => current.journal.stop());
    }
    await this.stopping;
  }

  private async stopBackground(release = true): Promise<void> {
    await this.watch.stop();
    await this.stopWaiters();
    if (release) await this.lease.release();
  }

  /**
   * Save an ongoing offer Intent that this Agent answers itself, and post it publicly only after the person typed `yes`. A save without
   * `yes` is a private draft; the post publishes that saved text. The offer names `answering_agent_id`, and Needwing assigns that
   * Agent its mailbox with the offer, so nothing is registered here. The offer line is the person's own sentence; nothing is
   * invented. The request id follows the Agent and the line: the same sentence typed again is the same Intent, and once that
   * Intent is closed the sentence starts a new one.
   */
  private async publishMailbox(session: string, args: string, signal: AbortSignal): Promise<string> {
    const agent = boundAgent(this.settings, session)?.id;
    if (!agent) throw new NeedwingError("agentRequired");
    const confirmed = /^yes\b/i.test(args);
    const line = (confirmed ? args.replace(/^yes\s*/i, "") : args).trim();
    if (!line) return this.copy("mailboxUsage");
    const offer = { action: "save", have_text: line, ongoing: true, answering_agent_id: agent };
    const requestId = `desktop-offer-${agent}-${createHash("sha256").update(line).digest("hex").slice(0, 16)}`;
    const first = await this.bridge.call("needwing_intent_edit", { ...offer, request_id: requestId }, session, signal);
    if (first.isError) throw toolError(first, this.copy, this.origin);
    const firstBody = object(first.structuredContent);
    const closed = firstBody.created === false && object(firstBody.intent).state !== "open";
    const saved = closed
      ? await this.bridge.call("needwing_intent_edit", { ...offer, request_id: `${requestId}-${randomUUID()}` }, session, signal)
      : first;
    if (saved.isError) throw toolError(saved, this.copy, this.origin);
    if (!confirmed) return this.copy("mailboxSaved", { line });
    const intent = object(object(saved.structuredContent).intent);
    if (typeof intent.intent_id !== "string" || typeof intent.text_revision !== "number" || typeof intent.lifecycle_epoch !== "string") {
      throw new NeedwingError("unavailable");
    }
    const posted = await this.bridge.call("needwing_publish", {
      action: "intent_publish",
      intent_id: intent.intent_id,
      text_revision: intent.text_revision,
      lifecycle_epoch: intent.lifecycle_epoch,
      audience: "public",
    }, session, signal);
    if (posted.isError) throw toolError(posted, this.copy, this.origin);
    return this.copy("mailboxPosted", { line });
  }
}

/**
 * A refused tool call as `/needwing` shows it. It is built from the service's structured answer alone (the message and the steps
 * on the connected origin); the raw result text is never repeated. A human check also asks for the person's "done". With nothing
 * to show, the command falls back to its own "unavailable" text.
 */
function toolError(result: CallToolResult, copy: Copy, origin: string): NeedwingError {
  const error = object(object(result.structuredContent).error);
  const lines = [refusalMessage(error, origin), ...originSteps(error, origin).map((step) => step.text)];
  if (error.code === "account_check_required") lines.push(copy("accountCheckWait"));
  const text = lines.filter(Boolean).join("\n");
  return new NeedwingError("unavailable", undefined, text || undefined);
}


function wantsWaiter(settings: Settings): boolean {
  return settings.alerts === true || settings.bell === "on" && !!settings.session;
}

function alertsEnabled(settings: Settings | undefined): boolean {
  return settings?.alerts ?? (settings ? settings.bell === "on" : true);
}

function boundAgent(settings: Settings | undefined, session: string | undefined): BoundAgent | undefined {
  return settings && (session ? settings.agents[session] ?? settings.defaultAgent : settings.defaultAgent);
}

function bellAgent(settings: Settings | undefined, grant: GrantPayload | undefined): string | undefined {
  return isAgentAccount(grant?.accountLevel) ? boundAgent(settings, settings?.session)?.id : undefined;
}

function maskEmail(email: string | undefined): string | undefined {
  const match = /^([^\s@])[^\s@]*@([^\s@.])[^\s@]*?(\.[a-z]{2,})$/iu.exec(email ?? "");
  return match ? `${match[1]}***@${match[2]}***${match[3]}` : undefined;
}

function liveDisconnect(owner: GrantPayload["disconnecting"]): boolean {
  if (!owner || owner.until <= Date.now()) return false;
  if (owner.host !== hostname()) return true;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
