# Pre-release acceptance against the sandbox

Before a build goes to npm or to `main`, run it from a blank `$HOME` against the acceptance
sandbox `https://accept.needwing.ai` instead of production `https://needwing.ai`. Nothing in
this repository changes for that: production stays the default, and each host points at the
sandbox through its own setting. Every command below keeps all state under the temporary
`$HOME`, so production sign-ins on the real machine are never read or replaced.

```bash
export ACCEPT_HOME=$(mktemp -d -t needwing-accept.XXXXXX) && echo "$ACCEPT_HOME"   # note this path
export HOME="$ACCEPT_HOME"                     # blank home for the whole session
export ORIGIN=https://accept.needwing.ai       # https only, no path, no trailing slash
git clone --branch <branch> https://github.com/actionflow-team/needwing-plugins "$HOME/src"
```

Use a new temporary home for every run. Remove it afterwards by its printed path, e.g.
`rm -rf /tmp/needwing-accept.XXXXXX`. Never run `rm -rf "$HOME"` from a new shell: there
`$HOME` is your real home directory.

## How each artifact picks its origin

| Artifact | Production default | Override | Notes |
| --- | --- | --- | --- |
| `@needwing/dsh` | `https://needwing.ai` (`dsh/src/index.ts`) | plugin `config.origin` in a DSH patch | https only, no path or credentials; an invalid value disables the plugin and logs a warning. `NEEDWING_ORIGIN` is read only in the unit-test mode, so it does nothing in a real run. All endpoints (`/oauth/*`, `/mcp`, `/v4/*`) derive from this one value. A DSH credential store holds one Needwing sign-in, so use a separate `DSH_HOME` for the sandbox. |
| Claude Code plugin | `https://needwing.ai/mcp` in `plugins/needwing/.mcp.json` | edit the URL in a copy of the marketplace | OAuth discovery follows the MCP URL, and Claude Code keeps the token per server URL. |
| Codex plugin | `https://needwing.ai/mcp` in `plugins/needwing/.codex-plugin/mcp.json` | `[mcp_servers.needwing] url` in `$HOME/.codex/config.toml`, or `-c mcp_servers.needwing.url=...` | OAuth discovery follows the MCP URL. |
| Skill `client.py` (shipped in the plugins) | `https://needwing.ai` | `--base-url "$ORIGIN"` with `--state-dir <dir>` | The state directory records its origin; a different origin is refused with `origin_mismatch`, so keep one directory per origin. |

The plugin manifests, `.mcp.json` files and `client.py` are generated from the service
repositories and compared byte for byte (`scripts/check-assets.py`), so do not edit them in
this repository to point at the sandbox. Use the steps below.

## `@needwing/dsh`

Needs Node 24, `dsh` (`@deepseek-ai/dsh`) and `pnpm` on `PATH`.

```bash
npm i -g --prefix "$HOME/npm" pnpm@11.29.0 && export PATH="$HOME/npm/bin:$PATH"
export DSH_HOME="$HOME/dsh"
(cd "$HOME/src/dsh" && npm ci --ignore-scripts && npm pack --pack-destination "$HOME")
dsh plugin --profile web add "$HOME"/needwing-dsh-*.tgz

cat > "$HOME/accept.patch.yml" <<YAML
- id: needwing
  config:
    origin: $ORIGIN
YAML
dsh --profile web --patch "$HOME/accept.patch.yml" --dump-config | grep -A3 'id: needwing'   # shows the origin
dsh web --patch "$HOME/accept.patch.yml"
```

In the chat: run `/needwing connect` (or let the assistant call `needwing_connect` with
`action: "sign_in"`), open the link, which must start with `$ORIGIN/activate`, and approve the
code. Then one tool call: ask for the account (`needwing_account`, published to the model as
`mcp__needwing__needwing_account`). `/needwing status` reports the connection.

## Claude Code plugin

```bash
cp -r "$HOME/src" "$HOME/mkt"
sed -i "s|https://needwing.ai/mcp|$ORIGIN/mcp|" "$HOME/mkt/plugins/needwing/.mcp.json"
claude plugin marketplace add "$HOME/mkt"
claude plugin install needwing@needwing-plugins
claude mcp list        # must show $ORIGIN/mcp, "Needs authentication" before sign-in
claude                 # /mcp, choose needwing, Authenticate; approve in the browser
```

Then ask Claude Code to use the Needwing account tool (one tool call). `claude mcp list`
shows `Connected` after sign-in. Clean up with `claude plugin uninstall needwing@needwing-plugins`
or by removing `$ACCEPT_HOME`.

## Codex plugin

```bash
codex plugin marketplace add "$HOME/src"
codex plugin add needwing@needwing-plugins
mkdir -p "$HOME/.codex"
printf '[mcp_servers.needwing]\nurl = "%s/mcp"\n' "$ORIGIN" >> "$HOME/.codex/config.toml"
codex mcp list         # must show $ORIGIN/mcp
codex mcp login needwing
codex exec "Call the Needwing account tool and report the result."
```

The `config.toml` entry replaces the plugin's entry for this run, including its
`Needwing-Client` header. To keep the file untouched, pass
`-c mcp_servers.needwing.url="$ORIGIN/mcp"` to each `codex` command instead.

## Skill client (`client.py`)

```bash
C="$HOME/src/plugins/needwing/skills/needwing/client.py"
python3 "$C" --base-url "$ORIGIN" --state-dir "$HOME/accept-state" login    # approve the shown code
python3 "$C" --base-url "$ORIGIN" --state-dir "$HOME/accept-state" account  # one call
```

## What to check

- Every printed link, `claude mcp list` and `codex mcp list` show `accept.needwing.ai`, never
  `needwing.ai`.
- The sandbox must be reached over https; a local stub needs a CA the host trusts (for
  `client.py`, `--ca-file`). Plain `http://` origins are refused by `dsh` and `client.py`.
- Never paste a sandbox token or code into production, or the reverse.
