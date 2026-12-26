"""Public release checks: no service checkout, credentials or network required."""
import ast
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
# Offline snapshot for this release, not a live compatibility check. Update it
# from the public release contract when preparing a release; check-assets.py
# reads the current version contract from a supplied service source checkout.
RELEASE = "7.2.0"
SKILL_VERSION = "7.2.0"
MIN_CLIENT = "7.0.0"
# The client the service serves with this release (its CLIENT_VERSION at the sync). The service
# has versioned the client on its own since 2.14.0; the plugin release moves only with the
# service's PLUGIN_VERSION.
CLIENT = "7.2.0"
SKILL = "plugins/needwing/skills/needwing"
CLIENTS = (f"{SKILL}/client.py", "gemini-extension/client.py", "dsh/skill/client.py")
MANIFESTS = (
    "server.json", "gemini-extension/gemini-extension.json", "chatgpt/plugin-source.json",
    "plugins/needwing/.claude-plugin/plugin.json", "plugins/needwing/.codex-plugin/plugin.json",
    "plugins/needwing/.cursor-plugin/plugin.json",
)


def read_json(path):
    return json.loads((ROOT / path).read_text(encoding="utf-8"))


def version(value):
    if not re.fullmatch(r"\d+\.\d+\.\d+", value):
        raise ValueError(f"Not a release version: {value!r}")
    return tuple(map(int, value.split(".")))


class TestBundledClients(unittest.TestCase):
    def test_every_client_is_current_supported_and_identical(self):
        source = (ROOT / CLIENTS[0]).read_bytes()
        for path in CLIENTS:
            with self.subTest(client=path):
                content = (ROOT / path).read_bytes()
                self.assertEqual(content, source, "Bundled Python clients must be byte-identical")
                # Parse the module without importing it or touching client state.
                tree = ast.parse(content, filename=path)
                values = [ast.literal_eval(node.value) for node in tree.body
                          if isinstance(node, ast.Assign)
                          and any(isinstance(target, ast.Name) and target.id == "CLIENT_VERSION"
                                  for target in node.targets)]
                self.assertEqual(len(values), 1, "Exactly one CLIENT_VERSION must be declared")
                self.assertGreaterEqual(version(values[0]), version(MIN_CLIENT))
                self.assertEqual(values[0], CLIENT)


