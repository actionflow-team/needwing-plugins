;(() => {
  let warned = false;
  const warn = () => {
    if (warned) return;
    warned = true;
    console.warn('Some Needwing browser features are unavailable on this DSH client. Chat commands and tools are available.');
  };
  const guarded = (run) => {
    try { return run(); } catch { warn(); }
  };
  function factory(require) {
    const React = require('react');
    const { createElement: h, useState, useEffect, useRef, useSyncExternalStore, Fragment } = React;
    const CSS = __CSS__;
    const endpoint = '/api/needwing/gui';
    const dismissalKey = 'needwing.connect-dismissed';
    const smallScreen = window.matchMedia('(max-width: 600px)');
    const useSmallScreen = () => useSyncExternalStore(
      callback => { smallScreen.addEventListener('change', callback); return () => smallScreen.removeEventListener('change', callback); },
      () => smallScreen.matches,
    );

    const COPY = {
      en: {
        connect: 'Connect Needwing', notNow: 'Not now',
        entryLine: 'Find people and services, get told when they reply',
        dialogLead: 'Sign in on the Needwing website, then come back to this chat.',
        step1: 'Sign in on the website', open: 'Open Needwing to sign in',
        step2: 'Check the code', approveOnly: 'Approve only if the website shows {code}.',
        phoneHelp: 'Scan to sign in on your phone',
        waiting: 'Waiting for approval…',
        invite: 'New to Needwing?', inviteBody: 'Create an account on the website. If it asks for an invitation, enter it there, never in the chat.', inviteLink: 'Create an account',
        connected: 'Connected', connectedBody: 'Signed in as {email}. New messages will show up here.', connectedAuto: '“Summarize new messages automatically” is on (up to 6 an hour). Turn it off in the Needwing panel.', done: 'Done', close: 'Close',
        chip: 'Needwing', chipNew: '{n} new', chipReconnect: 'Reconnect', chipOff: 'Not connected',
        chipLabelNew: 'Needwing: {n} new messages', chipLabelOk: 'Needwing: connected', chipLabelProblem: 'Needwing: connection lost, reconnect', chipLabelOff: 'Needwing: not connected',
        newMessages: 'New messages', readThem: 'Have the assistant read them', readHelp: 'Starts one chat turn in this session.',
        chooseHandleForMessages: 'Choose a handle under More settings to receive messages',
        emptyTitle: 'No new messages', emptyBody: 'When someone replies to you, it shows up here.',
        settings: 'Settings', alerts: 'New-message alerts', alertsHelp: 'A notice and the chip in any open chat. Uses no model turns.',
        auto: 'Summarize new messages automatically', autoHelp: 'Uses model turns, up to 6 per hour.',
        unnamedHandle: 'Unnamed handle ({tag})', defaultHandleLabel: 'Default handle for your chats', handleHelp: 'Chats use this handle unless you choose another for that chat.', handleDefault: '{name} (default)',
        lost: 'Connection lost', signOut: 'Sign out', website: 'Open Needwing website', problem: 'Sign in again to keep getting new messages.',
        so1: 'Find people and services for what you need', so2: 'Get told here when someone replies', so3: 'Approve sign-in on the website; no password in chat',
        toastTitle: '{n} new messages on Needwing', toastTitleOne: '1 new message on Needwing', toastFrom: 'From {names}', and: ' and ', openPanel: 'Open', dismiss: 'Dismiss',
        cardPreparing: 'Preparing sign-in…', cardExpired: 'This code expired. Ask the assistant for a new one.', newCode: 'Get a new code',
        notifications: 'Notifications', saved: 'Saved', account: 'Account', signedInAs: 'Signed in as {email}',
        summary: 'Alerts {a} · Auto-summary {b}', on: 'on', off: 'off', tab: 'Needwing',
        more: 'More settings', cancel: 'Cancel', signOutConfirm: 'Sign out of Needwing on this device?',
        signedIn: 'Signed in to Needwing.',
        from_needwing: 'Needwing', from_person: 'The other person', from_asking_agent: 'Their assistant', from_answering_agent: 'Their assistant',
        from_intent_news: 'Your posts', from_sender: 'Someone',
        about_message: 'Message', about_plan: 'Suggested a plan', about_plan_yes: 'Said yes to the plan', about_plan_no: 'Said no to the plan',
        about_plan_answer: 'Answered the plan', about_awaiting_reply: 'Contact started', about_first_message_received: 'First reply',
        about_replied: 'Replied', about_handover_required: 'A plan is waiting for your yes', about_plan_confirmed: 'Plan confirmed',
        about_plan_expired: 'The plan expired', about_waiting: 'Conversation paused', about_continued: 'Conversation resumed',
        about_ended: 'Conversation ended', about_ask_context: 'Question from your Needwing page', about_ask_safety_notice: 'Notice: an assistant is answering',
        about_entry_unknown: 'Delivery not confirmed', about_entry_skipped: 'A pending message was skipped',
        about_peer_match: 'Someone is looking for something like your post.', about_response: 'Someone answered your post', about_closed: 'Post closed', about_owner_notice: 'Your assistant posted something',
        about_news: 'News', about_update: 'Update',
        select: 'Choose a handle',
        unavailable: 'Can’t reach Needwing right now. Try again in a moment.', busy: 'Wait for the current action to finish and try again.',
        sessionMissing: 'Open a chat first, then try again.', handleRequired: 'Choose the handle for this chat under More settings, then try again.',
        reconnectNeeded: 'Reconnect Needwing, then try again.', unsupported: "Needwing needs an update first. Open Plugins → Needwing → Update, then say 'Connect Needwing' again.",
        serviceOld: 'This plugin needs Needwing 7, and the Needwing service still runs an older version. Your account and settings are kept, and it connects by itself once the service is updated.',
        expired: 'This sign-in code expired.', denied: 'Sign-in was declined.', accountMismatch: 'Sign in with the same account you connected before.',
        cancelled: 'Sign-in was cancelled.', revokeFailed: 'Signed out here. To revoke this connection, open Needwing on the website.',
        trialEnded: 'This is an old trial connection. Reconnect Needwing, then sign in or register an account on the website.',
        expiresIn: 'The code expires in {n} minutes',
        connectionIssue: 'Needwing is temporarily unavailable.', handleFallback: 'The handle this chat used was removed, so it now uses your default handle.',
        removed: 'This handle was removed. Choose another under More settings.',
        readQueued: 'The assistant is reading your messages.',
        readSaving: 'The assistant started reading. Retry to save the chat.', retrySave: 'Retry saving',
        readBusy: "The assistant is busy in this chat. Try again when it's done.",
        readUncertain: 'Not sure the request went through. Check the chat before trying again.',

      },
      zh: {
        connect: '连接 Needwing', notNow: '暂不连接',
        entryLine: '帮你找人找服务，有人回复时提醒你',
        dialogLead: '在 Needwing 网站登录，然后回到这个对话。',
        step1: '在网站登录', open: '打开 Needwing 登录',
        step2: '核对代码', approveOnly: '只有网站显示 {code} 时才批准。',
        phoneHelp: '用手机扫码登录',
        waiting: '等待批准…',
        invite: '第一次用 Needwing？', inviteBody: '请在网站上注册账号。如果网站要求邀请码，请在那里填写，不要发到对话里。', inviteLink: '注册账号',
        connected: '已连接', connectedBody: '已登录 {email}。有新消息会在这里提醒你。', connectedAuto: '「自动总结新消息」已开启（每小时最多 6 次）。可在 Needwing 面板里关闭。', done: '完成', close: '关闭',
        chip: 'Needwing', chipNew: '{n} 条新消息', chipReconnect: '重新连接', chipOff: '未连接',
        chipLabelNew: 'Needwing：{n} 条新消息', chipLabelOk: 'Needwing：已连接', chipLabelProblem: 'Needwing：连接已断开，请重新连接', chipLabelOff: 'Needwing：未连接',
        newMessages: '新消息', readThem: '让助手读给我听', readHelp: '会在当前会话里发起一轮对话。',
        chooseHandleForMessages: '请在「更多设置」中选择一个 Handle，才能接收消息。',
        emptyTitle: '没有新消息', emptyBody: '有人回复你时，会显示在这里。',
        settings: '设置', alerts: '新消息提醒', alertsHelp: '在任何打开的对话里显示提醒和状态，不占用模型轮次。',
        auto: '自动总结新消息', autoHelp: '会占用模型轮次，每小时最多 6 次。',
        unnamedHandle: '未命名的 Handle（{tag}）', defaultHandleLabel: '对话默认使用的 Handle', handleHelp: '未单独选择 Handle 的对话会使用这个 Handle。', handleDefault: '{name}（默认）',
        lost: '连接已断开', signOut: '退出登录', website: '打开 Needwing 网站', problem: '重新登录后才能继续收到新消息。',
        so1: '帮你找到合适的人和服务', so2: '有人回复时在这里提醒你', so3: '在网站上批准登录，不在对话里输入密码',
        toastTitle: 'Needwing 有 {n} 条新消息', toastTitleOne: 'Needwing 有 1 条新消息', toastFrom: '来自 {names}', and: '和', openPanel: '打开', dismiss: '忽略',
        cardPreparing: '正在准备登录…', cardExpired: '这个代码已过期。请让助手重新生成。', newCode: '重新生成代码',
        notifications: '通知', saved: '已保存', account: '账号', signedInAs: '已登录 {email}',
        summary: '提醒{a} · 自动总结{b}', on: '开', off: '关', tab: 'Needwing',
        more: '更多设置', cancel: '取消', signOutConfirm: '要在此设备上退出 Needwing 吗？',
        signedIn: '已登录 Needwing。',
        from_needwing: 'Needwing', from_person: '对方本人', from_asking_agent: '对方助手', from_answering_agent: '对方助手',
        from_intent_news: '你的帖子', from_sender: '对方',
        about_message: '消息', about_plan: '提出了约定', about_plan_yes: '同意了约定', about_plan_no: '不同意约定',
        about_plan_answer: '约定答复', about_awaiting_reply: '已发起联系', about_first_message_received: '首条回复',
        about_replied: '已回复', about_handover_required: '有一个约定等待确认', about_plan_confirmed: '约好了',
        about_plan_expired: '约定已过期', about_waiting: '会话已暂停', about_continued: '会话已恢复',
        about_ended: '会话已结束', about_ask_context: 'Needwing 主页提问', about_ask_safety_notice: '提示：由助手回答',
        about_entry_unknown: '送达结果未确认', about_entry_skipped: '已跳过一条待确认消息',
        about_peer_match: '有人在找和你的帖子类似的内容。', about_response: '有人回应了你的帖子', about_closed: '帖子已关闭', about_owner_notice: '你的助手发了一条帖子',
        about_news: '有新动态', about_update: '会话更新',
        select: '选择 Handle',
        unavailable: '暂时无法连接 Needwing，请稍后重试。', busy: '请等待当前操作完成后重试。',
        sessionMissing: '请先打开一个对话，再重试。', handleRequired: '请在「更多设置」中选择此对话使用的 Handle 后重试。',
        reconnectNeeded: '请重新连接 Needwing 后重试。', unsupported: 'Needwing 需要先更新。打开「插件」→ Needwing → 更新，然后再说「连接 Needwing」。',
        serviceOld: '此插件需要 Needwing 7，而 Needwing 服务仍是较早的版本。你的账号和设置都会保留，服务更新后会自动连接。',
        expired: '登录代码已过期。', denied: '登录请求已被拒绝。', accountMismatch: '请登录之前连接的同一个账号。',
        cancelled: '登录已取消。', revokeFailed: '此设备已退出。如需撤销该连接，请访问 Needwing 网站。',
        trialEnded: '这是旧版的试用连接。请重新连接 Needwing，然后在网站上登录或注册账号。',
        expiresIn: '代码 {n} 分钟内有效',
        connectionIssue: 'Needwing 暂时不可用。', handleFallback: '这个对话之前使用的 Handle 已被移除，现在使用你的默认 Handle。',
        removed: '此 Handle 已移除。请在「更多设置」中选择其他 Handle。',
        readQueued: '助手正在读取你的消息。',
        readSaving: '助手已开始读取。请重试保存对话。', retrySave: '重试保存',
        readBusy: '助手正在这个对话里忙，稍后再试。',
        readUncertain: '不确定请求是否已发出，请先看看对话再重试。',

      },
    };
    function browserDismissed() {
      try { return localStorage.getItem(dismissalKey) === '1'; } catch { return false; }
    }

    function apply(ctx) {
      const subs = new Set();
      const shownFallbacks = new Set();
      let state = { auth: 'loading', rows: [], unread: 0, inboxRevision: 0, reads: new Map(), entryDismissed: browserDismissed(), online: false };
      const store = {
        get: () => state,
        set(patch) { state = { ...state, ...patch }; subs.forEach(fn => fn()); },
        subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
      };
      const setRead = (chat, read) => {
        const reads = new Map(store.get().reads);
        if (read) reads.set(chat, read);
        else reads.delete(chat);
        store.set({ reads });
      };
      const readMessages = async (chat) => {
        const { reads, inboxRevision } = store.get();
        const prior = reads.get(chat);
        if (prior?.inFlight || prior?.status === 'readQueued') return;
        const superseded = prior?.revision !== inboxRevision
          && (prior?.status === 'readBusy' || prior?.status === 'readUncertain');
        const retry = superseded ? undefined : prior;
        const id = retry?.id ?? [...crypto.getRandomValues(new Uint8Array(16))]
          .map(byte => byte.toString(16).padStart(2, '0')).join('');
        // A retry can recover an earlier acceptance of the same request.
        const revision = retry?.revision ?? inboxRevision;
        const pending = { id, revision, inFlight: true };
        setRead(chat, pending);
        let status;
        try {
          status = await request('read', { session: chat, requestId: id });
        } catch (error) {
          status = error.message === 'busy' ? 'readBusy' : error.message;
        }
        const current = store.get();
        if (current.reads.get(chat) !== pending) return;
        const staleSuccess = status === 'readQueued' && revision !== current.inboxRevision;
        setRead(chat, staleSuccess ? undefined : { id, revision, status });
      };
      const useStore = () => useSyncExternalStore(store.subscribe, store.get);
      const style = document.createElement('style');
      const stop = new AbortController();
      const events = new EventSource(endpoint + '/events');
      ctx.effect(() => () => {
        style.remove();
        events.close();
        stop.abort();
      });
      let mounted = false;
      events.onmessage = ({ data }) => guarded(() => {
        const next = JSON.parse(data);
        if (!Array.isArray(next?.rows)) { warn(); return; }
        const before = store.get();
        const priorKeys = new Set(before.rows.map(row => row.key));
        const added = next.rows.filter(row => !priorKeys.has(row.key));
        const newRows = next.unread > before.unread || (added.length && next.unread === before.unread);
        const toast = !next.alerts || next.auth === 'signed_out' ? null
          : newRows
            ? { count: next.unread, names: [...new Set(next.rows.map(row => row.who).filter(Boolean))].slice(0, 3) }
            : before.toast;
        const inboxChanged = next.unread !== before.unread || next.rows.length !== before.rows.length || added.length > 0;
        const inboxRevision = before.inboxRevision + (inboxChanged ? 1 : 0);
        let reads = before.reads;
        if (next.auth === 'signed_out') reads = new Map();
        else if (inboxChanged) {
          reads = new Map([...reads].filter(([, read]) => read.status !== 'readQueued'));
        }
        store.set({ ...next, reads, inboxRevision, online: true, toast, signIn: next.signIn, terminal: next.terminal,
          issue: next.issue, account: next.account, handle: next.handle,
          attemptDeadline: next.signIn?.expiresAt ?? before.attemptDeadline });
        if (!mounted) {
          mounted = true;
          style.dataset.needwing = 'gui';
          style.textContent = CSS;
          document.head.appendChild(style);
          mountSlots();
        }
      });
      events.onerror = () => {
        store.set({ online: false, signIn: undefined });
        if (events.readyState === EventSource.CLOSED) warn();
      };

      async function request(action, options = {}) {
        const response = await fetch(endpoint, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action, ...options }), signal: stop.signal,
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'unavailable');
        return data.result;
      }

      const dismissEntry = () => {
        try { localStorage.setItem(dismissalKey, '1'); } catch { /* browser storage is optional */ }
        store.set({ entryDismissed: true });
      };

      function useChat(sessionId) {
        useEffect(() => {
          if (!sessionId) return;
          store.set({ chat: sessionId, lastChat: sessionId });
          return () => {
            if (store.get().chat === sessionId) store.set({ chat: undefined });
          };
        }, [sessionId]);
      }

      async function openConnect(session) {
        const current = store.get();
        store.set({ dialog: 'connect', opened: false, connectError: undefined });
        if (current.signIn || current.connecting || !current.online) return;
        store.set({ connecting: true, attemptDeadline: undefined });
        try { await request('connect', { session }); }
        catch (error) { store.set({ connectError: error.message }); }
        finally { store.set({ connecting: false }); }
      }

      const locale = ctx.locale;
      const useLang = () => useSyncExternalStore(locale.subscribe.bind(locale), () => locale.getSnapshot().active);
      const useT = () => {
        const active = useLang();
        const lang = String(active).toLowerCase().startsWith('zh') ? 'zh' : 'en';
        const dict = COPY[lang];
        const t = (key, vars = {}) => String(dict[key] ?? dict.unavailable).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
        t.lang = lang;
        return t;
      };
      const openPanel = () => guarded(() => ctx.sidebarRight.openTab('needwing-panel'));
      const website = (s, path) => new URL(path, s.origin).href;
      const connectedCopy = (t, s) => {
        const signedIn = s.account ? t('signedInAs', { email: s.account }) : t('signedIn');
        if (s.needsHandle) return h(Fragment, null, signedIn, ' ', t('chooseHandleForMessages'));
        const body = s.account ? t('connectedBody', { email: s.account }) : signedIn;
        return s.autoReply ? h(Fragment, null, body, ' ', t('connectedAuto')) : body;
      };

      // ---------- shared pieces
      const STROKES = [[25.82,1.13,13.93,45.93],[10.8,5.6,39.45,43.46],[46.29,34.78,4.02,13.36],[1.06,25.02,48.47,25.75],[5.02,37.95,47.57,18.03],[47.57,18.03,18.49,2.2],[18.49,2.2,27.76,48.36],[16.34,47,44.63,11.9],[40.48,7.08,31.2,47.66],[41.82,41.3,35.8,3.86],[28.48,1.44,48.06,29.27],[7.85,8.22,43.24,10],[37.98,5.16,1.41,20.78],[3.56,35.45,32.22,2.33]];
      function Symbol({ size = 16 }) {
        const w = size <= 20 ? 2.8 : size <= 32 ? 2.4 : 2;
        return h('svg', { className: 'nw-symbol', viewBox: '0 0 50 50', width: size, height: size, 'aria-hidden': true, focusable: 'false' },
          h('g', { fill: 'none', stroke: 'currentColor', strokeWidth: w, strokeLinecap: 'round' },
            STROKES.map(([x1, y1, x2, y2], i) => h('line', { key: i, x1, y1, x2, y2 }))));
      }
      const Tile = ({ size }) => h('span', { className: 'nw-tile', 'data-size': size, 'aria-hidden': true }, h(Symbol, { size: size === 'lg' ? 24 : size === 'sm' ? 14 : 18 }));
      const ICONS = {
        close: 'M4 4l8 8M12 4l-8 8', external: 'M6 3.5H3.5v9h9V10M9 3h4v4M13 3L7.5 8.5', check: 'M3.5 8.5l3 3 6-7',
        chevron: 'M6 4l4 4-4 4', down: 'M4 6l4 4 4-4', alert: 'M8 2.5l6 11H2zM8 7v3M8 12v.01', inbox: 'M2.5 9.5l2-6h7l2 6v3.5h-11zM2.5 9.5h3.5l.5 1.5h3l.5-1.5h3.5',
        bell: 'M4 11V7a4 4 0 018 0v4l1 1.5H3zM6.5 14h3', signout: 'M6 3H3.5v10H6M10 5l3 3-3 3M13 8H6.5',
      };
      const Icon = ({ name, size }) => h('svg', { className: 'nw-icon', viewBox: '0 0 16 16', 'aria-hidden': true, focusable: 'false', style: size ? { width: size, height: size } : undefined },
        h('path', { d: ICONS[name], fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }));
      const Btn = ({ variant = 'secondary', size, block, href, children, ...rest }) => href
        ? h('a', { className: 'nw-btn', 'data-variant': variant, 'data-size': size, 'data-block': block || undefined, href, target: '_blank', rel: 'noreferrer', ...rest }, children)
        : h('button', { type: 'button', className: 'nw-btn', 'data-variant': variant, 'data-size': size, 'data-block': block || undefined, ...rest }, children);
      const Qr = ({ label, qr }) => h('svg', { viewBox: `-3 -3 ${qr.size + 6} ${qr.size + 6}`, role: 'img', 'aria-label': label, shapeRendering: 'crispEdges' },
        h('rect', { x: -3, y: -3, width: qr.size + 6, height: qr.size + 6, fill: 'var(--nw-qr-bg)' }),
        h('path', { d: qr.path, fill: 'var(--nw-qr-ink)' }));
      function Switch({ checked, onChange, label, busy, describedBy }) {
        return h('button', { type: 'button', role: 'switch', className: 'nw-switch', 'aria-checked': String(checked), 'aria-label': label, 'aria-busy': busy || undefined, 'aria-describedby': describedBy,
          onClick: () => { if (!busy) onChange(!checked); } });
      }
      function useSaved() {
        const [show, setShow] = useState(false);
        const timer = useRef();
        useEffect(() => () => clearTimeout(timer.current), []);
        return [show, () => { setShow(true); clearTimeout(timer.current); timer.current = setTimeout(() => setShow(false), 2000); }];
      }
      const approvalText = (t, code) => {
        const [a, b] = t('approveOnly', { code: '\u0000' }).split('\u0000');
        return h(Fragment, null, a, h('strong', null, code), b);
      };
      const Code = ({ code, compact }) => h('span', {
        className: 'nw-code', 'data-size': compact ? 'sm' : undefined, 'aria-label': code.split('').join(' '),
      }, code);

      function Expiry({ t, expiresAt }) {
        const [now, setNow] = useState(Date.now);
        useEffect(() => {
          const timer = setInterval(() => setNow(Date.now()), 1000);
          return () => clearInterval(timer);
        }, []);
        const minutes = Math.ceil((expiresAt - now) / 60_000);
        return h('span', { className: 'nw-meta' }, minutes <= 0 ? t('expired') : t('expiresIn', { n: minutes }));
      }

      function Invitation({ t, origin }) {
        return h('details', { className: 'nw-disclosure' },
          h('summary', null, h(Icon, { name: 'chevron' }), t('invite')),
          h('div', { className: 'nw-disclosure-body' },
            h('p', null, t('inviteBody')),
            h('a', { className: 'nw-link', href: new URL('/register', origin).href, target: '_blank', rel: 'noreferrer' },
              t('inviteLink'), h(Icon, { name: 'external' }))));
      }

      function Steps({ t, signIn, opened }) {
        return h('ol', { className: 'nw-steps' },
          h('li', { className: 'nw-step', 'data-state': opened ? 'done' : undefined },
            h('span', { className: 'nw-step-num', 'aria-hidden': true }, opened ? h(Icon, { name: 'check', size: 12 }) : '1'),
            h('div', { className: 'nw-step-body' },
              h('span', { className: 'nw-step-title' }, t('step1')),
              h(Btn, { variant: 'primary', href: signIn.url, onClick: () => store.set({ opened: true }) },
                t('open'), h(Icon, { name: 'external', size: 14 })))),
          h('li', { className: 'nw-step' },
            h('span', { className: 'nw-step-num', 'aria-hidden': true }, '2'),
            h('div', { className: 'nw-step-body' },
              h('span', { className: 'nw-step-title' }, t('step2')),
              h(Code, { code: signIn.code }))));
      }

      function Entry({ sessionId }) {
        const s = useStore(); const t = useT();
        useChat(sessionId);
        if (s.auth !== 'signed_out' || s.entryDismissed || !s.online) return null;
        return h('div', { className: 'nw-dsh nw-entry-wrap' },
          h('section', { className: 'nw-entry', 'aria-label': t('connect') },
            h(Tile, {}),
            h('div', { className: 'nw-entry-copy' },
              h('span', { className: 'nw-entry-title' }, 'Needwing'),
              h('span', { className: 'nw-entry-line' }, t('entryLine'))),
            h('div', { className: 'nw-entry-actions' },
              h(Btn, { variant: 'primary', size: 'sm', onClick: () => openConnect(sessionId) }, t('connect')),
              h('button', { type: 'button', className: 'nw-iconbtn', 'aria-label': t('notNow'), title: t('notNow'), onClick: dismissEntry },
                h(Icon, { name: 'close' })))));
      }

      function SignOutForm({ t, close }) {
        const [busy, setBusy] = useState(false);
        const [error, setError] = useState();
        const [disconnected, setDisconnected] = useState(false);
        const confirm = async () => {
          setBusy(true);
          try {
            const result = await request('disconnect', { confirmed: true });
            if (result === 'revokeFailed') {
              setDisconnected(true);
              setError(result);
            } else close();
          } catch (failure) {
            setError(failure.message);
          } finally { setBusy(false); }
        };
        if (disconnected) return h(Fragment, null,
          h('p', { className: 'nw-lead', role: 'alert' }, t(error)),
          h('div', { className: 'nw-actions' }, h(Btn, { onClick: close }, t('done'))));
        return h(Fragment, null,
          h('p', { className: 'nw-lead' }, t('signOutConfirm')),
          error && h('p', { role: 'alert' }, t(error)),
          h('div', { className: 'nw-actions' },
            h(Btn, { autoFocus: true, onClick: close }, t('cancel')),
            h(Btn, { variant: 'dangerGhost', disabled: busy, onClick: confirm }, t('signOut'))));
      }

      function ConnectDialog() {
        const s = useStore(); const t = useT(); const phone = useSmallScreen();
        const ref = useRef(null);
        const open = !!s.dialog;
        const close = () => store.set({ dialog: null });
        useEffect(() => {
          const dialog = ref.current;
          if (open && !dialog.open) dialog.showModal();
          if (!open && dialog.open) dialog.close();
        }, [open]);
        const signIn = s.signIn;
        const success = s.auth === 'connected' && !s.connecting && !s.connectError;
        const ended = s.auth === 'signed_out' && s.attemptDeadline
          ? s.attemptDeadline <= Date.now() ? 'expired' : 'cancelled' : undefined;
        const failure = s.connectError || (!s.connecting && !signIn && (s.terminal || ended));
        return h('dialog', { ref, className: 'nw-dsh nw-dialog', 'aria-labelledby': 'nw-dialog-title',
          onCancel: e => { e.preventDefault(); close(); }, onClick: e => { if (e.target === ref.current) close(); } },
          open && h('div', { className: 'nw-dialog-body' },
            h('div', { className: 'nw-head' },
              h(Tile, {}),
              h('h2', { id: 'nw-dialog-title', tabIndex: -1 }, t(s.dialog === 'signOut' ? 'signOut' : 'connect')),
              h('button', { type: 'button', className: 'nw-iconbtn', 'aria-label': t('close'), onClick: close }, h(Icon, { name: 'close' }))),
            s.dialog === 'signOut' ? h(SignOutForm, { t, close })
              : success ? h(Fragment, null,
                  h('div', { className: 'nw-success', role: 'status' },
                    h('span', { className: 'nw-success-mark' }, h(Icon, { name: 'check' })),
                    h('h3', null, t('connected')),
                    h('p', { className: 'nw-lead' }, connectedCopy(t, s))),
                  h('div', { className: 'nw-actions' }, h(Btn, { variant: 'primary', onClick: close }, t('done'))))
              : failure || !s.online ? h(Fragment, null,
                  h('div', { className: 'nw-notice', 'data-tone': 'danger', role: 'alert' },
                    h(Icon, { name: 'alert' }), t(failure || 'unavailable')),
                  h('div', { className: 'nw-actions' },
                    failure === 'unsupported' || failure === 'serviceOld'
                      ? h(Btn, { onClick: close }, t('close'))
                      : h(Btn, { variant: 'primary', onClick: () => openConnect(s.chat) }, t('newCode'))))
              : !signIn ? h('div', { className: 'nw-wait-row', role: 'status' },
                  h('span', { className: 'nw-spinner', 'aria-hidden': true }), t(s.connecting ? 'cardPreparing' : 'waiting'))
              : h(Fragment, null,
                  h('p', { className: 'nw-lead' }, t('dialogLead')),
                  h('div', { className: 'nw-connect-grid' },
                    h(Steps, { t, signIn, opened: s.opened }),
                    !phone && h('figure', { className: 'nw-qr' },
                      h(Qr, { label: t('phoneHelp'), qr: signIn.qr }),
                      h('figcaption', { className: 'nw-meta' }, t('phoneHelp')))),
                  h('div', { className: 'nw-notice', 'data-tone': 'wait', role: 'note' },
                    h(Icon, { name: 'alert' }), h('span', null, approvalText(t, signIn.code))),
                  h(Invitation, { t, origin: s.origin }),
                  h('div', { className: 'nw-wait-row', role: 'status' },
                    h('span', { className: 'nw-spinner', 'aria-hidden': true }), t('waiting'),
                    h(Expiry, { t, expiresAt: signIn.expiresAt })))));
      }

      function Chip({ sessionId }) {
        const s = useStore(); const t = useT();
        const wrapper = useRef(null);
        const [compact, setCompact] = useState(false);
        useEffect(() => {
          const element = wrapper.current;
          if (!element) return;
          const region = element.closest('[data-conversation-content]') ?? document.documentElement;
          const observer = new ResizeObserver(([entry]) => setCompact(entry.contentRect.width < 640));
          observer.observe(region);
          return () => observer.disconnect();
        }, [s.auth, s.entryDismissed]);
        if (s.auth === 'loading' || (s.auth === 'signed_out' && !s.entryDismissed)) return null;
        const status = s.auth === 'problem' || !s.online && s.auth !== 'signed_out' ? 'problem' : s.auth === 'signed_out' ? 'off'
          : s.auth === 'pending' ? 'pending' : s.alerts && s.unread > 0 ? 'new' : 'ok';
        const label = {
          problem: t('chipLabelProblem'), off: t('chipLabelOff'), pending: t('waiting'),
          new: t('chipLabelNew', { n: s.unread }), ok: t('chipLabelOk'),
        }[status];
        const onClick = () => status === 'off' || status === 'pending' || status === 'problem' && s.canReconnect
          ? openConnect(sessionId) : openPanel();
        return h('span', { ref: wrapper, className: 'nw-dsh nw-chip-wrap', 'data-compact': compact || undefined },
          h('button', { type: 'button', className: 'nw-chip', 'data-state': status, 'aria-label': label, title: label, onClick },
            h(Symbol, { size: 14 }),
            h('span', { className: 'nw-chip-name' }, t('chip')),
            status === 'ok' && h('span', { className: 'nw-dot', 'data-tone': 'online' }),
            status === 'off' && h(Fragment, null, h('span', { className: 'nw-dot', 'data-tone': 'quiet' }), t('chipOff')),
            status === 'pending' && h('span', { className: 'nw-dot', 'data-tone': 'wait' }),
            status === 'new' && h('span', { className: 'nw-count' }, t('chipNew', { n: s.unread })),
            status === 'problem' && h(Fragment, null, h('span', { className: 'nw-dot', 'data-tone': 'wait' }),
              h('span', null, t(s.canReconnect ? 'chipReconnect' : 'lost')))));
      }

      function Panel({ sessionId }) {
        const s = useStore(); const t = useT();
        const chat = sessionId ?? s.chat;
        const marker = s.handleFallbacks?.[chat];
        const [dismissedFallback, dismissFallback] = useState();
        const seenFallback = () => {
          if (!marker || shownFallbacks.has(marker)) return true;
          try { return sessionStorage.getItem('needwing.agent-fallback.' + marker) === '1'; }
          catch { return false; }
        };
        const showFallback = marker && dismissedFallback !== marker && !seenFallback();
        const rememberFallback = () => {
          if (!marker) return;
          shownFallbacks.add(marker);
          try { sessionStorage.setItem('needwing.agent-fallback.' + marker, '1'); } catch { /* storage is optional */ }
        };
        useEffect(() => {
          if (showFallback) return rememberFallback;
        }, [marker]);
        const readState = s.reads.get(chat);
        if (s.auth === 'loading') return null;
        if (s.auth === 'signed_out' || s.auth === 'pending') {
          return h('div', { className: 'nw-dsh nw-panel' },
            h('div', { className: 'nw-signedout' },
              h(Tile, { size: 'lg' }),
              h('h2', { className: 'nw-panel-title' }, t('connect')),
              h('p', null, t('entryLine')),
              h('ul', { className: 'nw-bullets' }, ['so1', 'so2', 'so3'].map(k => h('li', { key: k }, h(Icon, { name: 'check' }), t(k)))),
              h(Btn, { variant: 'primary', block: true, onClick: () => openConnect(chat) }, t('connect')),
              h(Invitation, { t, origin: s.origin })));
        }
        return h('div', { className: 'nw-dsh nw-panel' },
          h('header', { className: 'nw-panel-head' },
            h(Tile, { size: 'lg' }),
            h('div', { className: 'nw-panel-head-copy' },
              h('h2', { className: 'nw-panel-title' }, 'Needwing'),
              h('span', { className: 'nw-acct' },
                h('span', { className: 'nw-dot', 'data-tone': s.auth === 'problem' ? 'wait' : 'online' }),
                h('span', null, [s.auth === 'problem' ? t('lost') : undefined, s.account].filter(Boolean).join(' · ') || t('connected')))),
            h('a', { className: 'nw-iconbtn', href: website(s, '/console'), target: '_blank', rel: 'noreferrer',
              'aria-label': t('website'), title: t('website') }, h(Icon, { name: 'external' }))),
          (s.auth === 'problem' || ['handleRemoved', 'unavailable', 'collision', 'unsupported', 'serviceOld'].includes(s.issue) || !s.online) &&
            h('div', { className: 'nw-notice', 'data-tone': 'wait', role: 'status' }, h(Icon, { name: 'alert' }),
              h('div', { className: 'nw-notice-stack' },
                h('span', null, t(s.issue === 'handleRemoved' ? 'removed' : s.issue === 'unsupported' || s.issue === 'serviceOld' ? s.issue : s.canReconnect ? 'problem' : 'connectionIssue')),
                s.canReconnect && h(Btn, { variant: 'primary', size: 'sm', onClick: () => openConnect(chat) }, t('chipReconnect')))),
          showFallback && h('div', { className: 'nw-notice', role: 'status' },
            h('span', null, t('handleFallback')),
            h(Btn, { variant: 'ghost', size: 'sm', onClick: () => { rememberFallback(); dismissFallback(marker); } }, t('dismiss'))),
          h('section', { className: 'nw-section', 'aria-labelledby': 'nw-new-h' },
            h('div', { className: 'nw-section-head' }, h('h3', { id: 'nw-new-h' }, t('newMessages')),
              s.unread > 0 && h('span', { className: 'nw-count' }, String(s.unread))),
            s.needsHandle
              ? h('div', { className: 'nw-notice', 'data-tone': 'wait', role: 'status' }, t('chooseHandleForMessages'))
              : s.unread === 0 && !readState
              ? h('div', { className: 'nw-group nw-empty' },
                  h('span', { className: 'nw-empty-icon' }, h(Icon, { name: 'inbox', size: 20 })),
                  h('span', { className: 'nw-empty-title' }, t('emptyTitle')),
                  h('p', null, t('emptyBody')))
              : h(Fragment, null,
                  h('div', { className: 'nw-group' }, s.rows.map((row) => h(MessageRow, { key: row.key, row, t, s }))),
                  h('div', { className: 'nw-read' },
                    h(Btn, { variant: 'primary', disabled: !chat || !s.online || s.auth !== 'connected' || readState?.inFlight || readState?.status === 'readQueued',
                      onClick: () => readMessages(chat) }, t(readState?.status === 'readSaving' ? 'retrySave' : 'readThem')),
                    h('span', { className: 'nw-meta', role: 'status' }, t(readState?.inFlight ? 'readHelp' : readState?.status || (chat ? 'readHelp' : 'sessionMissing')))))),
          h(SettingsGroup, { t, s, chat, withHandle: !!s.canChooseHandle }),
          h('div', { className: 'nw-panel-foot' },
            h(Btn, { variant: 'dangerGhost', size: 'sm', disabled: !s.online, onClick: () => store.set({ dialog: 'signOut' }) },
              h(Icon, { name: 'signout', size: 14 }), t('signOut'))));
      }

      // A row the plugin kept before 0.3.1 names its sender (`who`) or gives only the side it was written on. Since Needwing 4.0.0 an
      // inbox item carries no name: the plugin records who wrote an entry (`from`: the other side's AI app, the other person or Needwing)
      // and what it is (`about`), and the string tables above word each of them.
      const legacyFrom = (side) => side === 'provider' ? 'answering_agent' : side === 'initiator' ? 'asking_agent' : undefined;

      // Two lines, as the panel's settings rows: who wrote the entry, then what it is. Side by side with the time, neither
      // line has room for Needwing's own sentences (for example “A Plan is waiting for confirmation”).
      // The tile at the start of a row held the first letter of a sender's name. Only a row an older plugin kept still has one:
      // a role has no letter to show, and the words get the room instead.
      function MessageRow({ row, t, s }) {
        const cleanWho = row.who && !/^(?:@[a-f\d]{4,16}|#[a-z\d]{4,16})$/i.test(row.who.trim()) ? row.who : undefined;
        const who = cleanWho || t('from_' + (row.from ?? legacyFrom(row.side)
          ?? (row.kind === 'message' ? 'sender' : row.kind === 'need' ? 'intent_news' : 'needwing')));
        const about = row.about ?? (row.kind === 'message' ? 'message' : row.kind === 'need' ? 'news' : 'update');
        const what = row.topic || t('about_' + about);
        const time = row.time && new Intl.DateTimeFormat(t.lang, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
          .format(row.time);
        return h('a', { className: 'nw-row', href: website(s, row.kind === 'need' ? '/console/intents' : '/console/conversations'),
          target: '_blank', rel: 'noreferrer' },
          cleanWho && h('span', { className: 'nw-avatar', 'aria-hidden': true }, [...cleanWho][0]),
          h('span', { className: 'nw-row-body' },
            h('span', { className: 'nw-row-title' }, h('span', null, who)),
            h('span', { className: 'nw-row-what' }, what)),
          h('span', { className: 'nw-row-trail' }, time && h('time', { dateTime: new Date(row.time).toISOString() }, time),
            h('span', { className: 'nw-unread', 'aria-hidden': true })));
      }

      function HandlePicker({ t, busy, write, handles }) {
        const selected = handles.find(handle => handle.selected);
        return h('div', { className: 'nw-row nw-setting nw-setting-stack' },
          h('div', { className: 'nw-row-body' },
            h('label', { className: 'nw-setting-label', htmlFor: 'nw-handle' }, t('defaultHandleLabel')),
            h('span', { className: 'nw-setting-help', id: 'nw-hdh' }, t('handleHelp'))),
          h('span', { className: 'nw-select' },
            h('select', { id: 'nw-handle', 'aria-describedby': 'nw-hdh', value: selected?.id || '', disabled: busy,
              onChange: event => write('handle', { id: event.target.value }) },
              h('option', { value: '', disabled: true }, t('select')),
              handles.map(handle => {
                const name = handle.name || t('unnamedHandle', { tag: handle.id.slice(0, 4) });
                return h('option', { key: handle.id, value: handle.id }, handle.isDefault ? t('handleDefault', { name }) : name);
              })),
            h(Icon, { name: 'down' })));
      }

      function SettingsGroup({ t, s, chat, withHandle, title }) {
        const [saved, flash] = useSaved();
        const [busy, setBusy] = useState(false);
        const [handles, setHandles] = useState([]);
        const [error, setError] = useState();
        const scope = title ? 's' : 'p';
        const writable = s.online && s.auth === 'connected';
        const write = async (action, data) => {
          setBusy(true); setError(undefined);
          try {
            await request(action, { session: chat, ...data });
            if (action === 'handle') setHandles(items => items.map(item => ({ ...item, selected: item.id === data.id })));
            flash();
          }
          catch (failure) { setError(failure.message); }
          finally { setBusy(false); }
        };
        const loadHandles = async (event) => {
          if (!event.currentTarget.open || !writable) return;
          try { setHandles(await request('handles')); }
          catch (failure) { setError(failure.message); }
        };
        return h('section', { className: 'nw-section', 'aria-labelledby': 'nw-set-h' + scope },
          h('div', { className: 'nw-section-head' }, h('h3', { id: 'nw-set-h' + scope }, title || t('settings')),
            h('span', { className: 'nw-saved nw-aside', 'data-show': saved || undefined, role: 'status' },
              saved && h(Fragment, null, h(Icon, { name: 'check' }), t('saved')))),
          h('div', { className: 'nw-group' },
            [['alerts', 'alerts'], ['autoReply', 'auto']].map(([key, label]) =>
              h('div', { key, className: 'nw-row nw-setting' },
                h('div', { className: 'nw-row-body' },
                  h('span', { className: 'nw-setting-label' }, t(label)),
                  h('span', { className: 'nw-setting-help', id: 'nw-' + key + scope }, t(label + 'Help'))),
                h(Switch, { checked: s[key] ?? false, label: t(label), describedBy: 'nw-' + key + scope,
                  busy: busy || !writable, onChange: value => write(key, { value }) }))),
            withHandle && h('details', { className: 'nw-disclosure nw-more', onToggle: loadHandles },
              h('summary', null, h(Icon, { name: 'chevron' }), t('more')),
              h(HandlePicker, { t, busy: busy || !writable, write, handles }))),
          error && h('p', { className: 'nw-notice', 'data-tone': 'wait', role: 'alert' }, t(error)));
      }

      function Toast() {
        const s = useStore(); const t = useT();
        if (!s.toast || !s.alerts || !s.chat) return null;
        const dismiss = () => store.set({ toast: null });
        return h('div', { className: 'nw-dsh nw-toast-stack' },
          h('div', { className: 'nw-toast', role: 'status', 'aria-live': 'polite' },
            h(Tile, {}),
            h('div', { className: 'nw-toast-copy' },
              h('span', { className: 'nw-toast-title' }, t(s.toast.count === 1 ? 'toastTitleOne' : 'toastTitle', { n: s.toast.count })),
              s.toast.names.length > 0 && h('span', { className: 'nw-sec' }, t('toastFrom', { names: s.toast.names.join(t('and')) }))),
            h('div', { className: 'nw-toast-actions' },
              h(Btn, { variant: 'primary', size: 'sm', onClick: () => { dismiss(); openPanel(); } }, t('openPanel')),
              h(Btn, { variant: 'ghost', size: 'sm', onClick: dismiss }, t('dismiss')))));
      }
      function Overlay() { return h(Fragment, null, h(ConnectDialog), h(Toast)); }

      function ConnectCard({ phase, block, sessionId }) {
        const s = useStore(); const t = useT(); const phone = useSmallScreen();
        const signIn = s.signIn?.fromChat && s.signIn.session === sessionId ? s.signIn : undefined;
        let action;
        try { action = JSON.parse((block?.call ?? block).argsRaw)?.action ?? 'status'; } catch { /* preparing arguments may be incomplete */ }
        if (action && action !== 'sign_in') {
          const result = phase === 'result' ? block.content?.filter(part => part.type === 'text').map(part => part.text).join('\n') : undefined;
          return h('p', { className: 'nw-dsh nw-sec' }, result || t('cardPreparing'));
        }
        const status = phase !== 'result' ? 'preparing' : signIn ? 'waiting'
          : s.auth === 'connected' ? 'done' : s.terminal ? 'expired' : 'inactive';
        return h('section', { className: 'nw-dsh nw-card', 'aria-label': t('connect') },
          h('div', { className: 'nw-head' },
            h(Tile, { size: 'sm' }),
            h('h3', null, status === 'done' ? t('connected') : t('connect')),
            status === 'waiting' && h('span', { className: 'nw-state', role: 'status' }, h('span', { className: 'nw-spinner', 'aria-hidden': true }), t('waiting')),
            status === 'preparing' && h('span', { className: 'nw-state', role: 'status' }, h('span', { className: 'nw-spinner', 'aria-hidden': true }), t('cardPreparing')),
            status === 'done' && h('span', { className: 'nw-state', 'data-tone': 'done' }, h(Icon, { name: 'check', size: 14 }), s.account)),
          status === 'waiting' && h('div', { className: 'nw-card-grid' },
            h('div', { className: 'nw-card-main' },
              h('div', { className: 'nw-inline' },
                h(Btn, { variant: 'primary', size: 'sm', href: signIn.url }, t('open'), h(Icon, { name: 'external', size: 14 })),
                h(Code, { code: signIn.code, compact: true })),
              h('p', { className: 'nw-sec' }, approvalText(t, signIn.code), ' ', h(Expiry, { t, expiresAt: signIn.expiresAt }))),
            !phone && h('figure', { className: 'nw-qr' }, h(Qr, { label: t('phoneHelp'), qr: signIn.qr }))),
          status === 'done' && h('p', { className: 'nw-sec' }, connectedCopy(t, s)),
          status === 'expired' && h('div', { className: 'nw-notice', 'data-tone': 'danger', role: 'status' },
            h(Icon, { name: 'alert' }), h('span', null, t(s.terminal === 'expired' ? 'cardExpired' : s.terminal))),
          status === 'inactive' && s.online && h(Btn, { variant: 'secondary', size: 'sm', onClick: () => openConnect(sessionId) }, t('connect')));
      }

      function PluginSettings({ view }) {
        const t = useT(); const s = useStore();
        if (s.auth === 'loading') return null;
        if (view === 'summary') return t('summary', { a: s.alerts ? t('on') : t('off'), b: s.autoReply ? t('on') : t('off') });
        const signedOut = s.auth === 'signed_out' || s.auth === 'pending';
        return h('div', { className: 'nw-dsh nw-settings' },
          h(SettingsGroup, { t, s, chat: s.lastChat, title: t('notifications') }),
          h('section', { className: 'nw-section' },
            h('div', { className: 'nw-section-head' }, h('h3', null, t('account'))),
            h('div', { className: 'nw-group' },
              h('div', { className: 'nw-row' },
                h(Tile, {}),
                h('div', { className: 'nw-row-body' },
                  h('span', { className: 'nw-setting-label' }, signedOut ? t('chipOff') : s.account ? t('signedInAs', { email: s.account }) : t('signedIn')),
                  h('span', { className: 'nw-setting-help' }, signedOut ? t('entryLine') : s.handle)),
                signedOut && h(Btn, { variant: 'primary', size: 'sm', onClick: () => openConnect(s.lastChat) }, t('connect'))))));
      }

      function mountSlots() {
        const slots = ctx.slots;
        const pending = new Set();
        const register = (name, options, component) => {
          pending.add(name);
          guarded(() => slots.inject(name, () => {
            pending.delete(name);
            return guarded(() => slots.register({ name, ...options }, component));
          }));
        };
        for (const lang of ['en', 'zh']) ctx.effect(() => guarded(() => locale.register('needwing', lang, { tab: COPY[lang].tab })));
        const tabT = locale.bind('needwing');
        if (typeof tabT !== 'function') { warn(); return; }
        ctx.effect(() => guarded(() => ctx.sidebarRightTabs.register({
          id: 'needwing-panel', kind: 'needwing-panel', title: () => tabT('tab'),
          guide: [{ id: 'needwing-panel', order: 90, title: () => tabT('tab') }],
        })));
        register('shell.overlay', { id: 'needwing-overlay', order: 30 }, Overlay);
        register('sidebar.right.pane.tab', { key: 'needwing-panel' }, Panel);
        register('conversation.input.dock', { id: 'needwing-entry', order: 30 }, Entry);
        register('conversation.composer.dock', { id: 'needwing-chip', order: 30 }, Chip);
        register('plugins.bundle.config', { id: __PACKAGE_NAME__, key: __PACKAGE_NAME__, order: 30 }, PluginSettings);
        register('tool.call.toolview', { key: 'needwing_connect' }, ConnectCard);
        if (pending.size) ctx.effect(() => {
          const timer = setTimeout(() => { if (pending.size) warn(); }, 3000);
          return () => clearTimeout(timer);
        });
      }
    }

    return {
      apply(ctx) {
        guarded(() => {
          if (typeof ctx.inject !== 'function') { warn(); return; }
          let started = false;
          ctx.effect(() => {
            const timer = setTimeout(() => { if (!started) warn(); }, 3000);
            return () => clearTimeout(timer);
          });
          ctx.inject(['slots', 'sidebarRight', 'sidebarRightTabs', 'locale'], (client) => {
            started = true;
            guarded(() => {
              const { slots, sidebarRight, sidebarRightTabs, locale } = client;
              if ([slots?.inject, slots?.register, sidebarRight?.openTab, sidebarRightTabs?.register,
                locale?.register, locale?.bind, locale?.subscribe, locale?.getSnapshot].some(method => typeof method !== 'function')) {
                warn();
                return;
              }
              apply(client);
            });
          });
        });
      },
    };
  }
  guarded(() => window.__ModuleLoader__.load({
    id: __PACKAGE_NAME__,
    factory: (require) => guarded(() => factory(require)) ?? { apply() {} },
  }));
})();
