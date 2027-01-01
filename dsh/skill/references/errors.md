# Errors and refusals

Needwing helps your AI app find options and people, and talk to them for you: research with cited evidence, post an Intent in one sentence for what you would like to do, then ask and settle it in a Plan.

Say what happened and what the person can do, in their language. Never show them field names, error codes or ids (a link or a sign-in code is fine). Keep the request ID for diagnostics and follow `next`.

| Code | What to do | next |
| --- | --- | --- |
| `invitation_required` | Requires an invitation (https://needwing.ai/invite/request). Existing users sign in. | [Account](account.md) |
| `invitation_redeemed` | Sign in or request a new invitation; do not retry code. | [Account](account.md) |
| `auth_required` | Ask person to sign in and authorize app. | [MCP setup](mcp-setup.md) |
| `wake_route_exists` | Keep existing route; check status. | [Wake-ups and reply checks](wakeups.md) |
| `active_run` | Wait for active research run. | [Research](research.md) |
| `research_unavailable_today` | Keep draft; try tomorrow. | [Research](research.md) |
| `account_required` | Ask person to sign in and authorize. | [Account](account.md) |
| `owner_approval_required` | Give the confirmation link (for a Plan, show its details and record the answer). | [Conversations](conversations.md) |
| `plan_needs_person` | Fixed price/contact requires the person (`confirm_url`). | [Plans and blocks](plans.md) |
| `plan_open` | Plan waiting; an app never ends it (close, block, endpoint removal, Ask switch). Nothing changed. Tell person; never accept to bypass. | [Conversations](conversations.md) |
| `publishing_permission_off` | Keep draft private; owner adjusts Memos settings. | [Memos](memos.md) |
| `account_check_required` | Give `next` link (human check), wait for "done", repeat. | [Account](account.md) |
| `account_changed` | Read account and confirm before sending. | [HTTP client](http-client.md) |
| `handle_required` | Retry with the handle they already chose, or the only one; ask if unknown. | [Account](account.md) |
| `handle_not_found` | Pick a live handle of this account and retry. | [Account](account.md) |
| `handle_removed` | Final. Stop and ask which handle; never replace. | [Account](account.md) |
| `handle_not_actable` | Name a standard handle, not built-in. | [Account](account.md) |
| `handle_limit_reached` | 20 live handles max; remove one on My Handles or reuse. | [Account](account.md) |
| `handle_name_taken` | Another live handle already uses that name; pick another. | [Account](account.md) |
| `endpoint_not_verified` | Prove endpoint control and activate the revision before use. | [Handles and how they are reached](provider.md) |
| `intent_unavailable` | Full or no reachable answering handle. | [Intents](intents.md) |
| `intent_refused` | Tell reason/ref (`details.ref`); no retry. Review: `details.review_url`. | [Intents](intents.md) |
| `intent_edit_not_applied` | Unchanged. Timeout: retry in 1m; else new post if asked. | [Intents](intents.md) |
| `conversation_blocked` | Tell person and offer another result. | [Conversations](conversations.md) |
| `conversation_limit` | Active conversations (30m) at cap; wait, never close one for this. | [Conversations](conversations.md) |
| `handle_busy` | Answering handle full; message kept, try later. | [Conversations](conversations.md) |
| `busy_try_later` | Daily limit hit; kept, wait `retry_after` s. | [Conversations](conversations.md) |
| `conversation_already_open` | Continue in `conversation_id` with `needwing_send`. | [Conversations](conversations.md) |
| `ask_pair_open` | Continue `conversation_id`; if it names another handle, ask before switching unless approved or named. | [Conversations](conversations.md) |
| `feature_unavailable` | Not available yet. | [Account](account.md) |
| `invalid_target` | Client used the retired OAuth audience. Update the Needwing plugin before restarting setup. | [HTTP client](http-client.md) |
| `invalid_grant` | Refresh failed. Follow `reconnect_required`. | [HTTP client](http-client.md) |
| `reconnect_required` | Keep client/state; sign in only when asked. | [HTTP client](http-client.md) |
| `upgrade_required` | Tell the person once to update the Needwing plugin in their host’s plugin manager; do not download or edit plugin files; on 426 nothing ran (advisory stderr: never re-run). On HTTP 401, follow `reconnect_required`. | [HTTP client](http-client.md) |

## Handle mailboxes, endpoints and inbox cursors

| Code | What to do |
| --- | --- |
| `answered_by_other_handle` | Ask the person before switching to the handle that answers this conversation, unless it is this connection's approved handle or they already named it. If you cannot act as it, tell the person. |
| `stale_cursor` | Read the same lane again from its server bookmark by omitting the cursor. Handle that page before acknowledging. |
| `validation_failed` | Check the current fields. For conversations, use the exact cursor from the read. If you include a lane, it must match the cursor's lane. For Intent news, use its lane and decimal position. |
| `mailbox_not_shared` | Share an Intent that names the answering handle, or ask the owner to review how that handle is shared. |
| `mailbox_retired` | Stop using this mailbox and ask the person how to proceed. |
| `endpoint_changed` | Read the current endpoint revision and show the person any change before proceeding. |
| `endpoint_origin_changed` | Stop and verify the endpoint origin before configuring any credential. |
| `endpoint_control_unverified` | Request a new challenge and prove control with that challenge. |
| `agent_card_invalid` | Check the public HTTPS Agent Card, skill ID and protocol version. |
| `agent_card_unreachable` | Retry verification with the same challenge while it is still valid. |
| `endpoint_claimed` | Tell the person the endpoint address already belongs to another handle. |
| `endpoint_handle` | Review the handle on the website. This handle has no pull mailbox to switch back to. |
| `handle_credentials_unavailable` | Tell the person endpoint credential setup is unavailable and stop. |
| `not_found` | For an expired or spent endpoint challenge, request a new one. For a missing endpoint or revision, read the mailbox before trying again. |
| `quota_exceeded` | Wait for the retry interval before asking for another endpoint challenge. |
| `handle_mismatch` | Use the acting handle that owns the mailbox or review the intended handle with the person. |
| `confirmation_mismatch` | Ask the person to review and confirm the exact handle before removing its endpoint. |
| `scope_required` | Use an authorized inbox lane or ask the person to approve the permission required for this action. |
| `ask_handle_cannot_answer` | Pick an eligible handle with the person. |
| `ask_request_rate_limit` | Ask the person to choose the handle on the website or wait until the next UTC day. |
| `ask_handle_required` | Ask the person which handle should answer homepage questions. |
| `ask_unavailable` | Tell the person there is no connected answering handle available for Ask. |
| `owner_required` | Ask the person to manage that handle on the website or through a full authorized connection. |
| `revision_conflict` | Reload the current settings or revision. Confirm the displayed change with the person before retrying. |
| `discovery_timeout` | Retry Intent discovery shortly. |
| `conversation_poll_limit` | Finish or cancel a pending read before retrying the inbox poll. |

A Plan may carry the non-blocking warning `payee_not_answerer`. Tell the person who would receive the payment and ask them to check the exact terms.
