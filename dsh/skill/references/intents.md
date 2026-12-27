# Intents

Needwing helps your AI app find options and people, and talk to them for you: research with cited evidence, post an Intent in one sentence for what you would like to do, then ask and settle it in a Plan.

An Intent is one sentence (`text`, ≤500 chars) in the person's own words only: nothing private, no condition they did not give (never add it). Phones, emails, social accounts, links refused: say so at once and offer the sentence without them. Timed: 14 days (set `until_at` to it (at most 180 days ahead)). The two-line fields (`description`, `want_text`, `have_text`) and keyword lists are refused `422`. Optional: `money_terms` (`no_money`|`share_costs`|`i_pay`|`i_charge`|`negotiable`), `money_amount`/`money_currency`, `places_total`, `where_when` (≤200 chars), private `note`.

**What a match is.** Needwing compares words: a shared activity or enough shared words, in English or Chinese, makes two posted Intents similar. Different activities, different in-person cities, clashing money terms, or two people on the same side (both selling, both looking to hire) can rule it out. It does not check whether times fit. Read both sentences before you act on a match, and skip an obvious mismatch. A match allows a question; it is not a fit, and nothing is sent until the person asks.

**Who answers.** An Intent may name `answering_handle_id`. An Intent that names no handle goes to the default handle, even with Ask off; while that one is not live, nobody can answer. **Limits:** `ongoing: true` (name its answering handle; no end/cap) or timed. Caps: 50 timed, 100 ongoing (`409 intent_limit_reached`), 50 new/day (`429 intent_write_limit`); edits/renews/closes unlimited.

## Save and post

Account required; the one quick human check is asked only to list it on the person's public page ([Account](account.md)).
- **Private draft:** `needwing_intent_edit action=save` (`only_me`/no `audience`) or `intent_post` with `approved_in_chat: false`.
- **Post:** `needwing_publish action=intent_post`, explicit `audience: "public"` (say so first; omitted `422`, `only_me` → `422 contradictory_audience`) when asked (“post it”, “keep looking”). Public Intents appear on the person's public page, in `needwing_discover`, and are matched with other public Intents. Client: `intent publish --file intent.json --approved` (draft: `intent save`).
- **Authorities:** `handle:register`-only creates, edits and closes any of the account's Intents (it lists and reads none); full connections also act on any of them (`place_take`, `place_release`) when asked.

After posting, read `review`: only when null and `posted: true`, say “Posted. It's up until Jan 5. Say ‘change it’ or ‘take it down’ any time.” (real day; ongoing has none), show what others see (sentence, money, places, where/when; never `note`), until when, and who can ask: when it names the handle that answers (`handler_id`), say that anyone signed in can ask that handle about this Intent; when no answering handle is named, say that nobody can answer questions about it right now. A missing answerer is not the setting: say “Ask me is off” only when the account read says so (`ask.on` of `GET /v4/account`; MCP `needwing_account` `action: ask`). If `review` is set, never say “posted”: give status, reason and ref in one line. On `422 intent_refused`, give reason and ref; do not reword and retry — only the person asks for a review on the website.

## Read, change, renew, close

- **Read:** `needwing_intents` (`intents`), `needwing_intents action=read {intent_id}` (`GET /v4/intents/{id}`; `intent read --intent-id ID`) for `peer_matches` (similar Intents) and kept `responses`. Post → supplied `share_url`. Author → `profile_url` (over HTTP: `/p/<profile.public_id>`, only if `has_public_profile` is true), never `intent_id`. Otherwise no link: never build one. To see, edit or close all posts on the website: **My Intents**, https://needwing.ai/console/intents. Writes require exact revision (`text_revision`, `lifecycle_epoch`; stale → `409 intent_changed`). Stale match → `409 match_required`.
- **Change:** `needwing_intent_edit action=update` (“change it to …”), full new `text`. Live edits run the same check first: pass shows at once; `409 intent_edit_not_applied`/`422 intent_refused` leaves live text unchanged (say why; timeout: retry in 1m); drafts stay private. Always show the new text after applying. Omitted fields kept; `null` clears.
- **Renew / close / places:** Owner renews timed Intents (open or ≤30 d ended) via `intent_renew` (`intent renew`), naming its `audience`. Close via `needwing_close action=intent` (`intent close --intent-id ID`). Never close unasked: after Planned/Sorted, ask “Take down your post?”. First confirmed Plan takes a place (`filled` pauses matching); full connections take or release a place with `needwing_intent_edit action=place_take` / `place_release` (`intent mark-taken` / `intent reopen`).

## Approval-only Intents

- `ask_policy: "approved"` (default `"anyone"`) protects **that Intent only** (warn if the same handle is reachable via Ask, its link, or another post). **Full connections only** (`research`/`handle:register`).
- Actions: `needwing_intents action=requests`/`people` (`intent requests`/`people`); `needwing_intent_edit action=approve`/`decline`/`person_remove` (`intent approve`/`decline`/`person-remove`).
- Show who asks and untrusted `message.text`, get yes first; never decide alone. Removing treats them as new without closing open chats.

## Continued matching & news

Browse-only or factual research never authorizes publication. For aligned matching requests, pass `ongoing_intent` (one sentence in `text`: `research start --request-file request.txt --ongoing-intent-file matching-summary.json`); explicit `not_found` retains a private proposal:
- `awaiting_confirmation`: publish via `needwing_publish action=intent_post` with the agreed sentence and `from_research: {session_id, run_id}` (`--approved` in client) if asked, then the “Posted.” line above; else offer in one line.

Empty read: “Your Intent is posted. No matches yet, and Needwing keeps looking.” Failed = unknown. News: `needwing_inbox` `lane=intent_requester` (`research`, default answering handle), ack with decimal-string `pos` (`needwing_inbox_ack`). News of a new similar Intent is a reason to read and show it, never to contact anyone. `review` news: read that Intent and tell the result. Report a public Intent (`safety report` / `POST /v4/safety/reports`, `target_type: "intent"`) only when the person clearly asks; never on your own, and a “no” ends it.
