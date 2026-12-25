import type { Agent } from "@deepseek-ai/dsh-agent";
import { createHash, randomUUID } from "node:crypto";
import { realpath, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { acknowledgeInbox, BellJournal, handledInbox, handledIntentMatches, clearInbox, enqueueFollowup, migrateUnreadInbox, savedTarget, type BellTarget } from "./bell.js";
import {
  PENDING_KEY, accountHandles, activateLink, beginChallenge, createHandle, object, pause, readAccount, readPending, redeemDevice,
  retireLegacyPending, retirePending, reuseOrStartSignIn, revokeGrant, savePending, type Account, type Pending,
} from "./connect.js";
import { copyFor, NeedwingError, type Copy, type CopyKey, type Locale } from "./copy.js";
import { GRANT_KEY, asGrant, connectionId, grantRecord, installedGrant, isHandleAccount, type GrantPayload } from "./grant.js";
import { clearReadRequests, saveGuiRead, type GuiReadResult } from "./gui-read.js";
import { displayLabel, guiAuth, qrFor, type GuiAction, type GuiHandle } from "./gui-state.js";
import { checkServiceVersion, pluginVersion, type ServiceVersionStatus } from "./http.js";
import { WaiterLease } from "./lease.js";
import { McpBridge, mcpPublicName, originSteps, refusalMessage } from "./mcp-bridge.js";
import { refreshIfNeeded } from "./refresh.js";
import { InboxProjection } from "./inbox-index.js";
import { pluginStateDir, privateDirectory, readJson, testNumber, writeJson } from "./state.js";
import { LANE_SCOPES, runWaiter, type InboxLane } from "./waiter.js";
import { WatchController } from "./watch-mode.js";

/** How long an answer that the service and this plugin do not fit is kept before it is asked again. */
const VERSION_RETRY_MS = 60_000;

const emptyInbox = { unread: 0, rows: [] };

interface BoundHandle { id: string; name?: string }

interface Settings {
  connection: string;
  generation: string;
  session?: string;
  bell: "ask" | "on" | "off";
  alerts?: boolean;
  maskedAccount?: string;
  handles: Record<string, BoundHandle>;
  defaultHandle?: BoundHandle;
  handleFallbacks?: Record<string, string>;
  handleChoiceRequired?: true;
  recoverFrom?: BellTarget;
}

/** `connection.json` as 0.4.x wrote it, when a handle was an Agent. */
interface EarlierSettings {
  agents?: Settings["handles"];
  defaultAgent?: BoundHandle;
  agentFallbacks?: Settings["handleFallbacks"];
  agentChoiceRequired?: true;
}

/** Read the saved settings, under today's names whichever version wrote them; the next save keeps only today's names. */
async function readSettings(path: string): Promise<Settings | undefined> {
  const saved = await readJson<Settings & EarlierSettings>(path);
  if (!saved) return undefined;
  const { agents, defaultAgent, agentFallbacks, agentChoiceRequired, ...settings } = saved;
  return {
    ...(defaultAgent ? { defaultHandle: defaultAgent } : {}),
    ...(agentFallbacks ? { handleFallbacks: agentFallbacks } : {}),
    ...(agentChoiceRequired ? { handleChoiceRequired: agentChoiceRequired } : {}),
    ...settings,
    handles: settings.handles ?? agents ?? {},
    ...(settings.recoverFrom ? { recoverFrom: savedTarget(settings.recoverFrom) } : {}),
  };
}

interface Background {
  target: BellTarget;
  abort: AbortController;
  journal: BellJournal;
  scope: string;
  tasks: Promise<void>[];
}

export const connectActions = ["status", "sign_in", "cancel", "bell_on", "bell_off"] as const;
type ConnectAction = typeof connectActions[number];

interface SignInFollowup {
  attempt: string;
  session: string;
  connection?: string;
  outcome: "connected" | "chooseHandle" | "denied" | "expired" | "expiredAgain";
  messageId?: UserMessage["id"];
}

async function readFollowup(path: string): Promise<SignInFollowup | undefined> {
  const saved = await readJson<Omit<SignInFollowup, "outcome"> & { outcome: SignInFollowup["outcome"] | "chooseAgent" }>(path);
  // 0.4.x called the outcome `chooseAgent`.
  return saved && { ...saved, outcome: saved.outcome === "chooseAgent" ? "chooseHandle" : saved.outcome };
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
  private version?: { misfit?: "serviceOld" | "unsupported"; until: number };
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
      assertFits: () => this.assertFits(),
    });
    this.bridge = new McpBridge(ctx, {
      dir: this.dir,
      copy: this.copy,
      onRefreshing: () => { this.state = "refreshing"; this.publishGui(); },
      onAuthState: () => this.tick(),
      beforeTool: (session, name) => this.beforeTool(session, name),
      handleFor: (session) => boundHandle(this.settings, session),
      requiresHandleChoice: () => this.settings?.handleChoiceRequired === true,
      wakeStatus: () => this.wakeStatusLine(),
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
    const state = [this.state, this.issue].filter((key): key is CopyKey => key !== undefined)
      .map((key) => this.copy(key, key === "trialEnded" ? { url: this.origin } : undefined));
    const chosen = session && isHandleAccount(this.state) ? this.settings?.handles[session] : undefined;
    const name = chosen?.name?.trim();
    if (name && chosen?.id !== this.settings?.defaultHandle?.id && !/^@[a-f\d]{4,16}$/i.test(name)) {
      state.push(this.copy("handleBound", { name }));
    }
    const email = includeMaskedAccount && !this.pending ? maskEmail(this.account?.email) : undefined;
    if (email) state.push(this.copy("accountLabel", { email }));
    if (includeMaskedAccount && !this.pending && this.account?.humanChecked === true) state.push(this.copy("humanChecked"));
    if (session && this.settings?.bell === "on") {
      const here = this.settings.session === session;
      state.push(this.copy(this.alertsNeedHandle()
        ? here ? "bellAfterSelection" : "bellOtherAfterSelection"
        : here ? "bellLocation" : "bellOtherLocation"));
    } else if (session && this.settings?.bell === "off") {
      const key = !alertsEnabled(this.settings) ? "bellOff"
        : this.alertsNeedHandle() ? "quietAlertsAfterSelection" : "quietAlerts";
      state.push(this.copy(key));
    }
    return state.join(" ");
  }

  command(input: string, session: string, cwd: string | undefined, signal: AbortSignal): Promise<string> {
    return this.runCommand(signal, (active) => this.dispatch(input, session, cwd, active));
  }

  private wakeStatusLine(): string {
    if (this.settings?.bell === "on" && this.settings.session) {
      return this.copy(this.alertsNeedHandle() ? "wakeStatusWaitingHandle" : "wakeStatusOn");
    }
    return this.copy("wakeStatusOff");
  }

  async modelAction(action: ConnectAction, session: string | undefined, cwd: string | undefined, signal: AbortSignal, renewed = false, agent?: Agent): Promise<string> {
    return (await this.modelActionResult(action, session, cwd, signal, renewed, agent)).state;
  }

  async modelActionResult(
    action: ConnectAction, session: string | undefined, cwd: string | undefined, signal: AbortSignal, renewed = false, agent?: Agent,
  ): Promise<{ state: string; model_note?: string }> {
    try {
      if (action === "status") {
        await this.ready;
        const grant = await this.grant();
        if (!grant || this.account?.id !== grant.accountId) this.account = undefined;
        if (!this.account && grant?.state === "signed-in" && isHandleAccount(grant.accountLevel) && await this.serviceFits()) {
          await this.confirmAccount(grant, signal);
        }
        return { state: this.statusText(session, true) };
      }
      if (!session) throw new NeedwingError("sessionMissing");
      if (action === "bell_on" || action === "bell_off") {
        return { state: await this.confirmModelBell(action === "bell_on", session, cwd, signal, agent) };
      }
      return {
        state: await this.runCommand(signal, async (active) => {
          switch (action) {
            case "sign_in": return this.signInFromChat(session, cwd, active, renewed);
            case "cancel": return this.cancelSignInFromChat(session);
            default: return this.copy("help");
          }
        }),
      };
    } catch (error) {
      const refusal = error instanceof NeedwingError ? error : undefined;
      const key = refusal?.copyKey ?? "unavailable";
      return key === "unsupported"
        ? { state: this.copy("unsupported"), model_note: this.copy("unsupportedInstruction") }
        : { state: this.copy(key, refusal?.details) };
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
      const settings = await readSettings(this.settingsPath);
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
    const handle = settings && boundHandle(settings, settings.session);
    const inbox = settings ? this.inboxProjection.read(settings.connection, handle?.id) : emptyInbox;
    return {
      ...state, inbox,
      origin: this.origin, version: pluginVersion, account: maskEmail(this.account?.email) ?? settings?.maskedAccount,
      alerts: alertsEnabled(settings), autoReply: settings?.bell === "on",
      handle: displayLabel(settings?.defaultHandle?.name),
      handleFallbacks: settings?.handleFallbacks ?? {},
      needsHandle: state.auth === "connected" && this.alertsNeedHandle(),
      canChooseHandle: isHandleAccount(this.state) || this.issue === "handleRemoved",
      canReconnect: !!state.problem,
    };
  }

  guiAction(input: GuiAction, signal: AbortSignal): Promise<string | GuiHandle[]> {
    return this.runCommand<string | GuiHandle[]>(signal, async (active) => {
      const grant = await this.grant();
      const session = "session" in input ? input.session : undefined;
      if (input.action === "connect") {
        // A stored trial connection is not an account: Connect Needwing replaces it with the website sign-in.
        if (grant?.state === "signed-in" && !legacyTrial(grant) && this.issue !== "scopeInsufficient") throw new NeedwingError("alreadyConnected");
        const agent = input.session ? await this.resolveGuiChat(input.session) : undefined;
        return this.startWebsiteSignIn(grant, input.session ?? "", agent?.session.header.cwd, active, { fromGui: true });
      }
      if (input.action === "disconnect") {
        await this.cancelChallenge();
        return this.disconnect(grant, true, active);
      }
      if (legacyTrial(grant)) throw new NeedwingError("trialEnded", { url: this.origin });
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
      await this.assertFits();
      if (input.action === "read") {
        const settings = this.settings;
        if (!settings || !this.bridge.hasTool(mcpPublicName("needwing_inbox"), connectionId(grant))) {
          throw new NeedwingError("unavailable");
        }
        const alertHandle = bellHandle(settings, grant);
        const chatHandle = isHandleAccount(grant.accountLevel) ? boundHandle(settings, input.session)?.id : undefined;
        if (alertHandle !== chatHandle) throw new NeedwingError("handleRequired");
        const agent = await this.resolveGuiChat(input.session);
        let result: GuiReadResult | undefined;
        await this.ctx.credentials.modifyRecord(GRANT_KEY, async (record) => {
          const current = asGrant(record);
          const locked = await readSettings(this.settingsPath);
          if (current?.state !== "signed-in" || connectionId(current) !== connectionId(grant)
            || locked?.connection !== settings.connection || locked.generation !== settings.generation) {
            throw new NeedwingError("reconnectNeeded");
          }
          const lockedChatHandle = isHandleAccount(current.accountLevel) ? boundHandle(locked, input.session)?.id : undefined;
          if (lockedChatHandle !== chatHandle || bellHandle(locked, current) !== alertHandle) {
            throw new NeedwingError("handleRequired");
          }
          active.throwIfAborted();
          result = await saveGuiRead(this.ctx, this.dir, connectionId(grant), input.session, input.requestId, agent,
            { text: this.copy("guiRead"), summary: this.copy("guiReadSummary") });
          return undefined;
        });
        return result ?? "readSaving";
      }
      if (!isHandleAccount(grant.accountLevel)) throw new NeedwingError("handleRequired");
      const handles = await accountHandles(grant, active);
      if (input.action === "handles") {
        const chosen = this.settings?.defaultHandle?.id;
        return handles.sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
          .map(({ id, name, isDefault }) => ({ id, name: displayLabel(name), isDefault, selected: id === chosen }));
      }
      const selected = handles.find(({ id }) => id === input.id);
      if (!selected) throw new NeedwingError("handleRequired");
      await this.saveSettings(grant, (settings, active) => {
        if (!isHandleAccount(active.accountLevel)) throw new NeedwingError("busy");
        const { handleChoiceRequired: _choice, ...binding } = settings;
        return { ...binding, defaultHandle: { id: selected.id, name: selected.name } };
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
    await retireLegacyPending(this.ctx.credentials, this.origin);
    this.pending = await readPending(this.ctx.credentials, this.origin);
    this.settings = await readSettings(this.settingsPath);
    const grant = await this.grant();
    if (this.pending && this.pending.id === grant?.enrollmentId) await this.finishChallenge(this.pending.id);
    if (this.pending) this.watchChallenge(this.pending);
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
    if (this.pending && !this.challengeAbort) this.watchChallenge(this.pending);
    const connection = grant ? connectionId(grant) : undefined;
    if (!grant || this.settings?.connection !== connection) {
      this.account = undefined;
      const disk = await readSettings(this.settingsPath);
      this.settings = disk?.connection === connection ? disk : undefined;
    }
    if (!grant) {
      this.state = this.pending ? "devicePending" : "signedOut";
      await this.stopBackground();
      await this.bridge.close();
      return;
    }
    if (legacyTrial(grant)) {
      // A stored trial connection is from before registered accounts, and the service lists no tool for it. Nothing is sent for it,
      // not even a token refresh: the person signs in with an account on the website (`trialEnded`).
      this.state = "trialEnded";
      this.issue = undefined;
      await this.stopBackground();
      await this.bridge.close();
      return;
    }
    // Before the token refresh, the account read and everything else a saved connection sends.
    if (grant.state !== "reconnect-needed" && !await this.serviceFits()) {
      this.state = this.pending || grant.accountPending ? "devicePending" : stateLevel(grant.accountLevel);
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
    if (grant.accountPending) grant = await this.confirmAccount(grant) ?? grant;
    const settings = await readSettings(this.settingsPath);
    if (settings?.connection === connection) this.settings = settings;
    this.state = this.pending ? "devicePending" : stateLevel(grant.accountLevel);
    if (this.pending) {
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

  private async confirmAccount(grant: GrantPayload, signal = this.abort.signal): Promise<GrantPayload | undefined> {
    const account = await readAccount(grant, signal).catch(() => undefined);
    if (!account || signal.aborted) return undefined;
    const connection = connectionId(grant);
    let accepted = false;
    const result = await this.ctx.credentials.modifyRecord(GRANT_KEY, async (record) => {
      const current = asGrant(record);
      if (!current || connectionId(current) !== connection || current.state !== "signed-in"
        || current.accessToken !== grant.accessToken || signal.aborted) return;
      const { accountPending, ...base } = current;
      if (current.accountId && account.id && current.accountId !== account.id) return;
      const accountId = account.id ?? current.accountId;
      if (accountPending && !accountId) return;
      accepted = true;
      if (!accountPending && account.level === current.accountLevel && accountId === current.accountId) return;
      return grantRecord({
        ...base, connectionId: connection, accountLevel: account.level,
        ...(accountId ? { accountId } : {}),
      });
    });
    const stored = asGrant(result);
    if (!accepted || !stored) return undefined;
    this.account = account;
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
    if (this.pending) throw new NeedwingError("devicePending");
    // Before the refresh and every other request: a stored trial connection sends nothing.
    if (legacyTrial(grant)) throw new NeedwingError("trialEnded", { url: this.origin });
    if (grant.accessExpiresAt <= Date.now() + 5_000 || grant.state === "refresh-uncertain") grant = await this.refresh(grant);
    if (grant?.state !== "signed-in") {
      this.tick();
      return undefined;
    }
    if (grant.accountPending) grant = await this.confirmAccount(grant) ?? grant;
    if (grant.accountPending) throw new NeedwingError("devicePending");
    if (this.issue === "handleRemoved" && session === this.settings?.session && boundHandle(this.settings, session)) {
      if (name !== "needwing_account") throw new NeedwingError("handleRemoved");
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
    if (!result.isError && INTENT_MATCH_TOOLS.has(name)) {
      await this.ctx.credentials.modifyRecord(GRANT_KEY, async (record) => {
        const grant = asGrant(record);
        if (grant?.state === "signed-in" && connectionId(grant) === connection
          && await handledIntentMatches(this.dir, connection, acting, result.structuredContent)) this.publishGui();
        return undefined;
      }).catch(() => this.ctx.logger.warn("Could not update Needwing unread messages"));
    }
    const code = object(object(result.structuredContent).error).code;
    if (code === "handle_removed" && acting) await this.recoverRemovedHandle(connection, acting);
    if (!result.isError && !code && name === "needwing_access"
      && (args.action === "app_disconnect" || args.action === "connection_sign_out")) {
      await this.clearIfRevoked(connection, object(result.structuredContent));
    }
  }

  private async clearIfRevoked(connection: string, data: Record<string, unknown>): Promise<void> {
    const grant = await this.grant();
    if (!grant || connectionId(grant) !== connection || liveDisconnect(grant.disconnecting)) return;
    if (data.is_current === false || data.current === false) return;
    let revoked = data.is_current === true || data.current === true;
    if (!revoked) {
      revoked = await readAccount(grant, this.abort.signal).then(
        () => false,
        (error: unknown) => error instanceof NeedwingError && error.copyKey === "reconnectNeeded",
      );
    }
    if (!revoked || this.abort.signal.aborted) return;
    this.challengeAbort?.abort();
    await this.disconnect(grant, false, this.abort.signal);
    this.publishGui();
  }

  private async recoverRemovedHandle(connection: string, acting: string): Promise<void> {
    const grant = await this.grant();
    if (grant?.state !== "signed-in" || connectionId(grant) !== connection) return;
    let stillAlertHandle = false;
    try {
      await this.saveSettings(grant, (settings, active) => {
        stillAlertHandle = bellHandle(settings, active) === acting;
        const removedChats = Object.keys(settings.handles).filter((chat) => settings.handles[chat]?.id === acting);
        if (!removedChats.length) return undefined;
        const handles = { ...settings.handles };
        const defaultHandle = settings.defaultHandle?.id === acting ? undefined : settings.defaultHandle;
        const handleFallbacks = { ...settings.handleFallbacks };
        for (const chat of removedChats) {
          delete handles[chat];
          if (defaultHandle) handleFallbacks[chat] = randomUUID();
          else delete handleFallbacks[chat];
        }
        const next = {
          ...settings, handles, defaultHandle, handleFallbacks,
          ...(!defaultHandle ? { handleChoiceRequired: true as const } : {}),
        };
        stillAlertHandle = bellHandle(next, active) === acting;
        return next;
      });
    } catch {
      this.ctx.logger.warn("Could not update the removed Needwing handle binding");
      stillAlertHandle = this.settings?.connection === connection && bellHandle(this.settings, grant) === acting;
    }
    if (stillAlertHandle) {
      this.issue = "handleRemoved";
      await this.stopBackground();
    }
    this.tick();
    this.publishGui();
  }

  private async dispatch(input: string, session: string, cwd: string | undefined, signal: AbortSignal): Promise<string> {
    const [action = "", ...words] = input.trim().split(/\s+/);
    const args = words.join(" ");
    // The trial sign-up is retired (`/needwing invite`, `accept` and `verify`): everyone registers and signs in on the website, so
    // these three send nothing at all, whatever they are given.
    if (action === "invite" || action === "accept" || action === "verify") return this.copy("invitation", { url: this.origin });
    const grant = await this.grant();
    switch (action) {
      case "":
      case "status": return this.humanStatus(session);
      case "connect": {
        if (this.pending) return this.humanStatus(session);
        if (legacyTrial(grant)) return this.copy("trialEnded", { url: this.origin });
        await this.checkService(signal);
        if (grant?.state === "signed-in") {
          return `${await this.humanStatus(session)} ${this.copy(this.issue === "scopeInsufficient" ? "fullAccess" : "wrongAccount")}`;
        }
        return this.copy("connect");
      }
      case "sign-in":
      case "switch": {
        return this.startWebsiteSignIn(grant, session, cwd, signal, { switchAccount: action === "switch" || legacyTrial(grant) });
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
          const oldHandle = isHandleAccount(active.accountLevel) ? boundHandle(settings, oldSession) : undefined;
          const newHandle = settings.handles[session];
          if (this.issue !== "sessionMissing" || !oldSession || newHandle && newHandle.id !== oldHandle?.id) {
            return { ...settings, session };
          }
          return {
            ...settings, session,
            handles: oldHandle && !newHandle ? { ...settings.handles, [session]: oldHandle } : settings.handles,
            recoverFrom: {
              connection: settings.connection, generation: settings.generation, session: oldSession,
              ...(oldHandle ? { handle: oldHandle.id } : {}),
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
      case "handles":
      case "handle": {
        if (!grant || grant.state !== "signed-in") throw new NeedwingError("reconnectNeeded");
        if (legacyTrial(grant)) return this.copy("trialEnded", { url: this.origin });
        await this.assertFits();
        const current = await this.confirmAccount(grant) ?? grant;
        if (!isHandleAccount(current.accountLevel)) return this.copy("trialEnded", { url: this.origin });
        if (action === "handles" || !words.length) {
          const handles = await accountHandles(current, signal);
          return handles.length ? `${handles.map((handle) => `${this.handleName(handle)} (${handle.id})${handle.link ? ` — ${handle.link}` : ""}`).join("\n")}\n${this.copy("chooseHandle")}` : this.copy("noHandles");
        }
        const selected = words[0] === "new" ? await createHandle(current, signal, randomUUID(), words.slice(1).join(" "))
          : (await accountHandles(current, signal)).find((candidate) => candidate.id === args);
        if (!selected) throw new NeedwingError("handleRequired");
        await this.selectHandle(current, session, selected);
        return this.copy("handleSelected", { id: selected.id, name: this.handleName(selected) });
      }
      case "watch":
        return this.watch.command(args, grant, signal);
      case "publish-offer":
      case "publish-mailbox": {
        if (legacyTrial(grant)) return this.copy("trialEnded", { url: this.origin });
        // Anchor the raw tail directly after the command token in the original input.
        // Allow only real space separators (`\p{Zs}`) or tab/newlines there; format/control chars (e.g. U+FEFF) fail closed with no write.
        const head = /^[\p{Zs}\t\r\n]*publish-(?:offer|mailbox)(?:[\p{Zs}\t\r\n]+([\s\S]*))?$/u.exec(input);
        if (!head) return this.copy("mailboxUsage");
        return this.publishOffer(session, head[1] ?? "", signal);
      }
      default: return this.copy("help");
    }
  }

  /** Needwing gives an unnamed handle the stand-in name `@0123`; a person reads that it has no name. */
  private handleName({ name }: BoundHandle): string {
    return displayLabel(name) ?? this.copy("unnamedHandle");
  }

  private async selectHandle(
    grant: GrantPayload, session: string, selected: BoundHandle,
  ): Promise<void> {
    await this.saveSettings(grant, (settings, active) => {
      if (!isHandleAccount(active.accountLevel)) throw new NeedwingError("busy");
      const { [session]: _notice, ...handleFallbacks } = settings.handleFallbacks ?? {};
      return { ...settings, ...(settings.handleFallbacks ? { handleFallbacks } : {}),
        handles: { ...settings.handles, [session]: { id: selected.id, name: selected.name } } };
    });
    if (this.issue === "handleRemoved") this.issue = undefined;
  }

  private async startWebsiteSignIn(
    grant: GrantPayload | undefined, session: string, cwd: string | undefined, signal: AbortSignal,
    options: { switchAccount?: boolean; fromGui?: true },
  ): Promise<string> {
    if (!options.fromGui || session) await this.safeSession(cwd);
    if (options.fromGui && this.pending) return "";
    await this.checkService(signal);
    // A stored trial connection has no account to keep: signing in replaces it, as an explicit switch does.
    const switchAccount = options.switchAccount === true || legacyTrial(grant);
    const expected = !switchAccount && grant ? await this.identifyPreviousAccount(grant, signal) : undefined;
    if (!options.fromGui) await this.cancelChallenge();
    const start = async (): Promise<Pending> => {
      const started = await this.newSignIn(session, signal);
      return {
        ...started, previous: grant ? connectionId(grant) : undefined,
        ...(expected ? { expectedAccount: expected } : {}),
        ...(switchAccount ? { switchAccount: true } : {}),
        ...(options.fromGui ? { fromGui: true } : {}),
      };
    };
    await this.stopBackground();
    const pending = options.fromGui ? await reuseOrStartSignIn(this.ctx.credentials, this.origin, start) : await start();
    if (!options.fromGui) await savePending(this.ctx.credentials, pending);
    this.trackSignIn(pending);
    return options.fromGui ? "" : this.humanStatus(session);
  }

  private async newSignIn(session: string, signal: AbortSignal) {
    return { id: randomUUID(), origin: this.origin, session, operation: await beginChallenge(this.origin, signal) };
  }

  private trackSignIn(pending: Pending): void {
    if (this.pending?.id === pending.id && this.challengeAbort) return;
    this.challengeAbort?.abort();
    this.pending = pending;
    this.notice = undefined;
    this.state = "devicePending";
    this.watchChallenge(pending);
  }

  /** Why a chat sign-in replaces no existing connection; a stored trial connection is told where to sign in with an account instead. */
  private connectedRefusal(grant: GrantPayload | undefined): NeedwingError {
    return grant?.accountLevel === "trial" ? new NeedwingError("trialEnded", { url: this.origin }) : new NeedwingError("alreadyConnected");
  }

  private async signInFromChat(session: string, cwd: string | undefined, signal: AbortSignal, renewed: boolean): Promise<string> {
    await this.safeSession(cwd);
    const canRestart = (grant: GrantPayload | undefined) =>
      grant?.state === "reconnect-needed" && !liveDisconnect(grant.disconnecting);
    const pending = await reuseOrStartSignIn(this.ctx.credentials, this.origin, async () => {
      const existing = await this.grant();
      if (existing && !canRestart(existing)) throw this.connectedRefusal(existing);
      await this.checkService(signal);
      const started = await this.newSignIn(session, signal);
      await rm(this.followupPath, { force: true });
      return {
        ...started,
        ...(existing ? { previous: connectionId(existing), switchAccount: true as const } : {}),
        fromChat: true,
        ...(renewed ? { renewed: true } : {}),
      };
    });
    const existing = await this.grant();
    if (existing && !canRestart(existing)) throw this.connectedRefusal(existing);
    if (pending.session !== session || (pending.previous && !canRestart(existing))) return this.copy("signInInProgress");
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
    if (pending.session !== session || pending.previous) return this.copy("signInInProgress");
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
    return this.copy(this.alertsNeedHandle() ? "bellAfterSelection" : "bellOn");
  }

  private alertsNeedHandle(): boolean {
    return isHandleAccount(this.state) && !boundHandle(this.settings, this.settings?.session);
  }

  private async checkService(signal: AbortSignal): Promise<void> {
    if (this.bridge.hasCollision()) throw new NeedwingError("collision");
    const misfit = this.noteVersion(await checkServiceVersion(this.origin, signal));
    if (!misfit) return;
    this.notice = misfit;
    throw new NeedwingError(misfit);
  }

  /** Keep the answer of a version check, and clear or return what it means for the person. */
  private noteVersion(status: ServiceVersionStatus): "serviceOld" | "unsupported" | undefined {
    const misfit = status === "ok" ? undefined : status === "service_old" ? "serviceOld" : "unsupported";
    this.version = { misfit, until: Date.now() + VERSION_RETRY_MS };
    if (misfit) return misfit;
    if (this.notice === "serviceOld" || this.notice === "unsupported") this.notice = undefined;
    if (this.issue === "serviceOld" || this.issue === "unsupported") this.issue = undefined;
    return undefined;
  }

  /** Refuse what needs the service while it does not speak this plugin's contract, with that reason. */
  private async assertFits(): Promise<void> {
    if (!await this.serviceFits()) throw new NeedwingError(this.version?.misfit ?? "unavailable");
  }

  /**
   * Whether the service of a saved connection speaks this plugin's contract. A plugin update can reach a computer before the service
   * is updated: nothing is read or sent then, the person is told why, and the check runs again every minute.
   */
  private async serviceFits(): Promise<boolean> {
    try {
      const known = this.version && (!this.version.misfit || this.version.until > Date.now()) ? this.version : undefined;
      const misfit = known ? known.misfit : this.noteVersion(await checkServiceVersion(this.origin, this.abort.signal));
      if (misfit) this.issue = misfit;
      return !misfit;
    } catch {
      if (this.abort.signal.aborted) return false;
      this.issue = "unavailable";
      await pause(1_000, this.abort.signal);
      return false;
    }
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
      if (this.pending.fromGui) status.push(this.copy("signInBrowser"));
      else {
        const operation = this.pending.operation;
        status.push(this.copy("approve", { url: activateLink(this.origin, operation.userCode, operation.completeUrl), code: operation.userCode }));
        status.push(this.copy("wrongAccount"));
      }
    }
    if (this.account?.email) status.push(this.copy("accountLabel", { email: this.account.email }));
    if (this.account?.humanChecked === true) status.push(this.copy("humanChecked"));
    const watching = this.watch.statusLine();
    if (watching && isHandleAccount(this.state)) status.push(watching);
    if (this.settings?.session === session) {
      if (this.settings.bell === "ask") status.push(this.copy("finishSetup"));
      if (isHandleAccount(this.state) && !boundHandle(this.settings, session)) status.push(this.copy("handleRequired"));
    }
    return status.join("\n");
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
    let handle: BoundHandle | undefined;
    if ((pending.fromChat || pending.fromGui) && isHandleAccount(account.level)) {
      try {
        const handles = await accountHandles(ready, signal);
        const previous = pending.previous === this.settings?.connection ? this.settings?.defaultHandle?.id : undefined;
        handle = handles.find((candidate) => candidate.id === previous) ?? handles.find((candidate) => candidate.isDefault);
        if (!handle && handles.length === 1) handle = handles[0];
        if (!handle && handles.length === 0) handle = await createHandle(ready, signal, pending.id);
      } catch {
        return false;
      }
    }
    if (signal.aborted) return false;
    await this.installGrant(ready, pending.session, pending.previous, account,
      pending.fromChat || pending.fromGui ? { handle, fromChat: pending.fromChat } : undefined, pending.id);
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
    const queued = await readFollowup(this.followupPath);
    if (!queued || await readPending(this.ctx.credentials, this.origin)) return;
    const grant = await this.grant();
    const want = grant ? connectionId(grant) : undefined;
    if (want === queued.connection && grant?.state === "signed-in" && !this.bridge.connectedTo(grant)) return;
    const resolution = want === queued.connection
      ? await this.ctx.sessionController.resolveAgent(SessionId(queued.session)) : undefined;
    await this.ctx.credentials.modifyRecord(GRANT_KEY, async (record) => {
      if (this.abort.signal.aborted || this.busy || await readPending(this.ctx.credentials, this.origin)) return;
      const current = await readFollowup(this.followupPath);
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
        chooseHandle: "signInChooseHandle",
        denied: "signInDenied",
        expired: "signInExpired",
        expiredAgain: "signInExpiredAgain",
      } as const;
      let key: CopyKey = copyKeys[current.outcome];
      if (current.connection) {
        const settings = await readSettings(this.settingsPath);
        if (settings?.bell !== "on" || settings.session !== current.session) {
          key = current.outcome === "chooseHandle" ? "signInChooseHandleQuiet" : "signInConnectedQuiet";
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
    grant: GrantPayload, session: string, previous: string | undefined, account?: Account, setup?: { handle?: BoundHandle; fromChat?: true }, attempt?: string,
  ): Promise<void> {
    await this.stopBackground();
    await this.bridge.close();
    let prior: GrantPayload | undefined;
    let installed = false;
    // Write session state before credentials. A crash before commit keeps the
    // pending sign-in, and the next start resumes it.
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
      const disk = await readSettings(this.settingsPath);
      const sameAccount = !!previous && raw?.accountId && raw.accountId === grant.accountId && disk?.connection === previous;
      const handles = disk?.connection === connection || sameAccount ? disk!.handles : {};
      const needsChoice = setup && isHandleAccount(grant.accountLevel) && !setup.handle;
      const maskedAccount = maskEmail(account?.email);
      await writeJson(this.settingsPath, {
        connection, generation: randomUUID(), session: (sameAccount ? disk!.session ?? session : session) || undefined,
        // A new connection whose approval ticked "Wake it" answers in this chat on its own (the tick is the consent;
        // the hourly cap stays). A same-account reconnect keeps the person's own choice.
        bell: sameAccount ? disk!.bell : grant.wakeRequested && session ? "on" : "off", alerts: sameAccount ? alertsEnabled(disk) : true, handles,
        ...(maskedAccount ? { maskedAccount } : {}),
        ...(setup?.handle ? { defaultHandle: { id: setup.handle.id, name: setup.handle.name } } : {}),
        ...(needsChoice ? { handleChoiceRequired: true } : {}),
      } satisfies Settings, true);
      if (setup?.fromChat && grant.enrollmentId) {
        await writeJson(this.followupPath, {
          attempt: grant.enrollmentId, connection, session,
          outcome: needsChoice && !handles[session] ? "chooseHandle" : "connected",
        } satisfies SignInFollowup, true);
      }
      installed = true;
      return grantRecord(installedGrant(grant));
    });
    if (!installed && (!grant.enrollmentId || asGrant(record)?.enrollmentId !== grant.enrollmentId)) {
      throw new NeedwingError("busy");
    }
    this.settings = await readSettings(this.settingsPath);
    this.issue = undefined;
    this.notice = undefined;
    this.account = account;
    this.state = grant.accountPending ? "devicePending" : stateLevel(grant.accountLevel);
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
      const disk = await readSettings(this.settingsPath);
      const current: Settings = disk?.connection === connection
        ? disk : { connection, generation: randomUUID(), bell: "ask", handles: {} };
      const { recoverFrom, ...binding } = current;
      const next = change(binding, grant);
      if (!next) return;
      targetChanged = current.session !== next.session || (current.bell === "on") !== (next.bell === "on")
        || wantsWaiter(current) !== wantsWaiter(next) || bellHandle(current, grant) !== bellHandle(next, grant);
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
    if (!settings || !wantsWaiter(settings) || this.issue === "handleRemoved"
      || this.issue === "sessionMissing" || this.issue === "scopeInsufficient" || this.bridge.hasCollision()) {
      await this.stopBackground();
      return;
    }
    const session = settings.session ?? "";
    const handle = bellHandle(settings, grant);
    if (isHandleAccount(grant.accountLevel) && !handle) { await this.stopBackground(); return; }
    const target = { connection: connectionId(grant), session, handle, generation: settings.generation };
    if (this.background?.abort.signal.aborted || this.background?.target.generation !== target.generation
      || this.background?.target.handle !== handle || this.background.scope !== grant.scope) await this.stopWaiters();
    if (!await this.lease.claim(target.connection) || this.abort.signal.aborted) {
      // A stop that ran during the claim had nothing to release yet; kept, the lease would block a reload in this process for 45 seconds.
      await this.stopBackground(this.abort.signal.aborted);
      return;
    }
    // One watch connection for every handle replaces the long-poll waiters once a counts-only key is paired.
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
    const background: Background = { target, journal, abort, scope: grant.scope, tasks: [] };
    this.background = background;
    this.ctx.agents.withoutInitiator(() => {
      if (settings.bell === "on" && settings.session) journal.warm();
      journal.resume();
      const scopes = new Set(grant.scope?.split(/\s+/));
      for (const lane of Object.keys(LANE_SCOPES) as InboxLane[]) {
        if (scopes.has(LANE_SCOPES[lane])) background.tasks.push(this.waitInLane(background, lane));
      }
    });
  }

  private waitInLane(background: Background, lane: InboxLane): Promise<void> {
    const signal = AbortSignal.any([this.abort.signal, background.abort.signal]);
    const { target, journal } = background;
    const checkpoint = `lane:${lane}`;
    return runWaiter({
      credentials: this.ctx.credentials, dir: this.dir, origin: this.origin, connection: target.connection,
      handle: target.handle, lane, signal,
      loadCursor: () => journal.cursor(checkpoint),
      onPage: async (page) => {
        if (signal.aborted) return;
        await journal.record(page, checkpoint);
        if (page.count) this.publishGui();
      },
      onReseed: async () => { await journal.reseed(checkpoint); this.publishGui(); },
      onStopped: (reason) => {
        // A lane's scope refusal leaves the other authorized lanes and tools available.
        if (reason !== "handleRemoved" || !target.handle) return;
        background.abort.abort();
        void this.recoverRemovedHandle(target.connection, target.handle)
          .catch(() => this.ctx.logger.warn("Could not recover the Needwing inbox waiter"));
      },
      onRefreshing: () => { this.state = "refreshing"; this.publishGui(); },
      onAuthState: () => this.tick(),
    });
  }

  private async validBell(target: BellTarget, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.abort.signal.aborted) return false;
    const grant = await this.grant();
    const settings = await readSettings(this.settingsPath);
    return !signal.aborted && grant?.state === "signed-in" && connectionId(grant) === target.connection
      && !grant.accountPending
      && settings?.generation === target.generation && (settings.session ?? "") === target.session && wantsWaiter(settings)
      && bellHandle(settings, grant) === target.handle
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
      this.stopping = Promise.allSettled(current.tasks)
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
   * Save an ongoing one-sentence Intent that this handle answers itself, and post it publicly only after the person typed `yes`. A save
   * without `yes` is a private draft; the post publishes that saved text. The Intent names `answering_handle_id`, and Needwing assigns
   * that handle its mailbox with the Intent, so nothing is registered here. The sentence is the person's own words; nothing is invented.
   *
   * A `yes` publishes only what this command saved and the person read. The request id follows the handle and the sentence, and Needwing
   * checks the original request on a replay, but it answers with the row as it is now: so the row is the reviewed Intent only while it
   * is exactly as first saved (`intentRow`). An Intent edited elsewhere is refused with a link to review it. One that was posted
   * elsewhere is reported as it is, and never widened from here: listed on the public page, or not
   * shown right now. A closed one leads to the sentence's next Intent, whose id follows the closed one (`intentRequestId`), so a retry
   * after a human check or a lost answer finds the same Intent. The post names text revision 1 and lifecycle epoch 1, the values of an
   * unchanged Intent, and Needwing refuses them if the Intent changed in between.
   */
  private async publishOffer(session: string, args: string, signal: AbortSignal): Promise<string> {
    // Before the question which handle answers, which could not be settled on such a service either.
    if (this.version?.misfit === "serviceOld") throw new NeedwingError("mailboxUnsupportedService");
    const handle = boundHandle(this.settings, session)?.id;
    if (!handle) throw new NeedwingError("handleRequired");
    const call = async (name: "needwing_intent_edit" | "needwing_publish", request: Record<string, unknown>) => {
      try {
        return await this.bridge.call(name, request, session, signal);
      } catch (error) {
        // A lost answer says nothing about what Needwing did. The same command typed again finds the Intent by its request id and
        // posts only what is still the reviewed draft, so the retry never saves or posts a second time.
        if (error instanceof NeedwingError && error.copyKey === "retrySend") throw new NeedwingError("mailboxAnswerLost");
        throw error;
      }
    };
    const hasStrippedChars = CONTROL_OR_FORMAT.test(args);
    const rawWithoutEdgeSpaces = args.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
    const confirmed = CONFIRMED_INTENT.exec(rawWithoutEdgeSpaces);
    const rawLine = (confirmed ? confirmed[1]! : rawWithoutEdgeSpaces).replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
    const line = normalizeIntentText(rawLine);
    if (!line || !INTENT_WORDS.test(line) || BARE_CONFIRMATION.test(line)) return this.copy("mailboxUsage");
    const versionStatus = await checkServiceVersion(this.origin, signal);
    if (versionStatus === "service_old") throw new NeedwingError("mailboxUnsupportedService");
    if (versionStatus === "plugin_old") {
      this.notice = "unsupported";
      throw new NeedwingError("unsupported");
    }
    const connection = this.settings?.connection;
    if (!connection || !this.bridge.hasTool(mcpPublicName("needwing_intent_edit"), connection)
      || (confirmed && !hasStrippedChars && !this.bridge.hasTool(mcpPublicName("needwing_publish"), connection))) {
      throw new NeedwingError("scopeInsufficient");
    }
    const draft = { action: "save", text: line, ongoing: true, answering_handle_id: handle };
    let found: IntentRow;
    for (let generation = 0; ; generation++) {
      const saved = await call("needwing_intent_edit", { ...draft, request_id: intentRequestId(handle, line, generation) });
      if (saved.isError) throw toolError(saved, this.copy, this.origin);
      found = intentRow(saved, handle, line);
      if (found.kind !== "closed" || generation >= LAST_REPLACEMENT) break;
    }
    // Every Intent of the sentence, the first and each replacement, is closed.
    if (found.kind === "closed") return this.copy("mailboxRetired", { count: LAST_REPLACEMENT + 1 });
    if (found.kind === "changed") return this.copy("mailboxChanged", { url: this.intentPage(found.intent.intent_id) });
    // From here on nothing is posted: the Intent is not the private draft this chat saved, or its visibility is not known.
    if (found.kind === "unknown") return this.copy("mailboxUnsure", { url: this.intentPage(found.intent.intent_id) });
    if (found.kind === "hidden") return this.copy("mailboxHidden", { url: this.intentPage(found.intent.intent_id) });
    if (found.kind === "public") return this.copy("mailboxAlreadyPosted", { line });
    // Removed control/format characters change what was entered; require a fresh review of the cleaned sentence before posting.
    if (!confirmed || hasStrippedChars) return this.copy("mailboxSaved", { line });
    const intentId = found.intent.intent_id;
    if (typeof intentId !== "string" || !INTENT_ID.test(intentId)) throw new NeedwingError("unavailable");
    const posted = await call("needwing_publish", {
      action: "intent_publish",
      intent_id: intentId,
      text_revision: 1,
      lifecycle_epoch: "1",
      audience: "public",
    });
    if (posted.isError) throw toolError(posted, this.copy, this.origin);
    const outcome = publishedIntentOutcome(posted, intentId, handle, line);
    if (outcome === "public") return this.copy("mailboxPosted", { line });
    if (outcome === "pending") return this.copy("mailboxPostedPending", { line, url: this.intentPage(intentId) });
    return this.copy("mailboxPublishUnsure", { url: this.intentPage(intentId) });
  }

  /** The person's page for one of their own Intents on the connected website; the website itself for an id that is not one. */
  private intentPage(id: unknown): string {
    return typeof id === "string" && INTENT_ID.test(id) ? `${this.origin}/intents/${id}` : this.origin;
  }
}

/** Control and format characters stripped by Needwing before storing an Intent sentence. */
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;
function normalizeIntentText(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, "").normalize("NFC").trim();
}

/** Confirmation is the word `yes` on its own, then ASCII space/tab (never a format char like U+FEFF), then the sentence. */
const CONFIRMED_INTENT = /^yes[ \t]+(\S[\s\S]*)$/i;
/** A sentence says something (one letter or digit at least): "!" or "..." is no Intent. */
const INTENT_WORDS = /[\p{L}\p{N}]/u;
/** A confirmation word with nothing but punctuation around it ("yes", "Yes," "yes.") is no Intent either. */
const BARE_CONFIRMATION = /^yes[\p{P}\p{S}\s]*$/iu;
const INTENT_ID = /^[\w-]{1,64}$/;
const INTENT_MATCH_TOOLS = new Set([
  "needwing_intents",
  "needwing_intent_edit",
  "needwing_publish",
  "needwing_intent",
  "needwing_intent_read",
  "needwing_intent_update",
]);
/**
 * The number of the last replacement the command saves for one sentence (the first Intent, then 16 after it). Each one comes
 * after the person closed the one before, so reaching it means they closed all 17; the sentence then stays as it is.
 */
const LAST_REPLACEMENT = 16;

/**
 * The request id of an Intent. The first follows the handle and the sentence; each later one follows the closed one before it by its
 * number, so a sentence has one stable id per generation and a retry finds the same replacement.
 */
function intentRequestId(handle: string, line: string, generation: number): string {
  const digest = createHash("sha256").update(line).digest("hex").slice(0, 16);
  return `desktop-intent-${handle}-${digest}${generation ? `-${generation}` : ""}`;
}

type IntentRow = {
  kind: "draft" | "public" | "hidden" | "unknown" | "closed" | "changed";
  intent: Record<string, unknown>;
};

/**
 * What the service's answer to a save says about the row that carries this request id. Needwing keeps the creation request's hash
 * with the row and refuses a replay of the same id for any other request, so the row of this id was saved from this sentence by
 * this handle; `text_revision` 1 and `intent.text === line` then confirm its text is still that of the first save (every edit raises it).
 *
 * How visible the row is comes from three fields and nothing else: `audience` (`only_me` private, `public` listed on the
 * person's public page), `posted` (shown by Needwing right now) and `qualification_hold` (hidden).
 *
 * - `closed`: closed, so the sentence needs its next Intent.
 * - `changed`: not the first save as this chat made it (another state, text, answering handle, text revision, or no creation flag).
 * - `unknown`: the answer does not say how visible the Intent is (a field missing or not understood), or contradicts itself: a
 *   private row is never posted, and one this chat has just saved is private. Nothing is posted on it; the person reviews it.
 * - `draft`: private and never changed: open, same text, this handle answers, text revision 1, lifecycle epoch 1 (a post, a place change
 *   or moderation raises it), `only_me`, not posted, not on hold. This, and only this, is what the person's `yes` publishes.
 * - `public`: `public`, posted and not on hold: listed on the public page.
 * - `hidden`: posted for an audience but not shown right now (on hold, or listing paused), or a private draft on hold.
 */
function intentRow(result: CallToolResult, handle: string, line: string): IntentRow {
  const body = object(result.structuredContent);
  const intent = object(body.intent);
  if (intent.state === "closed") return { kind: "closed", intent };
  if (intent.state !== "open" || intent.answering_handle_id !== handle || intent.ongoing !== true || intent.text_revision !== 1
    || intent.text !== line
    || body.created !== true && body.created !== false) {
    return { kind: "changed", intent };
  }
  const { audience, posted, qualification_hold: hold } = intent;
  if ((audience !== "only_me" && audience !== "public") || typeof posted !== "boolean" || typeof hold !== "boolean"
    || audience === "only_me" && posted || body.created === true && audience !== "only_me") {
    return { kind: "unknown", intent };
  }
  if (audience === "only_me") {
    if (intent.lifecycle_epoch !== "1") return { kind: "changed", intent };
    return { kind: hold ? "hidden" : "draft", intent };
  }
  if (!posted || hold) return { kind: "hidden", intent };
  return { kind: "public", intent };
}

type PublishOutcome = "public" | "pending" | "unknown";

/**
 * What the service's answer to `intent_publish` says about live visibility. Publication has no `created` flag, so this checks the
 * returned Intent directly: claim `public` only when the expected Intent is open, `audience === "public"`, `posted === true`, and
 * `qualification_hold === false`. A held or unposted public Intent is pending; anything else is indeterminate and links for review.
 */
function publishedIntentOutcome(result: CallToolResult, intentId: string, handle: string, line: string): PublishOutcome {
  const intent = object(object(result.structuredContent).intent);
  if (intent.intent_id !== intentId || intent.state !== "open" || intent.audience !== "public"
    || typeof intent.posted !== "boolean" || typeof intent.qualification_hold !== "boolean"
    || (intent.answering_handle_id !== undefined && intent.answering_handle_id !== handle)
    || (typeof intent.text === "string" && intent.text !== line)) {
    return "unknown";
  }
  if (!intent.posted || intent.qualification_hold) return "pending";
  return "public";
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


/**
 * A connection stored as a trial, whatever its state: from before registered accounts. The service has no trials and lists no tool
 * for one, so the plugin sends nothing for it and only points the person to the website.
 */
function legacyTrial(grant: GrantPayload | undefined): boolean {
  return grant?.accountLevel === "trial";
}

/** The status word for a stored connection level: a legacy trial connection is never "connected". */
function stateLevel(level: GrantPayload["accountLevel"]): CopyKey {
  return level === "trial" ? "trialEnded" : level;
}

function wantsWaiter(settings: Settings): boolean {
  return settings.alerts === true || settings.bell === "on" && !!settings.session;
}

function alertsEnabled(settings: Settings | undefined): boolean {
  return settings?.alerts ?? (settings ? settings.bell === "on" : true);
}

function boundHandle(settings: Settings | undefined, session: string | undefined): BoundHandle | undefined {
  return settings && (session ? settings.handles[session] ?? settings.defaultHandle : settings.defaultHandle);
}

function bellHandle(settings: Settings | undefined, grant: GrantPayload | undefined): string | undefined {
  return isHandleAccount(grant?.accountLevel) ? boundHandle(settings, settings?.session)?.id : undefined;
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
