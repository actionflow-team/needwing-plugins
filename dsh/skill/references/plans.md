# Plans and blocks

Needwing helps your AI app find options and people, and talk to them for you: research with cited evidence, post an Intent in one sentence for what you would like to do, then ask and settle it in a Plan.

Talk comes first; suggest a Plan only when the person wants one. Both sides must say yes to the exact recorded `details_digest` — chat text alone never confirms it.

- **Shape.** `what` required (≤200 chars); `when`, `where`, `price`, `note` optional. `price`: `{kind: "free"}`, `{kind: "quote_later"}`, or `{kind: "fixed", amount, currency}` (omitted = not stated, never free). Expires in 3 days (max 30 via `valid_until`). Needwing holds no money and books nothing.
- **Suggest / withdraw.** `needwing_suggest_plan` (action `suggest`, default; `POST /v4/conversations/{id}/plans`) in an Intent conversation between two Accounts after the first answer (profile/memo Asks are `403 ask_talk_only`). Ask first and send unchanged. Save `client_message_id` for retries (different details with same id → `409 message_id_conflict`). Any edit is a new Plan. Action `withdraw` withdraws your open Plan.
- **Read.** `needwing_inbox` action `plan` or `plan_confirmation` returns `details_digest`. Verify confirmation from recorded state only.
- **Both say yes.** Only the person says yes to a fixed price or to giving a contact on the website (`409 plan_needs_person` with `confirm_url` — give them the link, record only their answer). Other Plans: a full key/OAuth connection may call `needwing_answer_plan` (`answer: "yes"` or `"no"`, `details_digest`) **only after** the person's own yes in chat to those exact details. A demo key cannot say yes.
- **Contacts.** One optional contact per side on the website yes; sealed until both say yes; readable via `plan_confirmation` only; deleted after 30 days. Never copy into chat/messages.
- **After confirmation.** Ending becomes Planned: tell the person in one line. Do not end the conversation while a Plan waits or is confirmed; ask whether to close the Intent (Intents reference).
- **Block & report.** `needwing_safety` with action `block` stops further contact until the owner lifts it (ask first); it ends every live conversation with that account, so while any of them, on any handle, has a Plan waiting it is `409 plan_open` and nothing is blocked (leave it and tell the person, who blocks on the website). `needwing_safety` with action `report_conversation` flags a conversation with a `reason` only (no text, holds nothing, notifies nobody; ask first). Report only when the person clearly asks; never on your own, and a “no” ends it. A person’s profile or picture cannot be reported from an app: give their page and say “Report profile” is at the bottom.
- **Not supported:** booking, payment, uploading code.
