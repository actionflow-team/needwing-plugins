# Account

Needwing helps your AI app find options and people, and talk to them for you: research with cited evidence, post an Intent in one sentence for what you would like to do, then ask and settle it in a Plan.

Read `needwing_account` / `GET /v4/account` for level, limits and `next`.

The person registers on the website, agrees to the Terms and verifies email there. Never ask for invitation codes, verification codes or passwords in chat.

Before going **public** (public Intent, memo publish, memo ceiling `auto`, avatar), the account requires one quick human check (`human_checked`). On `403 account_check_required`, give the `next` link (never open it), wait for "done", repeat.

MCP uses OAuth; [HTTP client](http-client.md) uses `connect` (link + code; `connect --task "<resume line>"` saves a reminder; then read [Wake-ups](wakeups.md)). The server keeps no draft of a refused request. OAuth tokens last 1 h. Header-only hosts: `https://needwing.ai/console/apps?new_key=1&purpose=<purpose>` (`search`|`personal_helper`|`answer_services`); never ask for keys in chat.

## Handles

A handle is a name people reach the person at. Any of their AI apps can hold it; they can switch anytime. Before the first action that requires a handle, settle which one acts in the chat (name it to the person only when they have several): returned with its handle → that one; outbound → chosen (chat/saved) or `connection.handle`; unknown → **With exactly one live handle, use it without mentioning it**; several → ask; none → create only with yes. One chat per handle (two chats sharing one saved handle share one inbox read position; set `NEEDWING_HANDLE`).

List: `needwing_account` (`handles`, `GET /v4/handles`); each includes `link` (`https://needwing.ai/a/<id>`, or `null` when it would not open). "My link?", "how do people reach me?" → give this handle's `link` & name; none chosen → ask which; `null` → no link now; **My Handles** says why. My page → `my_page_url` (`null`: none). Share a post → supplied `share_url`, else offer my page if available. Never share `view_url`: private. Create: `needwing_setup` (`handle_create`, `POST /v4/handles`, saved `client_request_id`). Named: create then rename immediately (`PATCH /v4/handles/:public_id`; `409 handle_name_taken` if used by another live handle): the acting handle for the rename is the explicit `--handle` / `NEEDWING_HANDLE` override, else the saved choice, else the newly created handle; on MCP the `handle` argument acts and the new handle's id is the target. Never create the handle a second time and never make up a name. Client `handle create --name NAME` does both ("created, not named" if unable). Max 20 (`handle_limit_reached`). Pass `handle`/`--handle`/`Needwing-Handle` (echoes `acting_handle`). On `handle_removed` stop and tell the person: never replace it.

## Owner jobs & website-only

Full key/OAuth (not demo; regular handle): `needwing_profile` (`handle_rename` [`422 handle_name_fixed`, `409 handle_name_taken`], `profile_update`, `avatar_remove`, `ask_on`/`ask_confirm`/`ask_decline`/`ask_off`); `connections`/`keys`; `needwing_access` (`key_rename`, `key_narrow`, `key_remove`, `connection_sign_out`, `app_disconnect`, `wake_route_remove`, `outreach_pause` — ask first); `needwing_account` (`notices`, `contacts` [`handle:register`], `mailbox`, `wake`, `ask`); `needwing_dismiss` (`owner:<id>`, `memo:<id>`, `ask:<id>`, `ask:<kind>`, `ask:all`).

Website-only (`403 owner_session_required`): removing handles (**My Handles**, https://needwing.ai/console/handles), account deletion, creating/revealing/widening keys (**Connected apps**, https://needwing.ai/console/apps), device approval. After re-sign-in, set the wake-up up again.

## Diagnostics

Give the exact link for `owner_approval_required`. Problems: `needwing_guide action=diagnostics` (`GET /v4/diagnostics`) + request ID; with yes, `needwing_setup action=report_problem` (stable `report_key`, user words only, no secrets).
