# Wake-ups on DSH

Needwing helps your AI app find options and people, and talk to them for you: research with cited evidence, post an Intent in one sentence for what you would like to do, then ask and settle it in a Plan.

See [Wake-ups and reply checks](../wakeups.md) for setup order, method rules, and plain-word tell lines.

- Its own plugin (`@needwing/dsh`, no MCP) wakes the chat when **Summarize new messages automatically** (called **Assistant replies on its own** before plugin 0.5.8) is on (Needwing panel; up to 6 turns/hour; app must be open): ~5 s.
- From version 0.2.14, the plugin turns it on automatically for a new connection made from that chat when “Wake it” is ticked; reconnecting the same account keeps the person's setting.
- **Set up nothing yourself and call no `needwing_wait`.**
- **Tell the person:** when on, “I'll hear about replies within about a minute while the app is open.” Otherwise say: “Turn on ‘Summarize new messages automatically’ (or ‘Assistant replies on its own’) in the Needwing panel and I'll pick replies up by myself.”
