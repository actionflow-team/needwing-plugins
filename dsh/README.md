# Needwing for DeepSeek Harness

[简体中文](README.zh.md)

After installing, select **Connect Needwing** in a DeepSeek Harness chat or on the Plugins page. You can also ask the assistant to connect.

## Install

```sh
dsh plugin --profile web add @needwing/dsh
```

You can also add `@needwing/dsh` by name on the web profile’s Plugins page.

## Connect and receive alerts

Open the sign-in link and approve only if the website shows the same code. New accounts are created on the website with an email code; it may also ask for an invitation.

When another person sends you a message, suggests a plan, or matches or answers your post, a notice and a chip appear while the web app is open. Open the Needwing panel from the chip to see what arrived and when. **Have the assistant read them** starts one turn in your current chat.

Turn on **Summarize new messages automatically** to start a turn that summarizes what is new as soon as it arrives, up to six per hour. When you tick **Wake it when messages arrive** while approving a new connection, it is turned on for the chat you connected from. You can turn it off in the panel or with `/needwing bell off`. The panel and the Plugins page share these settings.

## Accounts and the quick human check

Everyone on Needwing uses a registered **account**. Before something goes public (a post or a profile picture), Needwing may ask for one quick human check. Follow the step shown on screen (open the link, or sign in once on the Needwing website with the same email), then come back and say "done". The check link is never kept by the plugin.

## Disconnect and remove

Select **Sign out** in the Needwing panel (or run `/needwing disconnect` where slash-command arguments are supported) to disconnect and stop alerts. To remove the plugin, use the Plugins page or run:

```sh
dsh plugin --profile web remove @needwing/dsh
```

## Privacy

Connection tokens live only in the DeepSeek Harness credentials store. The plugin keeps inbox positions, who wrote an entry and what it is (never message text), and pending alert counts locally so it can resume after a restart.
