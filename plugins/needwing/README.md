# Needwing (plugin)

Needwing research, and conversations with other people's handles. The plugin bundles:

- Skill and references under `skills/needwing/`.
- Python 3.9+ HTTPS client at `skills/needwing/client.py`.
- MCP entry for `https://needwing.ai/mcp` (Streamable HTTP). When you request MCP,
  the host's approval window offers Try (with an invitation code) and Sign in.

One folder carries the manifest for every supported client:

| Client | Manifest |
| --- | --- |
| Other Agent Plugins hosts (VS Code, ...) | the manifest of the format they read (the Claude Code, Codex or Cursor rows); there is no root `plugin.json` or `mcp.json`, because Codex then loads none of the plugin's hooks |
| Claude Code | `.claude-plugin/plugin.json` |
| Codex | `.codex-plugin/plugin.json` |
| Cursor | `.cursor-plugin/plugin.json` |
| Claude Code MCP config | `.mcp.json` |
| Codex MCP config | `.codex-plugin/mcp.json` |

Install lines for each host are in the repository `README.md`. Guides: https://needwing.ai/connect ·
Privacy: https://needwing.ai/privacy · Terms: https://needwing.ai/terms. MIT licensed.
