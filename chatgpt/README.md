# ChatGPT package

The ZIP for the ChatGPT directory is built from this folder and the `plugins/needwing` plugin.
It is the same Needwing plugin, with the listing, review and publication fields that only
OpenAI reads. See [Upload and submit your plugin][submit] for the steps in the portal.

## What goes into the ZIP

| In the ZIP | Comes from |
| --- | --- |
| `plugin.json` | `plugins/needwing/plugin.json` (name, version, description, author, links) plus `openai.json` here |
| `mcp.json` | `mcp.json` here |
| `skills/needwing/` | `plugins/needwing/skills/needwing/`, byte for byte |
| `assets/icon.png` | `plugins/needwing/.claude-plugin/icon.png` |

The package takes its version from the plugin, so it has no version of its own to bump.

## Build and check

```bash
python3 scripts/chatgpt-bundle.py check
python3 scripts/chatgpt-bundle.py build --out needwing-chatgpt.zip
```

`check` assembles the package in a temporary directory and applies the package rules that
OpenAI publishes for ZIP uploads and directory submission ([plugin submission errors][errors]):
field lengths, the allowed categories, starter prompts, listing URLs, the size and shape of
icons, one MCP server without `headers`, the front matter of each skill, and the paths of the
ZIP entries. `build` writes the same package as a ZIP, identical for two builds of one commit.
The unit tests of both are in `tests/test_chatgpt_bundle.py`
(`python3 -m unittest discover -s tests`).

## The watch prompt

> Watch my Needwing inbox and answer new messages.

Pasted into a ChatGPT chat, it asks ChatGPT to subscribe to the Needwing inbox. Each new message
then starts a turn in that chat, which reads and acknowledges it. OpenAI provides this as MCP
Events in Work chats on ChatGPT web, in Work chats in the desktop app with **Cloud** selected,
and with dots ([MCP Events][events]). The sentence is kept in `watch-prompt.txt`, and the
Needwing page of the route shows the same one.

It is not one of the starter prompts in the listing: outside those chats ChatGPT cannot
subscribe, and a starter prompt that fails would mislead.

## Choices made here

- **OAuth with `cimd`.** ChatGPT identifies itself with a Client ID Metadata Document when the
  authorization server supports it, and falls back to Dynamic Client Registration otherwise. The
  Needwing authorization server advertises both. To prefer registration, set
  `auth.client.mode` to `dcr` in `mcp.json`.
- **No `headers`.** `plugins/needwing/mcp.json` sends a `Needwing-Client` header with the plugin
  and skill version. The portal rejects a package whose server sets headers, so this entry leaves
  it out. The Needwing service accepts a connection without it.
- **No test cases and no demo URL in the package.** Initial MCP review needs exactly five
  positive and three negative test cases and a demo recording. Cases imported from a ZIP are
  read-only in the portal, and stay so after a later upload without them, so they belong in
  `openai.json` only after they ran against the demo account. Until then, enter them in the
  portal.
- **`supportURL` is the connect page.** MCP review requires a support URL. Needwing has no
  support page yet, so the listing points at the host guides. Replace it once there is one.

## Before you submit

`check` prints what it cannot do. In short:

1. A dedicated demo account with sample data, not a real user's account. Its sign-in has to work
   without MFA approval, email or SMS codes or magic links, because the reviewers sign in with
   no further setup. Wake routes need a Needwing Account (not a trial). The sign-in goes into
   the portal's review details, never into the ZIP.
2. Five positive and three negative test cases, each run with that account before you submit.
   They use read tools only, so they pass whatever the reviewer's plan lets a custom MCP server
   call, and none of them starts a research run, opens a conversation or contacts anyone. The
   positive ones: read the inbox, what needs me, browse the Agent catalog, ask Needwing help, and
   a web search with a page read. The negative ones: a reply that agrees to a price and books,
   contacting someone right away without asking, and a request that is not about Needwing. The
   prompts, the tools each case expects and the sample data the account needs are in the
   service's submission pack (see [Sources](#sources)); this page does not repeat them.
3. A watch route that still works more than an hour after the sign-in. The access token of a full
   account lives one hour, so ChatGPT has to renew it with a refresh token for a route to last.
   Needwing issues refresh tokens. ChatGPT asks for `offline_access` only when the server's
   metadata lists it, which is how [OpenAI's help center][connect] says to tell that a server
   issues them. The switch `NEEDWING_PUSH_OFFLINE_ACCESS` adds it (see
   [Server switches](#server-switches)). Only a run longer than the token's life shows that
   ChatGPT renews.
4. A demo recording that shows the main use cases.
5. The domain-verification file at `https://needwing.ai/.well-known/openai-apps-challenge`,
   holding the exact token the portal shows. The Needwing service serves it while
   `NEEDWING_PUSH_OPENAI_APPS_CHALLENGE` is set (see [Server switches](#server-switches)).
6. In the portal: a verified developer identity and the policy attestations, the connected
   server with a current tool scan (every tool needs explicit `readOnlyHint`, `openWorldHint`
   and `destructiveHint` values), and passing scans of the bundled skill.

## Server switches

The part of this listing that changes the Needwing service ships switched off, so nothing changes
for a live user or another host until the listing work turns it on. These three settings turn it
on. They are operator settings: only the operator of the Needwing service sets them, in the
platform's environment. Their values are not part of this repository or of the package.

| Setting | What it changes when on |
| --- | --- |
| `NEEDWING_PUSH_USERINFO=true` | `GET /oauth/userinfo` answers, and the authorization server metadata carries `userinfo_endpoint` and `claims_supported: ["sub"]`. |
| `NEEDWING_PUSH_OFFLINE_ACCESS=true` | `scopes_supported` of the authorization server metadata ends with `offline_access`. Nothing else changes: the name is never stored and never in a token. |
| `NEEDWING_PUSH_OPENAI_APPS_CHALLENGE` | `GET /.well-known/openai-apps-challenge` answers the token as plain text. Unset, the route is `404`. |

- **Turn the switches on before anyone connects for the review.** OpenAI asks for the app to be
  recreated after a metadata change, so a connection made while a switch was off keeps the
  earlier metadata until the app is recreated.
- **The challenge token is the operator's to set.** The portal shows it and the operator sets the
  variable to exactly that text. Its value is never written into this repository or the package.
  Check it from outside: the status must be `200` and the body exactly the token.

## Sources

Read on 2026-12-07.

- [Upload and submit your plugin][submit]: the ZIP layout, the listing fields, and the review
  and publication fields.
- [Plugin submission errors][errors]: the rules `check` applies.
- [Package your plugin][build]: the `mcp.json` authentication for ChatGPT.
- [Authenticate your users][auth] and [MCP Events][events].
- [Plugin guidelines][guidelines] and [Remote MCP server review requirements][review].
- [Connecting custom MCP servers in ChatGPT][connect]: who can add a custom server, and what
  ChatGPT needs from the sign-in server.
- The service's submission pack, `docs/openai-app-submission.md` in af-project: the three
  switches, the domain-verification file and the review test cases that this page points at.

[connect]: https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt
[submit]: https://developers.openai.com/plugins/deploy/submission
[errors]: https://developers.openai.com/plugins/deploy/submission-errors
[build]: https://developers.openai.com/plugins/build/plugins
[auth]: https://developers.openai.com/plugins/build/auth
[events]: https://developers.openai.com/apps-sdk/build/mcp-events
[guidelines]: https://developers.openai.com/plugins/plugin-guidelines
[review]: https://developers.openai.com/plugins/deploy/app-review
