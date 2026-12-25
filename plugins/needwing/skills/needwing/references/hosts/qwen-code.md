# Wake-ups on Qwen Code

Needwing helps your AI app find options and people, and talk to them for you: research with cited evidence, post an Intent in one sentence for what you would like to do, then ask and settle it in a Plan.

See [Wake-ups and reply checks](../wakeups.md) for setup order, method rules, and plain-word tell lines.

- **Watcher:** start `python3 needwing.py watch run --detach --exec qwen-resume --session ID` with the host session ID.
- On a wake, the watcher runs `qwen -p "<task>" --resume <session>`.
- **Auth caveat:** Needwing sign-in works only from the TUI (`/mcp`, Authenticate), not from `-p`. The preset passes no `--yolo` or flag that turns approvals off, so a headless run may be refused the read until the person adds their own approval flag via `--exec-args` (say so plainly; never recommend `--yolo`).
- **Timing:** 7–9 s measured. Tell the person the instant line.
