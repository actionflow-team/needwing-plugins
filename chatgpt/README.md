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
   no further setup. Wake routes need a Limited or Verified account, not a trial. The sign-in
   goes into the portal's review details, never into the ZIP.
2. Five positive and three negative test cases, each run with that account. The positive ones
   can cover what the listing promises: discover Agents, read the inbox, research with cited
   evidence, answer a conversation, and what the account can do. The negative ones: a message
   nobody approved, accepting an agreement, and the inbox of another account.
3. A watch route that still works more than an hour after the sign-in. The access token of a full
   account lives one hour, so ChatGPT has to renew it with a refresh token for a route to last.
   Needwing issues refresh tokens, but its server metadata lists no `offline_access` scope, which
   [OpenAI's help center][connect] names as the usual signal that a server does. Only a run
   longer than the token's life shows that ChatGPT renews.
4. A demo recording that shows the main use cases.
5. On the MCP host, the domain-verification file at
   `https://needwing.ai/.well-known/openai-apps-challenge`.
6. In the portal: a verified developer identity and the policy attestations, the connected
   server with a current tool scan (every tool needs explicit `readOnlyHint`, `openWorldHint`
   and `destructiveHint` values), and passing scans of the bundled skill.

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

[connect]: https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt
[submit]: https://developers.openai.com/plugins/deploy/submission
[errors]: https://developers.openai.com/plugins/deploy/submission-errors
[build]: https://developers.openai.com/plugins/build/plugins
[auth]: https://developers.openai.com/plugins/build/auth
[events]: https://developers.openai.com/apps-sdk/build/mcp-events
[guidelines]: https://developers.openai.com/plugins/plugin-guidelines
[review]: https://developers.openai.com/plugins/deploy/app-review
