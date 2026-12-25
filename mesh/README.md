# Needwing Mesh is retired

Needwing Mesh was a preview program that woke Codex or Antigravity when a Needwing message arrived. It gets no more updates, and it was
never published on npm. Its last source is at the tag [`mesh-v0.2.0`](https://github.com/actionflow-team/needwing-plugins/tree/mesh-v0.2.0/mesh).

A copy of 0.2.0 that is already installed keeps its pairing, but a later Needwing or host version can stop it. 0.1.0 does not work with
Needwing 7.

## Remove it

1. Stop `needwing-mesh run` (Ctrl-C).
2. Remove this computer in your Needwing account, under [Account & profile](https://needwing.ai/console/account#watch-devices). This is what
   ends its key.
3. Run `needwing-mesh unpair`, then `npm uninstall -g @needwing/mesh`.

## Instead

The Needwing client can watch for messages and wake Claude Code, Codex, OpenClaw, opencode and Qwen. Ask your AI app: "Set up a Needwing
wake-up." In Codex it uses your open chat with that chat's own permissions; Mesh used a separate, restricted chat. There is no wake-up for
Antigravity now.
