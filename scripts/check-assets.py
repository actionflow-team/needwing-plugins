#!/usr/bin/env python3
"""Verify bundled clients and generated plugin assets against their source checkouts."""
import argparse
import json
from pathlib import Path
import re


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("homepage_root", type=Path)
    parser.add_argument("service_root", type=Path)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]

    served = (args.homepage_root / "apps/portal/public/api/connect/client.py").read_bytes()
    for bundled in ("plugins/needwing/skills/needwing/client.py", "gemini-extension/client.py",
                    "dsh/skill/client.py"):
        if (root / bundled).read_bytes() != served:
            parser.exit(1, f"{bundled} differs from the served client\n")

    generated = args.service_root / "deploy/generated/connect/plugins"
    assets = sorted(path for path in generated.rglob("*") if path.is_file())
    if not assets:
        parser.exit(1, "Generate the service's plugin assets first\n")
    for source in assets:
        relative = source.relative_to(generated)
        bundled = Path("plugins") / relative if relative.parts[0] == "needwing" else relative
        content = (root / bundled).read_bytes()
        if relative.as_posix() == "needwing/skills/needwing/references/errors.md":
            # The public package appends guidance for additional wire errors below the generated table.
            content = content.split(b"\n## Handle mailboxes, endpoints and inbox cursors\n", 1)[0]
        if content != source.read_bytes():
            parser.exit(1, f"{bundled} differs from the generated asset\n")

    versions = (args.service_root / "packages/contracts/src/client-version.ts").read_text(encoding="utf-8")
    current = re.search(r'^export const CLIENT_VERSION = "(\d+\.\d+\.\d+)";$', versions, re.MULTILINE)
    minimum = re.search(r'^export const CLIENT_MIN_VERSION = "(\d+\.\d+\.\d+)";$', versions, re.MULTILINE)
    client = re.search(rb'^CLIENT_VERSION = "(\d+\.\d+\.\d+)"', served, re.MULTILINE)
    if current is None or minimum is None or client is None:
        parser.exit(1, "Could not locate the client version contract\n")
    if client[1].decode() != current[1]:
        parser.exit(1, "Served client version differs from CLIENT_VERSION\n")
    if tuple(map(int, current[1].split("."))) < tuple(map(int, minimum[1].split("."))):
        parser.exit(1, "Service CLIENT_VERSION is below CLIENT_MIN_VERSION\n")
    plugin = re.search(r'^export const PLUGIN_VERSION = "(\d+\.\d+\.\d+)";$', versions, re.MULTILINE)
    if plugin is None:
        parser.exit(1, "Could not locate PLUGIN_VERSION in the service contracts\n")
    claude = json.loads((root / ".claude-plugin/marketplace.json").read_text(encoding="utf-8"))
    codex = json.loads((root / ".agents/plugins/marketplace.json").read_text(encoding="utf-8"))
    if claude["name"] != codex["name"]:
        parser.exit(1, "Claude and Codex use different marketplace names\n")
    if claude["plugins"][0]["version"] != plugin[1]:
        parser.exit(1, "Marketplace version differs from PLUGIN_VERSION\n")
    for manifest_path in (
        "server.json",
        "gemini-extension/gemini-extension.json",
        "chatgpt/plugin-source.json",
        "plugins/needwing/.claude-plugin/plugin.json",
        "plugins/needwing/.codex-plugin/plugin.json",
        "plugins/needwing/.cursor-plugin/plugin.json",
    ):
        manifest = json.loads((root / manifest_path).read_text(encoding="utf-8"))
        if manifest.get("version") != plugin[1]:
            parser.exit(1, f"{manifest_path} version differs from PLUGIN_VERSION\n")
    print("Plugin assets match the served client and generated service files.")


if __name__ == "__main__":
    main()
