# @needwing/mesh: developer notes

The end-user guide is [README.md](README.md). These notes cover the internals. Needwing Mesh starts a turn in the host when a message arrives for one of the paired handles (internally the pairing is still a "receiver": that is the server API field).
`src/adapter.ts` is the interface every host adapter implements (shared with the core and the other adapters; change it only
through the coordinator). `src/adapters/codex.ts` is the Codex adapter, `src/adapters/antigravity.ts` the Antigravity one.

## CLI (`needwing-mesh`)

```bash
needwing-mesh pair [--name <device name>] [--host codex|antigravity] [--thread <id>] [--origin <url>]
needwing-mesh run
needwing-mesh status [--json]
needwing-mesh unpair
```

- `pair` runs the RFC 8628 device flow with `kind=watch` (prints the code and URL; the owner approves and picks the handles), detects
  and picks a host (Codex first, then Antigravity, unless `--host`), chooses the thread to wake, then stores the config. Pairing again
  keeps the same name (`--id NAME` sets it; the server API calls it `receiver`, and `--receiver` still works as an alias). It warns when the pairing reuses an existing thread (`--thread`, or a re-pair of the same host).
- `run` calls `adapter.detect()` first, then keeps one watch long poll for all paired handles. On a changed count it asks to reserve with a
  fresh idempotency key; on `grant` it calls `adapter.wake` at once, with a signal that aborts on shutdown and at the server's 30 s ring deadline (counted from when the reserve was asked, since the server counts from the offer). `hold` waits
  `retry_after_seconds` (plus jitter) and asks again with a new key; a dropped reserve answer is retried with the same key. `paused`
  and `already_handled` wait for the next change. Only the wake id reaches the host (R1/R16).
- `status` prints the stored config with the key shown as `stored`. `unpair` deletes the local config (the key is not revoked on the
  server; the owner revokes the device in the app).

