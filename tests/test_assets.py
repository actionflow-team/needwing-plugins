"""Public release checks: no service checkout, credentials or network required."""
import ast
import hashlib
import json
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]
# The release being synced and the production minimum it must support. Update
# these from the public release contract when intentionally preparing a release.
RELEASE = "2.12.0"
MIN_CLIENT = "2.11.0"
SKILL = "plugins/needwing/skills/needwing"
CLIENTS = (f"{SKILL}/client.py", "gemini-extension/client.py", "dsh/skill/client.py")
MANIFESTS = (
    "server.json", "gemini-extension/gemini-extension.json", "plugins/needwing/plugin.json",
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
                self.assertEqual(values[0], RELEASE)


class TestReleaseMetadata(unittest.TestCase):
    def test_manifests_bundles_and_marketplace_match_the_release(self):
        for path in MANIFESTS:
            with self.subTest(manifest=path):
                self.assertEqual(read_json(path)["version"], RELEASE)
        for path in (f"{SKILL}/plugin-bundle.json", "gemini-extension/plugin-bundle.json",
                     "dsh/skill/plugin-bundle.json"):
            with self.subTest(bundle=path):
                self.assertEqual(read_json(path), {"plugin": RELEASE, "skill": RELEASE})
        claude = read_json(".claude-plugin/marketplace.json")
        codex = read_json(".agents/plugins/marketplace.json")
        self.assertEqual(claude["name"], codex["name"])
        self.assertEqual(claude["plugins"][0]["version"], RELEASE)

    def test_mcp_client_headers_report_the_release(self):
        for path, headers in (("plugins/needwing/.mcp.json", "headers"),
                              ("plugins/needwing/.codex-plugin/mcp.json", "http_headers")):
            with self.subTest(manifest=path):
                server = read_json(path)["mcpServers"]["needwing"]
                self.assertEqual(server[headers]["Needwing-Client"],
                                 f"plugin/{RELEASE}; skill={RELEASE}")

    def test_gemini_references_use_the_shipped_skill_version(self):
        guide = (ROOT / "gemini-extension/GEMINI.md").read_text(encoding="utf-8")
        versions = re.findall(r"https://needwing.ai/api/connect/skill/(\d+\.\d+\.\d+)/", guide)
        self.assertTrue(versions)
        self.assertEqual(set(versions), {RELEASE})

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
            "source": SKILL, "plugin": RELEASE, "skill": RELEASE,
            "sha256": digest.hexdigest(), "files": files,
        })


if __name__ == "__main__":
    unittest.main()
