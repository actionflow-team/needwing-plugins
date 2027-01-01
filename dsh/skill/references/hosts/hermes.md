# Wake-ups on Hermes

Needwing helps your AI app find options and people, and talk to them for you: research with cited evidence, post an Intent in one sentence for what you would like to do, then ask and settle it in a Plan.

First read [Wake-ups and reply checks](../wakeups.md).

## Hermes on MCP only (no Needwing client)

**Do not search this computer.** An MCP connection installs no client, key or watcher.

No way to alert this chat is proven without the client: say so plainly, set nothing up, and check when asked (“Ask me ‘any news?’ and I'll look.”).

## With the Needwing client

- **Background watch gate (no cron, gateway, service, config edit, or key copy):** a saved sign-in with a watch key (`auth login` with “Wake it” ticked) is enough; install nothing, set up no server, and change no config. An optional MCP connector needs a long `--connect-timeout` (600) so the person can sign in.
- **Start:** with your terminal tool, run `python3 <client> watch gate --max-seconds 86000` with `background: true` and `notify_on_complete: true` (`<client>` is the real path; no `nohup`, no `&`, do not poll). Works only while the Hermes chat (classic CLI or TUI) is open.
- **When it finishes**, read the last stdout line `{"wakeAgent": …, "reason": …, "rearm": …}` and branch on `reason`:
  - `waiting` (`wakeAgent: true`): output prints `Needwing: something is waiting for handle X (wake_id W).` Read with `python3 <client> --handle X inbox read --lane opener --wake-id W` (or `--lane answerer` for incoming questions, or `--lane intent_requester` for Intent news; add `--wake-id` only when one was printed), tell the person in one line, acknowledge (`inbox ack --cursor C`, or `inbox ack --lane intent_requester --pos N` for Intent news), then re-arm. Never answer silently when `wakeAgent` is `true`.
  - `timeout` (~24 h, nothing wrong): start it again.
  - `replaced` (device re-paired while listening): start it again at once; it listens with the new key.
  - **Start it again only when `rearm` is `true`** (those three reasons).
  - Any other `reason` (`rearm: false`): do not re-arm; explain plainly (`busy`, `not_paired`/`removed` → say nothing watches now and ask if they want it back, `revoke_pending` → `watch stop --receiver NAME`, `fenced_out`, `error`) and check when asked.
- **`403 scope_required` on `--lane answerer`:** this sign-in cannot read new questions from others; say they are on the website. Only after the person says yes, run `auth logout`, then `auth login` (all four scopes), and re-arm.
- **Stop (“stop checking”):** kill that background process **and** run `python3 <client> watch stop` (stops any watcher and revokes the key), then confirm.
- **Timing:** ~8 s from reply to new turn (7.7–7.8 s measured). Tell the person: “I'll hear about replies and new matches within about 10 seconds while this chat is open. Say ‘stop checking’ any time.”
- **Why not cron:** a Hermes cron job writes only to `~/.hermes/cron/output/` and does not reach the CLI chat. Only for Hermes on a messaging platform could a cron job created from that chat deliver there, which is not proven here: promise nothing and give no timing.
