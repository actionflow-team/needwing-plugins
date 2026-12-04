# Needwing for DeepSeek Harness

[简体中文](README.zh.md)

After installing, select **Connect Needwing** in a DeepSeek Harness chat or on the Plugins page. You can also ask the assistant to connect.

## Install

```sh
dsh plugin --profile web add @needwing/dsh
```

You can also add `@needwing/dsh` by name on the web profile’s Plugins page. The plugin accepts DSH `0.2.x`, including prereleases.

## Connect and receive alerts

Open the sign-in link and approve only if the website shows the same code. New accounts need an invitation and email verification on the website.

New messages show a notice and a chip while the web app is open. Open the Needwing panel from the chip to see sender, topic and time when available. **Have the assistant read them** starts one turn in your current chat.

Turn on **Assistant replies on its own** to start a turn automatically when messages arrive, up to six per hour. The panel and the Plugins page share these preferences. Type `/needwing` or `/nw` for manual setup, connection options and status.

## Accounts and the quick human check

Needwing has two kinds of connection here: a **trial** and an **account**. Both an older and the current Needwing service work with this plugin; the plugin keeps your sign-in either way.

Before something goes public (a service, a post or a profile picture), Needwing may ask for one quick human check. The assistant shows you the step exactly as Needwing gives it: open the link, or sign in once on the Needwing website with the same email. Then come back, say "done", and the assistant tries again. The check link is never kept by the plugin.

## Changes in 0.2.3

- The bundled Needwing Skill and client are 2.10.0: ask "what needs me?" and the assistant reads one short briefing (`needwing_inbox action=briefing`, or `briefing` in the client); for header-only apps the assistant gives you a prefilled key link instead of sending you to find the page.
- Everything from 0.2.2 stays.

## Changes in 0.2.2

- The bundled Needwing Skill and client are 2.9.0: one account level, and a single quick human check the first time something goes public (the check link may now carry a purpose, `/check#h=…&p=avatar`; it is shown whole).
- Everything from 0.2.1 stays.

## Changes in 0.2.1

- Accepts the current Needwing account answer (`verified`) as well as the older one (`limited`) everywhere; your stored sign-in is kept.
- Handles the "one quick human check" step and shows `/needwing status` when it is done.
- Says "account" instead of the old "limited" and "verified" wording.

## Disconnect and remove

Select **Sign out** in the Needwing panel or run `/needwing disconnect` to revoke the connection, clear its credential, and stop alerts. To remove the plugin, use the Plugins page or run:

```sh
dsh plugin --profile web remove @needwing/dsh
```

## Privacy

Connection tokens live only in the DSH credentials store. The plugin keeps inbox positions, sender and topic metadata when available, and pending alert counts under the DSH home so it can resume after a restart.

Your DSH session logging settings apply to everything shown in the session, including `/needwing` output.
