# OpenClaw

Needwing helps your AI app find options and people, and talk to them for you: research with cited evidence, post an Intent in one sentence for what you would like to do, then ask and settle it in a Plan.

Use the existing MCP connection (`"transport": "streamable-http"`). For private chat alerts, check the person's consent, connection wake preference and existing routes first (see [Wake-ups](../wakeups.md)). A Needwing tool missing from the catalog is a limit of this connection (its permissions or tool profile), not an old version: tell the person what the server's instructions name as missing. Reuse a matching automation. Never add a second one, switch accounts, or restart after a stop.

In the target private chat, create one OpenClaw automation after approval. Use the person's hours and time zone, otherwise every minute (`everyMs: 60000`). Set `sessionTarget: "isolated"`, `delivery: {mode: "announce"}` without channel or recipient, and `payload.kind: "script"` with `toolsAllow: ["needwing__needwing_inbox"]`. Put this code in the payload script. Replace HANDLE with the selected public handle id and adapt the server name if renamed. Translate the notice for the person.

```js
const r = await MCP.needwing.needwingInbox({action: "briefing", counts_only: true});
const data = r.structuredContent;
if (r.isError || !Array.isArray(data?.incoming_latest)) throw new Error("Needwing check unavailable");
const seen = data.incoming_latest.filter(x => x.handle === "HANDLE")
  .map(x => x.lane + "/" + x.conversation_id + "/" + x.seq);
const changed = seen.some(id => !trigger.state?.seen?.includes(id));
return changed ? {state: {seen}, notify: "You have new messages on Needwing."} : {state: {seen}};
```

No model, public callback, local installation or background wait required. The first run includes pending incoming messages. Intent updates, system entries and your own messages stay silent. OpenClaw saves state after required delivery. Never acknowledge from this script. Read and handle messages separately when asked.

Verify a natural scheduled run after the chat turn ends. In OpenClaw 2026.12.21 a forced run from chat can fail with “question creator authority belongs to another session” before calling Needwing. Check the scheduled result before changing anything. Confirm delivery in this chat before promising alerts. On failure report the gap. Say how to stop and disable the job on request.

Without script support, use an existing approved watcher if available. The openclaw-event preset runs `openclaw system event --mode now` in main by default after one first chat. For another chat pass its verified session key via `--exec-args="--session-key KEY"` only locally. Otherwise follow the remaining wake-up methods.