class TestReleaseMetadata(unittest.TestCase):
    def test_manifests_bundles_and_marketplace_match_the_release(self):
        for path in MANIFESTS:
            with self.subTest(manifest=path):
                self.assertEqual(read_json(path)["version"], RELEASE)
        for path in (f"{SKILL}/plugin-bundle.json", "gemini-extension/plugin-bundle.json",
                     "dsh/skill/plugin-bundle.json"):
            with self.subTest(bundle=path):
                self.assertEqual(read_json(path), {"plugin": RELEASE, "skill": SKILL_VERSION})
        claude = read_json(".claude-plugin/marketplace.json")
        codex = read_json(".agents/plugins/marketplace.json")
        self.assertEqual(claude["name"], codex["name"])
        self.assertEqual(claude["plugins"][0]["version"], RELEASE)

    def test_codex_bundle_has_no_root_manifest(self):
        # Codex reads a root plugin.json or mcp.json in the plugin folder and then loads none of the
        # plugin's hooks; each host has its own manifest folder instead.
        for name in ("plugin.json", "mcp.json"):
            with self.subTest(name=name):
                self.assertFalse((ROOT / "plugins/needwing" / name).exists())
        self.assertTrue((ROOT / "plugins/needwing/.claude-plugin/hooks.json").is_file())
        self.assertTrue((ROOT / "plugins/needwing/.codex-plugin/hooks.json").is_file())

    def test_mcp_client_headers_report_the_release(self):
        for path, headers in (("plugins/needwing/.mcp.json", "headers"),
                              ("chatgpt/mcp-source.json", "headers"),
                              ("plugins/needwing/.codex-plugin/mcp.json", "http_headers")):
            with self.subTest(manifest=path):
                server = read_json(path)["mcpServers"]["needwing"]
                self.assertEqual(server[headers]["Needwing-Client"],
                                 f"plugin/{RELEASE}; skill={SKILL_VERSION}")

    def test_gemini_references_use_the_shipped_skill_version(self):
        guide = (ROOT / "gemini-extension/GEMINI.md").read_text(encoding="utf-8")
        versions = re.findall(r"https://needwing.ai/api/connect/skill/(\d+\.\d+\.\d+)/", guide)
        self.assertTrue(versions)
        self.assertEqual(set(versions), {SKILL_VERSION})

    def test_error_reference_uses_the_current_handle_and_inbox_codes(self):
        reference = (ROOT / SKILL / "references/errors.md").read_text(encoding="utf-8")
        codes = set(re.findall(r"^\| `(\w+)` \|", reference, re.MULTILINE))
        self.assertTrue({"handle_busy", "answered_by_other_handle", "plan_open", "stale_cursor",
                         "upgrade_required", "endpoint_not_verified", "mailbox_not_shared"} <= codes)
        self.assertTrue({"service_busy", "provider_served_by_other_agent", "agent_has_card"}.isdisjoint(codes))
        # Since 7.0.0 a handle error starts with `handle_`; only the A2A Agent Card keeps its name.
        self.assertEqual({code for code in codes if "agent" in code}, {"agent_card_invalid", "agent_card_unreachable"})

    def test_dsh_package_and_lockfile_versions_match(self):
        package = read_json("dsh/package.json")
        lock = read_json("dsh/package-lock.json")
        self.assertEqual(package["version"], lock["version"])
        self.assertEqual(package["version"], lock["packages"][""]["version"])

    def test_dsh_pin_and_every_copied_skill_file_match(self):
        source = ROOT / SKILL
        dest = ROOT / "dsh/skill"
        files = sorted(path.relative_to(source).as_posix() for path in source.rglob("*")
                       if path.is_file() and "__pycache__" not in path.parts)
        copied = sorted(path.relative_to(dest).as_posix() for path in dest.rglob("*")
                        if path.is_file() and path.name != "pin.json"
                        and "__pycache__" not in path.parts)
        self.assertEqual(copied, files)
        digest = hashlib.sha256()
        for file in files:
            with self.subTest(file=file):
                content = (source / file).read_bytes()
                self.assertEqual((dest / file).read_bytes(), content)
                digest.update(file.encode())
                digest.update(b"\0")
                digest.update(content)
                digest.update(b"\0")
        self.assertEqual(read_json("dsh/skill/pin.json"), {
            "source": SKILL, "plugin": RELEASE, "skill": SKILL_VERSION,
            "sha256": digest.hexdigest(), "files": files,
        })


class TestSourceVersionContract(unittest.TestCase):
    def check_source_contract(self, minimum):
        # Minimal matching assets isolate the source-version check. No live
        # endpoint or private service checkout is used by these regressions.
        with tempfile.TemporaryDirectory(prefix="needwing-assets-") as temp:
            homepage = Path(temp) / "homepage"
            service = Path(temp) / "service"
            served = homepage / "apps/portal/public/api/connect/client.py"
            served.parent.mkdir(parents=True)
            served.write_bytes((ROOT / CLIENTS[0]).read_bytes())
            generated = service / "deploy/generated/connect/plugins/needwing/.claude-plugin/plugin.json"
            generated.parent.mkdir(parents=True)
            generated.write_bytes((ROOT / "plugins/needwing/.claude-plugin/plugin.json").read_bytes())
            contract = service / "packages/contracts/src/client-version.ts"
            contract.parent.mkdir(parents=True)
            contract.write_text(
                f'export const CLIENT_VERSION = "{CLIENT}";\n'
                f'export const CLIENT_MIN_VERSION = "{minimum}";\n'
                f'export const PLUGIN_VERSION = "{RELEASE}";\n', encoding="utf-8")
            return subprocess.run(
                [sys.executable, str(ROOT / "scripts/check-assets.py"), str(homepage), str(service)],
                capture_output=True, text=True, check=False)

    def test_matching_source_contract_passes(self):
        result = self.check_source_contract(CLIENT)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_source_minimum_above_the_release_is_rejected(self):
        minimum = f"{version(RELEASE)[0] + 1}.0.0"
        result = self.check_source_contract(minimum)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Service CLIENT_VERSION is below CLIENT_MIN_VERSION", result.stderr)


if __name__ == "__main__":
    unittest.main()
