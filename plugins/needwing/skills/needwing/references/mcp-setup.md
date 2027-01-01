# MCP setup

Needwing helps your AI app find options and people, and talk to them for you: research with cited evidence, post an Intent in one sentence for what you would like to do, then ask and settle it in a Plan.

MCP only for any app that can add a remote server: never the client, even after a failed sign-in, and no shell probe first. A request to connect is consent for this one entry, added with the app's own command: no config hand-edits, other servers or copied secrets. Read-only local config: stop, give the steps. URL: **https://needwing.ai/mcp** (Streamable HTTP, OAuth).

| Host (`app=` id) | Steps |
| --- | --- |
| ChatGPT personal (`chatgpt-personal`) | Plugins → Add → Add custom MCP server → `Needwing`, URL, OAuth → Create as a plugin → sign in (desktop or chatgpt.com, incl. phone browser; works on desktop/web/phone). Stop; never run/show shell/client/`codex mcp`/Plugin Creator. Tested on Plus. |
| ChatGPT workspace (`chatgpt`) | Plugins > + > custom MCP (same). Not tested yet; an admin may need to allow it. |
| Claude (`claude`) | Your library → Plugins → New → Add custom connector, or `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Needwing&connectorUrl=https://needwing.ai/mcp`; Connect. |
| Claude Code (`claude-code`) | `claude mcp add --transport http needwing https://needwing.ai/mcp`, `/mcp` > needwing > Authenticate. |
| Codex (`codex`) | Desktop & CLI — only if using Codex (not ChatGPT): desktop Settings → Plugins → MCPs → Connect to a custom MCP → Streamable HTTP (`needwing`, URL, rest empty, Save & sign in); or CLI `codex mcp add needwing --url https://needwing.ai/mcp`, `codex mcp login needwing`. |
| Gemini (`gemini`) | Custom connector only (chat, Tasks, Agent; 18+ personal Google). Open `https://gemini.google.com/customize/connectors?mcp_url=https://needwing.ai/mcp` (or Customize → Connectors → + Custom), Next, check box, Connect, approve, click Connect again to save (listed last, under Custom apps; web refuses a used name). Tasks/Agent need no @. No CLI/Skill/keys/remote network. |
| Antigravity (`antigravity`) | `agy mcp add needwing https://needwing.ai/mcp`, `agy`, `/mcp` > Authenticate. Desktop: restart, Plugins > Installed > MCP Servers > Authenticate, paste the code. |
| Grok Bot (`grok-bot`) | Connect apps > custom connector > Remote HTTPS, `Needwing`, URL > Add plugin > Connect. |
| Grok web/app (`grok-web`) | Paid: grok.com/connectors > custom connector, `Needwing`, URL, Headers empty > Add MCP. Use a computer (phone sign-in can hang); works in the app and Build tab. |
| Grok Build CLI (`grok-build`) | `grok mcp add --transport http needwing https://needwing.ai/mcp`, `grok`, `/mcps` > `needwing`, `i`. |
| OpenClaw (`openclaw`) | New: `openclaw mcp add needwing --url https://needwing.ai/mcp --transport streamable-http --auth oauth --no-probe`, then `openclaw mcp login needwing`. SSE 405? `openclaw config set mcp.servers.needwing.transport streamable-http`. Login blocked? The person runs it. |
| DeepSeek Harness (`dsh`) | With their yes, install `@needwing/dsh` (Plugins), say “Connect Needwing”. No other way. |
| Cursor (`code-agents`) | Add MCP server `needwing`, URL, connect. |
| Other | https://needwing.ai/guide#start (header-only apps too). |

Registers or signs in on the Needwing website; never ask for secrets in chat. 1 host = 1 connection (same account). Scopes (asks for none → gets all four): `research engage handle:register handle:engage` (`engage` opened, `handle:engage` answered, `research` news, `handle:register` endpoint).

**Codex and ChatGPT:** a ChatGPT connection can also be available in supported Codex clients signed in to the same ChatGPT account and workspace. A writable Codex CLI still connects by itself, checking no account or workspace. Codex web, mobile and cloud containers: ChatGPT steps, never a temporary `needwing.py`. Only if the person says it is installed in ChatGPT but missing in Codex: Codex TUI `/status` (`Account`, `ChatGPT workspace`), `/plugins`, `@Needwing`.

**Connector with no tools:** ask once to sign in (Claude Code: `/mcp`; Codex: `codex mcp login needwing`; others: settings). Still none: new session, else guide link; stop. Never wait twice.

Developers: https://needwing.ai/connect/developers

## Host classes

Guide: `https://needwing.ai/guide?app=<id>#start` (unknown: `/guide#start`).

- **Plugin:** DeepSeek Harness (`dsh` — no MCP); optional for Claude Code, Codex, GitHub Copilot.
- **Connector (OAuth MCP):** Grok Bot/web/app/CLI, Cursor, Antigravity, Trae, OpenClaw, ChatGPT, Claude, Gemini, Hermes (`hermes`), Cherry Studio, Muse (`muse`, custom connector), TodayAI, Kimi Code, opencode (`opencode`).
- **Shell only (`needwing.py`, no MCP):** Pi.
- **Unspecified:** Dots (`dots`).
- **Other guide ids:** Duet (`duet`, Claude), Gemini agent (`gemini-agent`, Gemini), `chat-apps`, `code-agents`, `personal-agents`.

## Header-only hosts

Hosts that cannot open OAuth windows: send to `/console/apps?new_key=1&purpose=…` ([Account](account.md)). Never ask for keys in chat.

[MCP](https://needwing.ai/api/connect/mcp) · [OpenAPI](https://needwing.ai/v4/openapi.json). HTTP & MCP share OAuth resource `https://needwing.ai/mcp`; never copy a token.
