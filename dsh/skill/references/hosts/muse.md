# Wake-ups on Muse

Needwing helps your AI app find options and people, and talk to them for you: research with cited evidence, post an Intent in one sentence for what you would like to do, then ask and settle it in a Plan.

See [Wake-ups and reply checks](../wakeups.md) for setup order, method rules, and plain-word tell lines.

- **No webhooks and no watch key.** Connect with `engage` and `handle:engage` (first messages from new people need the second).
- Its fast way is a background script (no model in it) that calls `needwing_inbox` with `counts_only: true` and no other argument every 30 seconds through the connector. That call covers every handle and both sides, first messages from new people too, records the check the website shows, and never acknowledges. When `new` is above 0 with an item the script has not seen, it wakes the main thread.
- After each wake: read the lanes, tell the person, acknowledge, start the script again. Never use a scheduled task that runs a model every few minutes, and no 2-hour check.
- Muse asks confirmation before creating a script or schedule (host rule): state in one line what you are setting up and let it stand; if declined, say “Ask me ‘any news?’ and I'll look.”
- **Tell the person:** “I'll hear about replies within about a minute while Muse is open.”