Config: `$XDG_CONFIG_HOME/needwing/mesh.json` (else `~/.config/needwing/mesh.json`, override with `NEEDWING_MESH_CONFIG`; the preview name
`NEEDWING_RECEIVER_CONFIG` is still read), mode 0600 in a 0700 directory; a file readable by group or others is refused. The key is
never logged or printed. Migration: when the default `mesh.json` is missing and the preview's `receiver.json` exists, `loadConfig(path,
legacy)` applies the same checks to it, writes it to `mesh.json` (0600, directory tightened to 0700) and only then removes the old file;
`unpair` removes either. With an explicit path from the environment there is no fallback.

Host policy: Codex gets `approveTools` limited to `needwing_inbox`, `needwing_inbox_ack`, `needwing_send` (no server-wide approval);
Antigravity gets the same tools as its only permitted ones.

Workspace folders moved from `~/.needwing/receiver/` to `~/.needwing/mesh/{codex,antigravity}-workspace`. The Antigravity cwd gate stays
as it was (a session is used only if the host reports its cwd as the current workspace). Instead, a session stored from the preview is
recognised by its cwd being the old folder: migration forgets the Antigravity session id (`thread.id` is `""`, valid for Antigravity only),
and at startup `run` calls the adapter's `replaceLegacySession` (also for a non-empty id whose cwd is the old folder), which creates a
fresh session in the new folder; `run` saves it and logs one line. A stored Codex thread keeps its own cwd and is untouched.

Robustness: network errors back off exponentially with jitter (cap 30 s). Watch gaps stay under the server's 15 s lease limit. Repeated
`failed` wakes (a crash loop) stop the lease for a cooldown (10 s growing to 5 min) so the server can fail over, then `detect()` is
probed before resuming; `thread_gone` and `policy_refused` stop `run`. SIGINT/SIGTERM shut down cleanly (`adapter.close()`).

Exit codes: 0 ok · 1 failed · 2 usage · 3 fenced out (a newer pairing exists: pair again) · 4 watch key revoked (pair again) ·
5 host unavailable · 6 host config problem.

## Codex adapter

One long-lived `codex app-server` child (JSON-RPC over stdio). `wake()` is `thread/resume`, then `turn/steer` when a turn the adapter
started is still running, else `turn/start` with the content-free wake prompt. It resolves when the turn is accepted, not when it ends.
Needs codex-cli >= 0.172.0 (the version the protocol was verified against).

### Unattended policy (R16)

| Where | Setting | Value |
| --- | --- | --- |
| every `turn/start` | `approvalPolicy` | `"never"` |
| every `turn/start` | `approvalsReviewer` | `"user"` (never the auto-review sub-agent) |
| every `turn/start` | `sandboxPolicy` | `{ "type": "readOnly", "networkAccess": false }` |
| `thread/start`, `thread/resume` | `approvalPolicy`, `approvalsReviewer`, `sandbox` | `"never"`, `"user"`, `"read-only"`; the echoed effective policy must equal this or the wake is `failed/policy_refused` |
| child launch (`-c`) | `approval_policy`, `sandbox_mode` | `"never"`, `"read-only"` |
| child launch (`-c`) | `features.shell_tool`, `features.view_image`, `features.multi_agent` | `false`: **no shell** (`exec_command`, `write_stdin`), no file viewer, no sub-agents. Only MCP tools remain. `config/read` must echo `shell_tool: false` at startup or the wake is `failed/policy_refused` |
| child launch (`-c`) | `mcp_servers.needwing.default_tools_approval_mode` | `"approve"`; with `approveTools`, `"prompt"` for the server plus `approve` per listed tool, so a wider default in the user's config cannot approve the rest |
| child process | `cwd`, environment | an empty 0700 directory (`workspaceDir`, default `~/.needwing/mesh/codex-workspace`; preview builds used `~/.needwing/receiver/`), also the cwd of every NEW thread; `NEEDWING_*` variables removed from the environment |

`approvalPolicy: "never"` plus a read-only sandbox is not enough for MCP tools: Codex auto-approves an MCP prompt only when the tool's
`approval_mode` is `approve`, or the policy is `never` and the sandbox can write the whole disk. Needwing Mesh does not loosen the
sandbox; it approves the Needwing MCP server's tools by config on its own child process only, and never edits `~/.codex/config.toml`.

**Why no shell.** A read-only sandbox still lets a shell read the whole disk (`~/.ssh`, `~/.aws`) while a Needwing tool is auto-approved, so a
prompt-injected message could read a secret and send it out with `needwing_send`. `features.shell_tool = false` is the vendor's own switch:
`add_shell_tools` in openai/codex `codex-rs/core/src/tools/spec_plan.rs` registers no shell tool when the feature is off (stable, default
on; listed by `codex features list`). `test/codex.live.test.mjs` proves it against the real binary and a local mock model, with a user config
that tries to turn the shell back on. Not covered: tools of OTHER MCP servers the user configured (they stay at Codex's own approval mode,
which under `never` + read-only cancels the call unless the user's config approves them) and the hosted `web_search` tool (it cannot read the disk).

Every request the host sends the client (approvals, elicitations, user input) is refused, because nobody is there to answer it.

### Known protocol gaps

- No "user is typing" signal. The adapter queues when a turn it did not start is running, or the thread waits on approval or input
  (`thread/status/changed`). That only covers activity inside its own app-server child; a user in another Codex process on the same
  thread is invisible, and two processes appending to one rollout is not protected by the host.
- `turn/steer` accepts no policy override, so the adapter only steers turns it started itself.
- `turn/start`'s response does not echo the effective policy; it is verified at `thread/start` / `thread/resume` only.
- Errors are all `-32600` with free text; "thread gone" and "policy refused" are recognised by message.
- Stable `readOnly` has no read scope: the turn can read the whole disk the child can read, which is why the shell is switched off. A named permission profile exists only
  behind `experimentalApi` and cannot be combined with `sandboxPolicy`.

## Develop

```bash
npm ci --ignore-scripts
npm run typecheck
npm test            # builds, then runs the fake app-server tests
```

Live smoke tests (skipped by default): `NEEDWING_MESH_LIVE_CODEX=1 node --test test/codex.live.test.mjs` runs a real
handshake with a throwaway `CODEX_HOME`, and one wake against a local mock model API (no account) that checks the tools the model is offered. Adding `NEEDWING_MESH_LIVE_CODEX_TURN=1` also delivers one real wake,
which starts a real Codex turn on the signed-in account.
