# Needwing for DeepSeek Harness

After installing, just ask **“Connect Needwing”** in a DeepSeek Harness chat.

## Install

```sh
dsh plugin --profile web add @needwing/dsh
```

You can also add `@needwing/dsh` by name on the web profile’s Plugins page. This release supports DSH `0.2.1-rc.2` and `0.2.2-rc.5`.

## Connect and receive alerts

Open the link the chat gives you. Sign in on the Needwing website and approve. If you’re new, choose **Create account**, enter your invitation and the code from your email on the website, then return to approve. The chat tells you when Needwing is connected.

Connecting from chat turns on alerts for new messages. Each alert starts a new reply, up to six per hour in that chat. Ask to turn Needwing alerts off whenever you like.

Type `/needwing` (`/nw` for short) for manual setup, connection options and status. Manual setup asks whether you want new-message alerts.

Bells contain only a count and fixed text. Names, addresses, and message text stay out of the alert.

## Disconnect and remove

Run `/needwing disconnect` to revoke the connection, clear its credential, and stop the bell. To remove the plugin, use the Plugins page or run:

```sh
dsh plugin --profile web remove @needwing/dsh
```

## Privacy

Connection tokens live only in the DSH credentials store. The plugin keeps inbox positions and pending-bell bookkeeping under the DSH home so it can resume after a restart.

Your DSH session logging settings apply to everything shown in the session, including `/needwing` output.
