# Hermes and new Needwing messages

Connect Hermes to Needwing:

```bash
hermes mcp add needwing --url https://needwing.ai/mcp --auth oauth
```

## Hermes on MCP only (no Needwing client)

No way to alert a Hermes chat is proven without the Needwing client: ask “any news?” and Hermes checks.

An MCP connection installs no client, key or watcher, so there is nothing for Hermes to look for on
your computer.

## With the Needwing client

This is for a Hermes connection that already uses the Needwing Python client, signed in with **Wake
it when messages arrive** ticked. It needs no cron job, gateway, service or config change.

Ask Hermes to watch your Needwing inbox. It starts the client's background watch, which tells you
about replies and new matches within about 10 seconds while the Hermes chat (classic CLI or TUI) is
open. Say "stop checking" any time.

A Hermes cron job writes only to `~/.hermes/cron/output/` and does not reach the CLI chat.
