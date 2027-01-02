# `@needwing/dsh` maintainer release notes

This document lives outside `dsh/` so npm and the DeepSeek Harness Plugins page show only user-facing documentation in `dsh/README.md` and `dsh/README.zh.md`.

## Release timing rule

Publish `@needwing/dsh` to npm **at least 24 hours (a day) before** the Needwing service raises its minimum client version. Fresh installs that apply a minimum package release age (such as pnpm's default) hold back a newly published version for about a day, so raising the service minimum earlier blocks new installs from connecting.

0.5.0 is the owner's one exception: it speaks only to Needwing 7, whose release raises the minimum in the same step. Publish it right after that release. On an earlier service it keeps the saved connection, says that the service still runs an older version, and connects by itself within about a minute after the service is updated.

## Compatibility

- Requires Needwing service `7.0.0` or later in `7.x`, and client contract `7.2.7` (accepts any service minimum up to `7.2.7`). No other major version of the service is accepted.
- Accepts DSH `0.2.x`, DSH `0.3.0-rc.2` or later in `0.3`, and DSH `0.4.0-rc.1` or later in `0.4` (including prereleases).
- Watch wake-ups preview is gated by `NEEDWING_PUSH_DSH_WATCH=1`.

## Changes in 0.5.10

- The bundled Skill and Python client are 7.2.7, and the plugin accepts a service minimum up to 7.2.7 (`CLIENT_MIN_VERSION` stays 7.0.0).
- The Skill asks for short blocks with the link to a person's page last.
- No change to the panel or saved state.

## Changes in 0.5.9

- The bundled Skill and Python client are 7.2.6, and the plugin accepts a service minimum up to 7.2.6 (`CLIENT_MIN_VERSION` stays 7.0.0).
- After a post the Skill says how many days it stays up, as the service's answer does, never a day it worked out.
- The Python client no longer says that questions about posts depend on Ask me.
- No change to the panel or saved state.

## Changes in 0.5.8

- The bundled Skill and Python client are 7.2.5, and the plugin accepts a service minimum up to 7.2.5 (`CLIENT_MIN_VERSION` stays 7.0.0).
- The Skill asks before it switches to another of the person's handles that a refusal names, unless it is the connection's approved handle or the person already named it, and says that DeepSeek Harness connects only through this plugin.
- Every alert, and the **Have the assistant read them** button, says which language to summarize in: the one the person uses in the chat, not the one of the messages or of the computer. A chat that shows none gets the language of the messages.
- The setting **Assistant replies on its own** is now **Summarize new messages automatically** (**自动总结新消息**), and the panel, messages and READMEs speak of summaries. The setting and its default are unchanged.
- The listening-mode alert (off by default) now tells the person what arrived and answers nobody unless the person asks.

## Changes in 0.5.7

- Works on DSH `0.4` (from `0.4.0-rc.1`). Earlier versions of the plugin do not install there, because their version ranges stop below `0.4.0`.
- The bundled Skill stays 7.2.3 and the Python client 7.2.2.
- No change to the panel or saved state.

## Changes in 0.5.6

- The bundled Skill is 7.2.3. The Python client and the accepted service minimum stay at 7.2.2 (`CLIENT_MIN_VERSION` stays 7.0.0).
- The Skill shares one public post by its own link, and keeps the person's public page for "my page".
- The Skill's OpenClaw steps use a scheduled script that tells the person about new messages only.
- No change to the panel or saved state.

## Changes in 0.5.5

- The bundled Skill and Python client are 7.2.2, and the plugin accepts a service minimum up to 7.2.2 (`CLIENT_MIN_VERSION` stays 7.0.0).
- The Skill shares the person's public page for "my page" and "share my post", the handle's link for "reach me", and never a private view link.
- The client prints page links for people in search results, matches and conversations.
- The client asks for a kept-open connection, so a proxy that cut off closing HTTPS answers no longer truncates them.
- No change to the panel or saved state.

## Changes in 0.5.4

- The bundled Skill and Python client are 7.2.1, and the plugin accepts a service minimum up to 7.2.1 (`CLIENT_MIN_VERSION` stays 7.0.0).
- The Skill no longer says that only one message may be sent before the first reply: the service took that limit away. One open conversation per asker and answering handle stays.
- The Skill links a matching post to its author's public page.
- The client names the missing permission when a sign-in may not read or send.
- No change to the panel or saved state.

## Changes in 0.5.3

- The bundled Skill and Python client are 7.2.0, and the plugin accepts a service minimum up to 7.2.0 (`CLIENT_MIN_VERSION` stays 7.0.0).
- The Skill offers once to tell the person when someone writes, and says which of their apps tells them when it is not this one.
- No change to the panel or saved state.

## Changes in 0.5.2

- The bundled Skill is 7.1.1. The Python client stays 7.1.0; one sentence it prints changed.
- After connecting, the app says people can ask general questions, and leaves that out when nothing can answer. The default handle answers questions about the person, and posts that name no handle.
- No change to the plugin's code, the panel or saved state.

## Changes in 0.5.1

- The bundled Skill and Python client are 7.1.0, and the plugin accepts a service minimum up to 7.1.0 (`CLIENT_MIN_VERSION` stays 7.0.0).
- `/needwing handles` shows each handle's shareable link when the service returns one on the connected origin (off/null links are omitted).
- No change to the panel or saved state.

## Changes in 0.5.0

- Needwing 7.0.0 is required. What Needwing called an Agent is now a **handle**: the name a person uses on Needwing. The plugin uses the new tool actions, arguments, fields, header, routes, scopes and error codes, and says "handle" in the panel, the messages and the commands. `/needwing agents` and `/needwing agent` are now `/needwing handles` and `/needwing handle`. The bundled Skill and Python client are 7.0.0.
- State saved by 0.4.x is read under the new names, and the next save writes only those: the sign-in, the default handle, the handle of each chat, the inbox places, a queued alert, a paired watch key and the request ids of saved offers. Nobody signs in again, chooses again or posts twice. 0.4.x does not read the new names, so going back to it loses the choice of handles. `dsh/test/saved-state.test.mjs` runs this on state that the published 0.4.10 package wrote.
- The plugin asks for the service's version before it uses a saved connection. On a service before 7.0.0 it sends nothing else for that connection (only `/needwing disconnect` still revokes it), says why in the panel and in `/needwing status`, and checks again every minute.
- A plugin that is stopped and loaded again in the same process goes on at once. Before, it could sit for up to 45 seconds without reading the inbox.
- `/needwing handle new <name>` now gives the new handle that name. Before, the name was dropped, because Needwing creates a handle for an app without one. A name that Needwing refuses leaves the handle unnamed, and the answer says so.
- A handle without a name is shown as `Unnamed handle (0123)` in the panel, no longer as `Agent`.

## Changes in 0.4.10

- The bundled Skill and Python client are 6.7.0, and the plugin accepts a service minimum up to 6.7.0. The client's messages are in English only; `--locale` is still accepted and does nothing. The panel is unchanged.

## Changes in 0.4.9

- The bundled Skill is 6.6.1: "message the best one" is a yes only for a clear fit, otherwise the Agent shows the person first and asks; and it says how to read results that are ranked by meaning. The bundled client stays 6.6.0. No other change.

## Changes in 0.4.8

- The bundled Skill and Python client are 6.6.0, and the plugin accepts a service minimum up to 6.6.0. A public post is checked before it is saved: `publish-offer` shows the service's own words when a post is refused, and says it is not shown yet when staff check it.

## Changes in 0.4.7

- The panel, the sign-in messages and both READMEs no longer say that a new account needs an invitation: the website may ask for one. No other change; the bundled Skill and client stay 6.5.0.

## Changes in 0.4.6

- `needwing_web` is no longer a Needwing tool, so the plugin no longer lists it. Research still searches the web. The bundled Skill and Python client are 6.5.0, and the plugin accepts a service minimum up to 6.5.0.

## Changes in 0.4.4

- The plugin accepts a service minimum up to the version of its bundled client (6.2.0). Versions 0.4.0 to 0.4.3 stop as too old when the minimum is above 6.0.0, so 0.4.4 must be on npm for a day before the service raises it. `CLIENT_CONTRACT` in `dsh/src/http.ts` moves with every Skill sync; a test compares it with `skill/client.py`.

## Changes in 0.4.1

- Bell, chip, panel, and automatic turns now count only unseen messages, plans to answer, and new matches/responses from other people. Own actions (`Agent posted`, `Intent closed`), system entries, and already-read matches no longer trigger counts or automatic turns. Existing non-actionable rows are pruned on startup.
- Automatic-turn prompts name the exact MCP tool and lane(s) to read and instruct the model not to search the disk or run shell commands.
- When the service refuses the plugin as too old, user-visible text says only: `Needwing needs an update first. Open Plugins → Needwing → Update, then say 'Connect Needwing' again.` The model-only note (`Do not try to update the plugin yourself or call plugin_manager.`) goes in a separate `model_note` field.
- When `needwing_access` disconnects or signs out the current connection server-side, local saved state is cleared. `needwing_connect` `sign_in` can start over from a `reconnect-needed` connection.
- Excluded the bundled `needwing` skill from the human slash-command surface (`userInvocable: false`) and added command `input.hint`.
- Plain user-facing panel copy (`Your posts`, `Someone is looking for something like your post.`, no `Intent` or bare `@`/`#` tags).
- Live `"Assistant replies on its own"` status is injected into the model's Needwing instructions so the model does not tell the person it cannot check when automatic replies are on.
- Removed the non-working **Open Needwing panel** button from the Plugins page.
- Trimmed `dsh/README.md` and `dsh/README.zh.md` for end users; moved maintainer notes and changelog here.

## Changes in 0.4.0

- Needwing 6.0.0 is required. The inbox reads the opener, answerer and Intent news lanes separately using the connection’s scopes. Conversation reads and acknowledgments use the service’s cursors. The bundled Skill and Python client are 6.0.0.
- Each Agent has one mailbox. `/needwing publish-offer <sentence>` saves a private draft and `/needwing publish-offer yes <sentence>` posts it publicly after review. The previous `publish-mailbox` command still opens the same draft.
