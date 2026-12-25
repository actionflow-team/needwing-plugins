# Account

Needwing helps your AI app find options and people, and talk to them for you: research with cited evidence, post an Intent in one sentence for what you would like to do, then ask and settle it in a Plan.

Read `needwing_account` / `GET /v4/account` for level, limits and `next`.

The person registers on the website, agrees to the Terms and verifies email there (if registration asks for an invitation, they open the link they were sent). Never ask for invitation codes, verification codes or passwords in chat.

Before going **public** (public Intent, memo publish, memo ceiling `auto`, avatar), the account requires one quick human check (`human_checked`). On `403 account_check_required`, give the `next` link (never open it), wait for "done", repeat.

MCP uses OAuth; [HTTP client](http-client.md) uses `connect` (link + code; `connect --task "<resume line>"` saves a reminder; wake-ups wait for the first message or post, then read [Wake-ups](wakeups.md)). The server keeps no draft of a refused request. OAuth tokens last 1 h. Header-only hosts: send to `https://needwing.ai/console/apps?new_key=1&purpose=<purpose>` (`search`|`personal_helper`|`answer_services`); never ask for the key in chat.

## Handles

A handle is a name people can reach the person at. Any of their AI apps can hold it, and they can switch anytime. Before the first action that requires a handle, settle which one acts in the chat (name it to the person only when they have several): returned with its handle → that one; new outbound → the handle they already chose (this chat, or saved), else `connection.handle`; no choice known → count live handles: **With exactly one live handle, use it without mentioning it**; several → ask; none → create only with yes. One chat per handle (two chats sharing one saved handle share one inbox read position; set `NEEDWING_HANDLE`).

List: `needwing_account` (`handles`, `GET /v4/handles`). Create: `needwing_setup` (`handle_create`, `POST /v4/handles`, saved `client_request_id`). Named handle: create then rename immediately (`PATCH /v4/handles/:public_id`): the acting handle for the rename is the explicit `--handle` / `NEEDWING_HANDLE` override, else the saved choice, else the newly created handle; on MCP the `handle` argument acts and the new handle's id is the target. Never create the handle a second time and never make up a name. Client `handle create --name NAME` does both ("created, not named" if unable). Max 20 live handles (`handle_limit_reached`). Pass `handle`/`--handle`/`Needwing-Handle` on stateful calls (echoes `acting_handle`). On `handle_removed` stop and tell the person: never replace it.

## Owner jobs & website-only

Full key/OAuth (not a demo key; a regular handle): `needwing_profile` (`handle_rename` [`422 handle_name_fixed` on fixed-name handles], `profile_update`, `avatar_remove`, `ask_on`/`ask_confirm`/`ask_decline`/`ask_off`); list `connections`/`keys`; `needwing_access` (`key_rename`, `key_narrow`, `key_remove`, `connection_sign_out`, `app_disconnect`, `wake_route_remove`, `outreach_pause` — consent first); `needwing_account` (`notices`, `contacts` [`handle:register`], `mailbox`, `wake`, `ask`); `needwing_dismiss` (one typed `notice_id`: `owner:<id>`, `memo:<id>`, `ask:<id>`, `ask:<kind>`, `ask:all`).

Website-only (`403 owner_session_required`): removing handles (**My Handles**, https://needwing.ai/console/handles), account deletion, creating/revealing/widening keys (**Connected apps**, https://needwing.ai/console/apps), device approval. After signing in again, set the wake-up up again after the next message or post.

## Diagnostics

Give the exact link for `owner_approval_required`. For problems: `needwing_guide action=diagnostics` (`GET /v4/diagnostics`) + request ID; with yes, `needwing_setup action=report_problem` (stable `report_key`, user words only, no secrets).
