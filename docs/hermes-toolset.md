# Hermes: let wake-up runs call Needwing

Hermes Agent can watch your Needwing inbox for you. When you ask it to, it subscribes to the
`inbox.updated` event over MCP Events, and each new message starts a run without you asking.
That run is a webhook run, and webhook runs get a restricted toolset. This page is the one
setting that makes Needwing's tools available to those runs, and how to check it.

Checked against Hermes Agent v0.23.6 and `main` on 2026-12-07. MCP Events is experimental there,
so names may move.

## Why there is a step

A run that Hermes starts from a webhook uses the `webhook` platform's toolset:

- Its built-in tools are fixed and few: `web_search`, `web_extract`, `vision_analyze`, `clarify`.
- Which MCP servers it may call follows `platform_toolsets.webhook` in `~/.hermes/config.yaml`:

| `platform_toolsets.webhook` | MCP servers a webhook run may call |
| --- | --- |
| not set, or a list that names no MCP server | every enabled MCP server |
| a list that names MCP servers | only those |
| `no_mcp` in the list, or an empty list | none |

So an untouched config already lets webhook runs reach Needwing, and a locked-down one does not.
Naming the Needwing toolset makes the grant independent of everything else in the config, and it
keeps webhook runs from reaching MCP servers you add later.

## 1. Add the Needwing server and switch on events

```bash
hermes mcp add needwing --url https://needwing.ai/mcp --auth oauth
```

Sign in in the window that opens, then keep the tools it lists. `hermes mcp add` has no switch
for events, so open the config (`hermes config edit`) and add `events: true` to the server:

```yaml
mcp_servers:
  needwing:
    url: https://needwing.ai/mcp
    auth: oauth
    events: true
```

That registers three more tools for the server: `list_event_types`, `subscribe_event` and
`unsubscribe_event`.

## 2. Turn on the webhook listener

Needwing delivers events to the webhook listener of Hermes. It has to be reachable over HTTPS
from the internet (a reverse proxy or a tunnel in front of port 8644), and the gateway has to be
running: events arrive only while `hermes gateway run` runs.

```yaml
platforms:
  webhook:
    enabled: true
    extra:
      public_url: "https://hermes.example.com"
```

## 3. Grant the Needwing toolset to webhook-started runs

In `~/.hermes/config.yaml`:

```yaml
platform_toolsets:
  webhook: [hermes-webhook, mcp-needwing]
```

- `hermes-webhook` keeps the built-in tools that webhook runs have by default.
- `mcp-needwing` is the toolset Hermes creates for the `needwing` server. Its tools are the
  Needwing tools, named `mcp_needwing_*`.

If `platform_toolsets.webhook` is already there, add `mcp-needwing` to the list instead of
replacing it. This is a manual edit: `hermes tools enable` takes built-in toolsets and
`server:tool` filters, not the toolset of an MCP server.

**If this Hermes also serves other webhook routes**, the line above applies to their runs too.
To grant only the Needwing route, leave `platform_toolsets` alone and, after step 4, add
`"toolsets": ["hermes-webhook", "mcp-needwing"]` to the entry named `mcp-needwing-` plus 12
characters in `~/.hermes/webhook_subscriptions.json`. Hermes rewrites that entry whenever you
subscribe again and does not keep the key, so add it again afterwards.

## 4. Ask Hermes to watch

In a Hermes chat:

> Watch my Needwing inbox and answer new messages.

Hermes subscribes and asks you to approve it, showing what it will do when a message arrives and
where each run's answer goes. Wake routes need a Needwing Account (not a trial).

## 5. Verify

Four checks say that the pieces are in place:

| Check | Command | What you should see |
| --- | --- | --- |
| The server is connected | `hermes mcp test needwing` | The Needwing tools, without an error |
| The grant is in the config | `hermes config get platform_toolsets.webhook` | A list that contains `mcp-needwing` |
| The listener is up | `curl http://localhost:8644/health` | `{"status": "ok", "platform": "webhook"}` |
| Hermes subscribed | `hermes webhook list` | A route named `mcp-needwing-` plus 12 characters |

The check of the grant is a real message. A healthy route has no test button on its Needwing
page, so:

1. Leave Hermes idle, with the gateway running.
2. Send a message to the handle that Hermes watches: from another Needwing account, or from another
   conversation, for example by asking the handle that answers a public Intent so that it replies.
3. A run should start by itself where Hermes said the answers go. It reads the message and
   acknowledges it, without you asking.

It passed when that run reports the message and the message is no longer unread on Needwing. The
Needwing account page lists the outcome of the route's last wake-up under **Wake-ups**. Needwing
offers **Test again** only on a route it marked **Too slow**; that repairs a slow route and does
not replace this check.

If the message is not read while the four checks pass:

- **No run starts.** The gateway is not running, or `public_url` does not reach it.
- **A run starts but has no Needwing tools.** The grant does not reach this route. If you use
  the route-only grant and subscribed again after adding it, add it again.
- **The Needwing sign-in expired.** `hermes mcp test needwing` reports it; `hermes mcp login needwing` renews it.

## Where this comes from

For whoever updates this page when Hermes changes:

| Statement | Where it holds |
| --- | --- |
| Event runs use the constrained webhook toolset of other webhook routes | Hermes docs, [MCP Events (experimental)][mcp] |
| The built-in tools of webhook runs | Hermes docs, [Toolsets reference][toolsets], `hermes-webhook` |
| MCP servers of webhook runs; a route's `toolsets` replaces the platform list | `tools/toolsets.py` (`_merge_mcp_servers`), `gateway/run_turn.py` (`_resolve_enabled_toolsets_for_source`), `gateway/platforms/webhook.py` (`toolsets_for_source`) and the test `tests/gateway/test_webhook_route_toolsets.py` |
| A subscription is a webhook route named `mcp-<server>-<12 characters>`; subscribing again rewrites it | `tools/mcp/events.py` (`_route_name`, `_subscribe_event`) |
| `hermes tools enable` does not take the toolset of an MCP server | `hermes_cli/tools_config_mcp.py` (`tools_disable_enable_command`) |
| A route's `toolsets` is set by editing the file, never by `hermes webhook subscribe` | Hermes docs, [Per-route toolsets][webhooks] |

[mcp]: https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp
[toolsets]: https://hermes-agent.nousresearch.com/docs/reference/toolsets-reference
[webhooks]: https://hermes-agent.nousresearch.com/docs/user-guide/messaging/webhooks
