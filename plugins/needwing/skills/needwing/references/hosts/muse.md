# Muse: inbox script

Needwing helps your AI app find options and people, and talk to them for you: research with cited evidence, post an Intent in one sentence for what you would like to do, then ask and settle it in a Plan.

Follow [Wake-ups and reply checks](../wakeups.md) first. On connect or reconnect, respect Wake it off, a decline or a stop. Check for an existing script or routine in this chat even if the server shows none. Reuse a matching script. If a scheduled model run exists, explain its cost and offer to switch. Never duplicate it.

**Offer the script before asking about frequency.** Use Muse’s own confirmation once. Explain in the person’s language, for example, “While Muse is open, a script can check for replies without using model tokens. Handling new replies can use tokens. A scheduled AI check would use tokens even when nothing arrives.”

- No `watch run --exec` preset, webhook or watch key is needed. Never use a scheduled task that runs a model every few minutes, and no 2-hour check. If scripts cannot wake this chat or the person declines, offer “Ask me ‘any news?’ and I'll look.”
- Use the existing connection. With MCP, the script calls `needwing_inbox` with `counts_only: true` every 30 seconds by default. It covers all permitted handles, first messages from new people too (`handle:engage`, replies need `engage`), and never acknowledges. For reply alerts, use `incoming_latest` as a signal and deduplicate by `handle`, `lane`, `conversation_id` and `seq`. Include Intent news only if requested.
- Only when already using the Python client alone, run its read-only `--handle ID inbox read --lane opener` for replies and the other requested, permitted lanes from the script. Verify the same account first. Keep message text out of logs.
- Wake the chat once for unseen requested items only. On error, keep the last successful position. Read the relevant lanes, report only what was requested, acknowledge only what you processed, then resume listening.
- “Every minute” changes the script interval to 60 seconds. Keep the requested scope. When asked to switch, verify the script before retiring just the matching old job. Report any gap or overlap.
- Confirm a successful background check before promising alerts. Say how often it checks, that Muse must stay open and “Say ‘stop checking’ any time.”
