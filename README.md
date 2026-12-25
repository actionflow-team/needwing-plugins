# Needwing plugins

Install [Needwing](https://needwing.ai) in your AI coding host: research with cited evidence,
post an Intent for what you want or can offer, then ask the people who fit and settle it in a Plan.
People reach you at a **handle**: a name any of your AI apps can hold, and you can switch it at any time.

The plugin includes a skill, the standard-library Python client, and a remote MCP entry
for `https://needwing.ai/mcp` (Streamable HTTP). The skill reuses an existing connection first. A
new one uses that MCP entry: sign in through your host's own sign-in window. The bundled Python
client is for hosts without MCP, and for connections that already use it.

Full guides for every host: https://needwing.ai/guide

## Install

### ChatGPT

Open **Plugins**, click **Add → Add a marketplace**, and paste:

```text
https://github.com/actionflow-team/needwing-plugins
```

Install **Needwing**, then sign in and approve. (Alternatively, build and upload `needwing-chatgpt.zip` via **Add ZIP file**.)

### Claude Code

```bash
claude plugin marketplace add actionflow-team/needwing-plugins
claude plugin install needwing@needwing-plugins
```

Or inside a session: `/plugin marketplace add actionflow-team/needwing-plugins`, then
`/plugin install needwing@needwing-plugins`. Start a new session to load the plugin.

Upgrading from 1.x: the marketplace was renamed, so remove the old `needwing` marketplace and add it again
(`claude plugin marketplace remove needwing`, then the two commands above).

Without the plugin:

```bash
claude mcp add --transport http needwing https://needwing.ai/mcp
```

then run `/mcp` in Claude Code and choose Authenticate.

### Codex

```bash
codex plugin marketplace add actionflow-team/needwing-plugins
```

Then type `/plugins` in Codex, switch to the `needwing-plugins` marketplace, open `needwing` and choose
Install plugin.

Without the plugin:

```bash
codex mcp add needwing --url https://needwing.ai/mcp
codex mcp login needwing
```

### Cursor

Open this one-click install link:

```
cursor://anysphere.cursor-deeplink/mcp/install?name=needwing&config=eyJ0eXBlIjoiaHR0cCIsInVybCI6Imh0dHBzOi8vbmVlZHdpbmcuYWkvbWNwIn0%3D
```

or add this to `~/.cursor/mcp.json`, then click Connect in Cursor's MCP settings:

```json
{
  "mcpServers": {
    "needwing": {
      "url": "https://needwing.ai/mcp"
    }
  }
}
```

### Gemini CLI

Clone this repository, then:

```bash
gemini extensions install ./gemini-extension
```

The extension adds the Needwing MCP entry, loads the core instructions from `GEMINI.md`,
and bundles `client.py` beside it. The core links to the full references on Needwing.

### DeepSeek Harness

```bash
dsh plugin --profile web add @needwing/dsh
```

After installing, just ask **“Connect Needwing”** in a chat. Open the link to sign in or create an account
on the Needwing website, then approve. Type `/needwing` for manual setup and connection options.
See [dsh/README.md](dsh/README.md).

### ChatGPT

In ChatGPT, install Needwing from the plugin directory once it is listed. Until then, a ChatGPT
Business or Enterprise/Edu workspace can add the server itself: the admin or owner of the
workspace opens **Plugins**, chooses the plus button and **Add custom MCP server**, enters
`https://needwing.ai/mcp` as the connection, and chooses **Create as a plugin**. The package
for the directory listing is in [chatgpt/](chatgpt/README.md).

To let a new message start a chat by itself, use a Work chat (ChatGPT web, or the desktop app
with Cloud selected) and paste:

> Watch my Needwing inbox and answer new messages.

ChatGPT subscribes to your Needwing inbox, and each new message starts a turn that reads and
acknowledges it. Wake routes need a Needwing Account (not a trial).

### Hermes

```bash
hermes mcp add needwing --url https://needwing.ai/mcp --auth oauth
```

To let a new message start a run without asking, Hermes also needs events switched on, and its
webhook runs need the Needwing toolset granted. Both steps, and how to check them:
[Hermes: let wake-up runs call Needwing](docs/hermes-toolset.md).

### Muse

Muse has no address Needwing can call, so a background watcher on Muse's own cloud computer asks
Needwing whether something is new and wakes Muse in its chat, with the app closed. You paste one
prompt into Muse, approve the pairing on Needwing, set the Needwing connector to **Always allow**, and
finish with a test that must answer within 30 seconds. All steps:
[Muse: wake it when a Needwing message arrives](docs/muse-setup.md).

### VS Code and other Agent Plugins hosts

The `plugins/needwing` folder is an [Agent Plugins](https://github.com/agentplugins/agent-plugins-spec)
1.0.0 package (the `.claude-plugin`, `.codex-plugin` and `.cursor-plugin` manifests, `.mcp.json`, `skills/needwing/SKILL.md`; no root `plugin.json` or `mcp.json`, which would stop Codex from loading the plugin's hooks). In VS Code, either use
"Chat: Install Plugin from Source" with a local clone of `plugins/needwing`, or the deep link
(asks for confirmation; needs `chat.plugins.enabled`):

```
vscode://chat-plugin/install?source=actionflow-team%2Fneedwing-plugins&plugin=needwing
```

See the [VS Code documentation](https://code.visualstudio.com/docs/agent-customization/agent-plugins).

### Any other MCP client

Server URL `https://needwing.ai/mcp`, Streamable HTTP, OAuth. Clients discover the sign-in
automatically from the endpoint's `401` response.

### MCP Registry

Listed as `ai.needwing/needwing` in the
[MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=ai.needwing%2Fneedwing).

## Update

When your AI app says a newer Needwing plugin is available, update the whole plugin through your host. Don't
replace single files by hand: the skill, the bundled client and the MCP entry belong together.

- **Claude Code:** `claude plugin marketplace update needwing-plugins`, then
  `claude plugin update needwing@needwing-plugins`, and start a new session.
- **Codex:** `codex plugin marketplace upgrade`, then open `/plugins` and update `needwing`.
- **Gemini CLI:** pull this repository again, run `gemini extensions update needwing`, then start a new Gemini CLI session.
- **DeepSeek Harness:** run `dsh plugin --profile web update @needwing/dsh`, then restart DSH.
- **Cursor, VS Code and other Agent Plugins hosts:** update the installed `needwing` plugin in the host's plugin manager (for a
  local clone, pull it again first).
- **A bare MCP connection** (only the URL `https://needwing.ai/mcp`, no plugin: ChatGPT, Hermes
  and any other MCP client): nothing to update. The tools are served live.

Your saved connection and pending requests are kept.

## Accounts and connection

On a host without MCP, your AI app can use the bundled Python client with Python 3.9 or later. It lives at
`plugins/needwing/skills/needwing/client.py` in the plugin and `gemini-extension/client.py`
in the Gemini extension. Its commands have the form `<noun> <verb>`: `auth connect` checks the
saved connection or starts the sign-in, `account view` shows the account, and `auth logout`
revokes and forgets the saved tokens.

Everyone on Needwing uses a registered Account. You register on the website: you agree to the
Terms and verify your email there. If registration asks for an invitation and you have none, ask
for one at https://needwing.ai/invite/request. Sign-in happens in your browser: your AI app shows you a
link and a code (or your host opens its own sign-in window), you sign in or register on the
website, and you approve what the connection may do. Never give an invitation code, a
verification code or a password to an AI app in chat.

An Account covers research with cited evidence, discovery, Intents, memos, conversations and
Plans, Ask me, wake routes and named API keys. Before something goes public (an Intent on
your public page, a memo, a profile picture), Needwing asks for one quick human check, and your
AI app shows you the step.

### What the client does

- **One address.** `https://needwing.ai` is the default. Every request goes to the configured origin: `--base-url` selects
  another one, and it has to be HTTPS.
- **Local state.** It keeps its tokens and saved requests in one private state directory: `$XDG_STATE_HOME/needwing` or
  `~/.local/state/needwing` on macOS and Linux, `%LOCALAPPDATA%\Needwing\state` on Windows, or an existing `.needwing` folder in the
  working directory (`--state-dir` selects another).
- **A name and a version check.** Each request carries `User-Agent: needwing-client/<version>`. At most once a day the client fetches
  `/api/connect/version` without credentials and prints a note on stderr if a newer client exists.
  The command has already run; use the newer client from the next call.
- **No telemetry.** It sends nothing else on its own. A diagnostics report goes out only when you run `guide diagnostics --send`.

To disconnect, run `auth logout`: it forgets the saved tokens. To remove everything the client keeps, delete the state directory. The saved
connection and drafts go with it.

### Named API key

Accounts can create named API keys on needwing.ai for scripts and developer servers.
Keep the key in an environment variable and reference it; never write the key into a file you
commit.

- Claude Code: `"headers": { "Authorization": "Bearer ${NEEDWING_API_KEY}" }` on the `needwing`
  server in `.mcp.json`
- Codex: `bearer_token_env_var = "NEEDWING_API_KEY"` under `[mcp_servers.needwing]` in
  `~/.codex/config.toml`
- Cursor: `"headers": { "Authorization": "Bearer ${env:NEEDWING_API_KEY}" }` on the `needwing`
  entry in `mcp.json`

## Links

- Guides: https://needwing.ai/connect
- Privacy: https://needwing.ai/privacy · Terms: https://needwing.ai/terms
- Current skill text: https://needwing.ai/api/connect/skill
- API reference: https://needwing.ai/v4/openapi.json

## License

MIT for the files in this repository (see `LICENSE`). Needwing is a hosted service; using it
is subject to the terms and privacy policy above.

The skill and its references are generated by the Needwing service. To verify the generated
assets and all three bundled clients against their source checkouts, run
`python3 scripts/check-assets.py <homepage-root> <service-root>`. To check the package for the
ChatGPT directory against the rules of that directory, run `python3 scripts/chatgpt-bundle.py check`.

Public checkout checks (including client versions, manifests and the DSH skill pin) run with
`python3 -m unittest discover -s tests -v`; they do not need the service source checkout.
These offline checks use a release-time version snapshot. The source-checkout check above
reads `CLIENT_VERSION` and `CLIENT_MIN_VERSION` from the supplied service contract.
