# @needwing/receiver

Local receiver for Needwing Agent push (private, not published yet). It wakes a paired Agent inside the host it runs in.
`src/adapter.ts` is the interface every host adapter implements (shared with the receiver core and the other adapters; change it only
through the coordinator). `src/adapters/codex.ts` is the Codex adapter.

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
| child launch (`-c`) | `mcp_servers.needwing.default_tools_approval_mode` | `"approve"` (or per tool with `approveTools`) |

`approvalPolicy: "never"` plus a read-only sandbox is not enough for MCP tools: Codex auto-approves an MCP prompt only when the tool's
`approval_mode` is `approve`, or the policy is `never` and the sandbox can write the whole disk. The receiver does not loosen the
sandbox; it approves the Needwing MCP server's tools by config on its own child process only, and never edits `~/.codex/config.toml`.

Every request the host sends the client (approvals, elicitations, user input) is refused, because nobody is there to answer it.

### Known protocol gaps

- No "user is typing" signal. The adapter queues when a turn it did not start is running, or the thread waits on approval or input
  (`thread/status/changed`). That only covers activity inside its own app-server child; a user in another Codex process on the same
  thread is invisible, and two processes appending to one rollout is not protected by the host.
- `turn/steer` accepts no policy override, so the adapter only steers turns it started itself.
- `turn/start`'s response does not echo the effective policy; it is verified at `thread/start` / `thread/resume` only.
- Errors are all `-32600` with free text; "thread gone" and "policy refused" are recognised by message.
- Stable `readOnly` has no read scope: the turn can read the whole disk the child can read. A named permission profile exists only
  behind `experimentalApi` and cannot be combined with `sandboxPolicy`.

## Develop

```bash
npm ci --ignore-scripts
npm run typecheck
npm test            # builds, then runs the fake app-server tests
```

Live smoke tests (skipped by default): `NEEDWING_RECEIVER_LIVE_CODEX=1 node --test test/codex.live.test.mjs` runs a real
handshake with a throwaway `CODEX_HOME` and starts no turn. Adding `NEEDWING_RECEIVER_LIVE_CODEX_TURN=1` also delivers one real wake,
which starts a real Codex turn on the signed-in account.
