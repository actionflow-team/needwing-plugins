"""Tests for scripts/chatgpt-bundle.py: the ChatGPT submission package and the rules it checks.

  python3 -m unittest discover -s tests -v
"""
import copy
import importlib.util
import json
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "chatgpt-bundle.py"
CHATGPT = ROOT / "chatgpt"
WATCH_PROMPT = "Watch my Needwing inbox and answer new messages."

spec = importlib.util.spec_from_file_location("chatgpt_bundle", SCRIPT)
bundle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bundle)


def png(width, height):
    """The smallest byte string the PNG reader accepts for a `width` by `height` image."""
    ihdr = b"IHDR" + struct.pack(">II", width, height) + b"\x08\x06\x00\x00\x00" + 4 * b"\x00"
    # The IEND chunk: zero length, its type, and the fixed CRC of that type.
    iend = 4 * b"\x00" + b"IEND\xaeB`\x82"
    return b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + ihdr + iend


def jpeg(width, height):
    """A JPEG with only a start-of-image marker and one frame header."""
    frame = b"\x08" + struct.pack(">HH", height, width) + 3 * b"\x00"
    return b"\xff\xd8\xff\xc0" + struct.pack(">H", len(frame) + 2) + frame


def webp(width, height):
    """A lossless WebP header for a `width` by `height` canvas."""
    bits = struct.pack("<I", (width - 1) | ((height - 1) << 14))
    return b"RIFF" + struct.pack("<I", 19) + b"WEBPVP8L" + struct.pack("<I", 5) + b"\x2f" + bits


def svg(attributes):
    return f'<svg xmlns="http://www.w3.org/2000/svg" {attributes}></svg>'.encode()


class PackageCase(unittest.TestCase):
    """The real sources, assembled once, and a way to ask a rule for its problems."""
    package = None

    @classmethod
    def setUpClass(cls):
        cls._temp = tempfile.TemporaryDirectory(prefix="chatgpt-bundle-test-")
        cls.package = Path(cls._temp.name) / "package"
        cls.manifest = bundle.assemble(cls.package)
        cls.mcp = json.loads((cls.package / "mcp.json").read_text(encoding="utf-8"))

    @classmethod
    def tearDownClass(cls):
        cls._temp.cleanup()

    def problems(self, check, *args):
        found = []
        check(found, *args)
        return found

    def assertProblem(self, problems, text):
        self.assertTrue(any(text in problem for problem in problems),
                        f"no problem mentions {text!r}; found: {problems}")

    def assertNoProblem(self, problems, text):
        self.assertFalse(any(text in problem for problem in problems),
                         f"a problem mentions {text!r}: {problems}")

    def manifest_problems(self, change):
        """The real manifest's problems after `change` edited a copy of it."""
        manifest = copy.deepcopy(self.manifest)
        change(manifest)
        return self.problems(bundle.check_manifest, manifest, self.package)

    def mcp_problems(self, change):
        mcp = copy.deepcopy(self.mcp)
        change(mcp)
        return self.problems(bundle.check_mcp, mcp, bundle.read_json(bundle.PORTABLE_MCP))


class TestPackage(PackageCase):
    def test_sources_pass_every_rule(self):
        self.assertEqual(bundle.check_package(self.package, self.manifest), [])
        archive = self.package.parent / "package.zip"
        bundle.write_zip(self.package, archive)
        self.assertEqual(bundle.check_archive(archive), [])

    def test_identity_comes_from_the_portable_plugin(self):
        portable = bundle.read_json(bundle.PORTABLE_PLUGIN)
        overlay = bundle.read_json(bundle.OVERLAY)
        self.assertEqual({key: value for key, value in self.manifest.items() if key != "extensions"},
                         {key: value for key, value in portable.items() if key != "extensions"})
        self.assertEqual(self.manifest["extensions"], overlay["extensions"])
        self.assertEqual(self.manifest["name"], "needwing")
        self.assertRegex(self.manifest["version"], r"^\d+\.\d+\.\d+$")

    def test_package_holds_only_what_chatgpt_reads(self):
        self.assertEqual({entry.name for entry in self.package.iterdir()},
                         {"plugin.json", "mcp.json", "assets", "skills"})
        self.assertEqual([path.name for path in (self.package / "assets").iterdir()], ["icon.png"])
        self.assertEqual((self.package / "assets" / "icon.png").read_bytes(), bundle.ICON.read_bytes())
        self.assertEqual((bundle.PLUGIN / ".claude-plugin" / "icon.png").read_bytes(), bundle.ICON.read_bytes())
        self.assertEqual([path.name for path in (self.package / "skills").iterdir()], ["needwing"])
        self.assertFalse((self.package / "skills" / "needwing" / "client.py").exists())
        self.assertEqual((self.package / "skills" / "needwing" / "SKILL.md").read_bytes(),
                         bundle.CHATGPT_SKILL.read_bytes())

    def test_mcp_entry_is_the_plugin_server_as_chatgpt_needs_it(self):
        server = self.mcp["mcpServers"]["needwing"]
        portable = bundle.read_json(bundle.PORTABLE_MCP)["mcpServers"]["needwing"]
        self.assertEqual(server["url"], portable["url"])
        self.assertNotIn("headers", server)
        self.assertEqual(server["extensions"]["com.openai"]["auth"],
                         {"type": "oauth",
                          "authorizationUrl": "https://needwing.ai/oauth/authorize",
                          "tokenUrl": "https://needwing.ai/oauth/token",
                          "client": {"mode": "cimd"},
                          "baseScopes": ["research", "engage", "handle:register", "handle:engage"]})

    def test_shipped_mcp_base_scopes_include_full_handle_and_inbox_scopes(self):
        shipped = bundle.read_json(CHATGPT / "mcp.json")
        auth = shipped["mcpServers"]["needwing"]["extensions"]["com.openai"]["auth"]
        scopes = auth.get("baseScopes")
        self.assertIsInstance(scopes, list)
        self.assertEqual(len(scopes), len(set(scopes)))
        self.assertEqual(set(scopes), {"research", "engage", "handle:register", "handle:engage"})

    def test_watch_prompt_is_one_sentence_the_documents_quote(self):
        stored = (CHATGPT / "watch-prompt.txt").read_text(encoding="utf-8")
        self.assertEqual(stored, WATCH_PROMPT + "\n")
        # The prompt is pasted into a chat, so it meets the limits of a starter prompt.
        self.assertEqual(bundle.unsupported_text(WATCH_PROMPT), None)
        self.assertLessEqual(len(WATCH_PROMPT), 128)
        for document in ("README.md", "chatgpt/README.md", "docs/hermes-toolset.md"):
            with self.subTest(document=document):
                self.assertIn(WATCH_PROMPT, (ROOT / document).read_text(encoding="utf-8"))

    def test_two_builds_are_the_same_bytes(self):
        first, second = self.package.parent / "first.zip", self.package.parent / "second.zip"
        for archive in (first, second):
            bundle.write_zip(self.package, archive)
        self.assertEqual(first.read_bytes(), second.read_bytes())
        with zipfile.ZipFile(first) as archive:
            names = archive.namelist()
            self.assertEqual(names, sorted(names))
            self.assertEqual(len(names), sum(1 for path in self.package.rglob("*") if path.is_file()))
            self.assertIn("plugin.json", names)
            self.assertIn("skills/needwing/SKILL.md", names)

    def test_what_submission_still_needs_is_named(self):
        needed = bundle.still_needed(self.manifest)
        self.assertTrue(any("test cases" in item for item in needed), needed)
        self.assertTrue(any("demo recording" in item for item in needed), needed)
        self.assertTrue(any("domain-verification" in item for item in needed), needed)
        self.assertFalse(any("release notes" in item for item in needed), needed)
        without_notes = copy.deepcopy(self.manifest)
        del without_notes["extensions"]["com.openai"]["publication"]["release_notes"]
        self.assertTrue(any("release notes" in item for item in bundle.still_needed(without_notes)))

    def test_commands(self):
        check = subprocess.run([sys.executable, str(SCRIPT), "check"], capture_output=True, text=True)
        self.assertEqual(check.returncode, 0, check.stderr)
        self.assertIn("chatgpt-bundle: ok needwing", check.stdout)
        self.assertIn("before you submit", check.stdout)
        with tempfile.TemporaryDirectory(prefix="chatgpt-bundle-cli-") as temporary:
            out = Path(temporary) / "nested" / "needwing-chatgpt.zip"
            build = subprocess.run([sys.executable, str(SCRIPT), "build", "--out", str(out)],
                                   capture_output=True, text=True)
            self.assertEqual(build.returncode, 0, build.stderr)
            self.assertEqual(json.loads(zipfile.ZipFile(out).read("plugin.json"))["version"],
                             self.manifest["version"])


class TestManifestRules(PackageCase):
    def test_root_fields(self):
        def edit(manifest):
            manifest.update(name="-needwing", version="2.10", skills="./skills/", skill_count=1)
        problems = self.manifest_problems(edit)
        for text in ("name must start with", "version must be a semantic version",
                     "Agent Plugins 1.0.0 does not define: skill_count, skills"):
            self.assertProblem(problems, text)

    def test_name_and_version_limits(self):
        self.assertProblem(self.manifest_problems(lambda m: m.update(name="n" * 65)), "name is 65 characters")
        self.assertNoProblem(self.manifest_problems(lambda m: m.update(name="n" * 64)), "name is")
        self.assertProblem(self.manifest_problems(lambda m: m.update(version="1.0.0-" + "x" * 60)),
                           "version is 66 characters")

    def test_description_and_author(self):
        def edit(manifest):
            manifest["description"] = "d" * 1025
            manifest["author"]["email"] = 42
        problems = self.manifest_problems(edit)
        self.assertProblem(problems, "description is 1025 characters")
        self.assertProblem(problems, "author.email must be a string")
        self.assertProblem(self.manifest_problems(lambda m: m["author"].update(url="http://needwing.ai")),
                           "author.url must be an HTTPS URL")
        self.assertProblem(self.manifest_problems(lambda m: m["author"].update(handle="@needwing")),
                           "name, email and url only")

    def test_credentials_and_reviewer_instructions_are_never_packaged(self):
        def edit(manifest):
            manifest["extensions"]["com.openai"]["review"]["test_credentials"] = {"login": "demo"}
        self.assertProblem(self.manifest_problems(edit),
                           "plugin.json.extensions.com.openai.review.test_credentials must not be")

    def test_openai_fields(self):
        def edit(manifest):
            manifest["extensions"]["com.openai"]["hooks"] = "./hooks/hooks.json"
            del manifest["extensions"]["com.openai"]["review"]
        self.assertProblem(self.manifest_problems(edit), "cannot be submitted")
        self.assertNoProblem(self.manifest_problems(
            lambda m: m["extensions"]["com.openai"].pop("review")), "review")

    def test_onboarding_skill_must_be_in_the_package(self):
        field = "extensions.com.openai.onboardingSkill"
        self.assertProblem(self.manifest_problems(lambda m: m["extensions"]["com.openai"].update(
            onboardingSkill="./skills/missing/SKILL.md")), field)
        self.assertNoProblem(self.manifest_problems(lambda m: m["extensions"]["com.openai"].update(
            onboardingSkill="./skills/needwing/SKILL.md")), field)

    def test_listing_text_limits(self):
        interface = lambda m: m["extensions"]["com.openai"]["interface"]  # noqa: E731
        self.assertProblem(self.manifest_problems(lambda m: interface(m).update(displayName="N" * 31)),
                           "displayName is 31 characters")
        self.assertProblem(self.manifest_problems(lambda m: interface(m).update(shortDescription="Two\nlines")),
                           "shortDescription contains an unsupported character")
        self.assertProblem(self.manifest_problems(lambda m: interface(m).update(longDescription="L" * 4001)),
                           "longDescription is 4001 characters")
        self.assertNoProblem(self.manifest_problems(lambda m: interface(m).update(longDescription="L\n" * 2000)),
                             "longDescription")
        self.assertProblem(self.manifest_problems(lambda m: interface(m).update(developerName=" \t")),
                           "developerName is blank")
        self.assertProblem(self.manifest_problems(lambda m: interface(m).update(category="Lifestyle")),
                           "interface.category must be one OpenAI lists")

    def test_unknown_interface_field_is_reported(self):
        self.assertProblem(self.manifest_problems(
            lambda m: m["extensions"]["com.openai"]["interface"].update(subtitle="x")),
            "fields OpenAI does not define: subtitle")

    def test_capabilities(self):
        interface = lambda m: m["extensions"]["com.openai"]["interface"]  # noqa: E731
        self.assertProblem(self.manifest_problems(lambda m: interface(m).update(capabilities=["c"] * 21)),
                           "lists 21 items")
        self.assertProblem(self.manifest_problems(lambda m: interface(m).update(capabilities=["c" * 121])),
                           "is 121 characters")
        self.assertNoProblem(self.manifest_problems(lambda m: interface(m).update(capabilities=[])),
                             "capabilities")

    def test_listing_urls(self):
        interface = lambda m: m["extensions"]["com.openai"]["interface"]  # noqa: E731
        too_long = "https://needwing.ai/" + "p" * (1025 - len("https://needwing.ai/"))
        for url, text in (("http://needwing.ai/privacy", "HTTPS URL"),
                          ("https://demo:secret@needwing.ai/privacy", "no credentials"),
                          ("https:///privacy", "HTTPS URL"),
                          (too_long, "is 1025 characters; the limit is 1024")):
            with self.subTest(url=url[:40]):
                problems = self.manifest_problems(lambda m, url=url: interface(m).update(privacyPolicyURL=url))
                self.assertProblem(problems, text)
        longest = "https://needwing.ai/" + "p" * (1024 - len("https://needwing.ai/"))
        self.assertNoProblem(self.manifest_problems(lambda m: interface(m).update(privacyPolicyURL=longest)),
                             "privacyPolicyURL")
        self.assertProblem(self.manifest_problems(lambda m: interface(m).pop("supportURL")),
                           "interface.supportURL must be a string")

    def test_starter_prompts(self):
        interface = lambda m: m["extensions"]["com.openai"]["interface"]  # noqa: E731
        # The second prompt differs only in width and letter case.
        prompts = ["Find a tennis partner on Needwing", "Ｆind a tennis partner on Needwing"]
        self.assertProblem(self.manifest_problems(lambda m: interface(m).update(defaultPrompt=prompts)),
                           "repeats an earlier prompt")
        self.assertProblem(self.manifest_problems(lambda m: interface(m).update(defaultPrompt=["a"] * 4)),
                           "lists 4 prompts")
        self.assertProblem(self.manifest_problems(
            lambda m: interface(m).update(defaultPrompt=["Ask @linear for my issues"])), "has an @mention")
        self.assertNoProblem(self.manifest_problems(lambda m: interface(m).update(defaultPrompt=["One prompt"])),
                             "defaultPrompt")

    def test_brand_colors(self):
        interface = lambda m: m["extensions"]["com.openai"]["interface"]  # noqa: E731
        self.assertProblem(self.manifest_problems(lambda m: interface(m).update(brandColor="#FDFDFD")),
                           "less than 2:1 contrast against #FFFFFF")
        self.assertProblem(self.manifest_problems(lambda m: interface(m).update(brandColorDark="#121212")),
                           "less than 2:1 contrast against #212121")
        self.assertProblem(self.manifest_problems(lambda m: interface(m).update(brandColor="blue")),
                           "six-digit hex color")
        self.assertNoProblem(self.manifest_problems(lambda m: interface(m).update(brandColor="#2357C6")),
                             "brandColor")

    def test_icons(self):
        interface = lambda m: m["extensions"]["com.openai"]["interface"]  # noqa: E731
        self.assertProblem(self.manifest_problems(lambda m: interface(m).pop("logo")),
                           "interface.logo is required")
        self.assertProblem(self.manifest_problems(lambda m: interface(m).update(composerIcon="assets/icon.png")),
                           "must be a ./-prefixed path")
        self.assertProblem(self.manifest_problems(lambda m: interface(m).update(logoDark="./assets/missing.png")),
                           "which is not a file in the package")
        for path in ("./C:/icon.png", "./assets/../icon.png", " ./assets/icon.png"):
            with self.subTest(path=path):
                self.assertProblem(self.manifest_problems(lambda m, path=path: interface(m).update(logo=path)),
                                   "must be a ./-prefixed path")

    def test_review(self):
        review = lambda m: m["extensions"]["com.openai"]["review"]  # noqa: E731
        case = {"description": "Find handles", "prompt": "Which handles can help me?",
                "tools_triggered": "needwing_discover", "expected_behavior": "Lists handles."}
        good = {"positive": [dict(case) for _ in range(5)],
                "negative": [{"description": "No sending", "prompt": "Message everyone."} for _ in range(3)]}
        self.assertNoProblem(self.manifest_problems(lambda m: review(m).update(test_cases=good)), "test_cases")
        four = copy.deepcopy(good)
        del four["positive"][0]
        self.assertProblem(self.manifest_problems(lambda m: review(m).update(test_cases=four)),
                           "positive lists 4 cases; initial MCP review needs exactly 5")
        broken = copy.deepcopy(good)
        broken["positive"][2]["reviewer_instructions"] = "Log in as demo"
        del broken["negative"][1]["prompt"]
        problems = self.manifest_problems(lambda m: review(m).update(test_cases=broken))
        self.assertProblem(problems, "positive[3] must be an object with only")
        self.assertProblem(problems, "negative[2].prompt must be a string")
        self.assertProblem(self.manifest_problems(lambda m: review(m).update(commerce="false")),
                           "review.commerce must be true or false")
        self.assertProblem(self.manifest_problems(
            lambda m: review(m).update(demo_recording_url="ftp://example.com/a")),
            "demo_recording_url must be an HTTPS URL")

    def test_publication(self):
        publication = lambda m: m["extensions"]["com.openai"]["publication"]  # noqa: E731
        self.assertProblem(self.manifest_problems(lambda m: publication(m).update(countries=["us"])),
                           "uppercase two-letter country codes")
        translated = {"fr-FR": {"subtitle": "T" * 31, "description": "Voici."}}
        self.assertProblem(self.manifest_problems(lambda m: publication(m).update(translations=translated)),
                           "fr-FR.subtitle is 31 characters")
        self.assertNoProblem(self.manifest_problems(lambda m: publication(m).update(
            translations={"fr-FR": {"subtitle": "Trouver et écrire"}})), "translations")


class TestMcpRules(PackageCase):
    def test_one_server_only(self):
        def edit(mcp):
            mcp["mcpServers"]["other"] = dict(mcp["mcpServers"]["needwing"])
        self.assertProblem(self.mcp_problems(edit), "exactly one MCP server")
        self.assertProblem(self.mcp_problems(lambda m: m.update(mcpServers={})), "exactly one MCP server")
        self.assertProblem(self.mcp_problems(lambda m: m.update(extra={})),
                           "exactly $schema and mcpServers")

    def test_server_shape(self):
        self.assertProblem(self.mcp_problems(lambda m: m["mcpServers"]["needwing"].pop("type")),
                           ".type must be streamable-http")
        self.assertProblem(self.mcp_problems(lambda m: m["mcpServers"]["needwing"].update(
            headers={"Needwing-Client": "plugin/2.10.0"})), "rejects nonempty server headers")
        self.assertProblem(self.mcp_problems(lambda m: m["mcpServers"]["needwing"].update(url="needwing.ai/mcp")),
                           "url must be an HTTPS URL")

    def test_the_entry_leads_where_the_plugin_leads(self):
        self.assertProblem(self.mcp_problems(lambda m: m["mcpServers"]["needwing"].update(
            url="https://example.com/mcp")), "differs from chatgpt/mcp-source.json")
        self.assertProblem(self.mcp_problems(lambda m: m["mcpServers"].update(
            {"other-server": m["mcpServers"].pop("needwing")})), "has no server named other-server")

    def test_auth_declaration(self):
        server = lambda m: m["mcpServers"]["needwing"]  # noqa: E731
        auth = lambda m: server(m)["extensions"]["com.openai"]["auth"]  # noqa: E731
        self.assertProblem(self.mcp_problems(lambda m: server(m).pop("extensions")), "must declare")
        self.assertProblem(self.mcp_problems(lambda m: auth(m).pop("client")), "auth.client.mode must be")
        self.assertProblem(self.mcp_problems(lambda m: auth(m)["client"].update(mode="iframe")),
                           "auth.client.mode must be provided, dcr or cimd")
        self.assertProblem(self.mcp_problems(
            lambda m: auth(m)["client"].update(clientId="needwing-chatgpt")),
            "cimd client object must not carry clientId")
        self.assertProblem(self.mcp_problems(lambda m: auth(m)["client"].update(
            mode="provided", tokenEndpointAuthMethod="basic")), "tokenEndpointAuthMethod must be one of")
        self.assertProblem(self.mcp_problems(lambda m: auth(m)["client"].update(mode="provided")),
                           "needs auth.client.clientId")
        self.assertNoProblem(self.mcp_problems(lambda m: auth(m)["client"].update(mode="dcr")), "auth")
        self.assertNoProblem(self.mcp_problems(lambda m: auth(m)["client"].update(
            mode="provided", clientId="needwing-chatgpt", tokenEndpointAuthMethod="client_secret_post")), "auth")
        self.assertProblem(self.mcp_problems(lambda m: auth(m).update(clientSecret="s3cret")),
                           "clientSecret must not be in the package")
        self.assertProblem(self.mcp_problems(lambda m: auth(m).pop("authorizationUrl")),
                           "auth.authorizationUrl is required")
        self.assertProblem(self.mcp_problems(lambda m: auth(m).pop("tokenUrl")),
                           "auth.tokenUrl is required")
        self.assertProblem(self.mcp_problems(
            lambda m: auth(m).update(registrationUrl="http://example.com/register")),
            "auth.registrationUrl must be an HTTPS URL")
        self.assertProblem(self.mcp_problems(lambda m: auth(m).update(baseScopes=[""])),
                           "auth.baseScopes must be a list of scopes")


class TestImageRules(PackageCase):
    def check(self, name, data):
        with tempfile.TemporaryDirectory(prefix="chatgpt-bundle-image-") as temporary:
            path = Path(temporary) / name
            path.write_bytes(data)
            return self.problems(bundle.check_image, path.name, path)

    def test_png_sizes(self):
        self.assertEqual(self.check("icon.png", png(1024, 1024)), [])
        self.assertEqual(self.check("icon.png", png(48, 48)), [])
        self.assertEqual(self.check("icon.png", png(4096, 4096)), [])
        self.assertProblem(self.check("icon.png", png(47, 47)), "at least 48 by 48")
        self.assertProblem(self.check("icon.png", png(4097, 4097)), "the limit is 4096 by 4096")
        self.assertProblem(self.check("icon.png", png(64, 32)), "64 by 32; it must be square")
        self.assertProblem(self.check("icon.png", png(64, 64)[:-6]), "cannot be read as an image")

    def test_other_formats(self):
        self.assertEqual(self.check("logo.jpeg", jpeg(256, 256)), [])
        self.assertEqual(self.check("logo.webp", webp(256, 256)), [])
        self.assertEqual(self.check("logo.svg", svg('width="64" height="64"')), [])
        self.assertEqual(self.check("logo.svg", svg('viewBox="0 0 64 64"')), [])
        self.assertProblem(self.check("logo.svg", svg('width="64" height="32"')), "64 by 32; it must be square")
        self.assertProblem(self.check("logo.svg", svg('width="32" height="32"')), "at least 48 by 48")
        self.assertProblem(self.check("logo.svg", b"<html></html>"), "cannot be read as an image")

    def test_extension_and_size(self):
        self.assertProblem(self.check("icon.png", jpeg(64, 64)), "JPEG file under another extension")
        self.assertProblem(self.check("icon.gif", png(64, 64)), ".png, .jpg, .jpeg, .webp or .svg")
        self.assertProblem(self.check("icon.png", png(64, 64) + 5 * 2 ** 20 * b"\x00"), "larger than 5 MiB")


class TestArchiveRules(PackageCase):
    def archive_problems(self, entries):
        """`entries` are (name, content) pairs; a `None` content makes a directory entry."""
        path = self.package.parent / "crafted.zip"
        with zipfile.ZipFile(path, "w") as archive:
            for name, content in entries:
                archive.writestr(zipfile.ZipInfo(name + "/") if content is None else name,
                                 b"" if content is None else content)
        return bundle.check_archive(path)

    def test_valid_archive(self):
        skill = "---\nname: a\n---\nGo"
        self.assertEqual(self.archive_problems([("plugin.json", "{}"), ("skills/needwing/SKILL.md", skill)]), [])
        self.assertProblem(self.archive_problems([]), "the ZIP is empty")
        self.assertProblem(self.archive_problems([("skills/needwing/SKILL.md", skill)]),
                           "no plugin.json at its root")

    def test_entry_paths(self):
        for name, text in (("folder\\plugin.json", "uses a backslash"),
                           ("/plugin.json", "is absolute"),
                           ("../plugin.json", "has a .. segment"),
                           ("skills//SKILL.md", "has an empty segment"),
                           (" plugin.json", "begins or ends with whitespace"),
                           ("/".join("d" for _ in range(21)), "more than 20 segments")):
            with self.subTest(name=name):
                self.assertProblem(self.archive_problems([("plugin.json", "{}"), (name, b"x")]), text)
        self.assertProblem(self.archive_problems([("plugin.json", "{}"), ("PLUGIN.JSON", b"{}")]),
                           "repeats an earlier path")
        self.assertProblem(self.archive_problems([("plugin.json", "{}"), ("skills/needwing", None)]),
                           "is a directory entry")

    def test_entry_conflicts_and_size(self):
        for name, content in (("plugin.json/more", b"x"), ("plugin.json/", None)):
            with self.subTest(name=name):
                self.assertProblem(self.archive_problems([("plugin.json", "{}"), (name, content)]),
                                   "is inside 'plugin.json', which is a file entry")
        self.assertNoProblem(self.archive_problems([("plugin.json", "{}"), ("skills/", None),
                                                    ("skills/a/SKILL.md", b"s" * 1000)]),
                             "which is a file entry")
        # A small MiB keeps the size rules cheap to exercise.
        with mock.patch.object(bundle, "MIB", 16):
            self.assertEqual(self.archive_problems([("plugin.json", "{}"), ("skills/a/SKILL.md", b"s" * 1000)]), [])
            self.assertProblem(self.archive_problems([("plugin.json", "{}"), ("big.bin", b"b" * 1601)]),
                               "is larger than 100 MiB")


class TestPackageRules(PackageCase):
    def package_problems(self, change):
        """The real package's problems after `change` edited a fresh copy of it."""
        copy = Path(tempfile.mkdtemp(dir=self.package.parent)) / "package"
        shutil.copytree(self.package, copy)
        change(copy)
        return bundle.check_package(copy, bundle.read_json(copy / "plugin.json"))

    def test_skill_folder_rules(self):
        def break_skill(package):
            (package / "skills" / "needwing" / "SKILL.md").write_text(
                "---\nname: other\ndescription: \"A skill.\"\n---\n", encoding="utf-8")
        problems = self.package_problems(break_skill)
        self.assertProblem(problems, "name is 'other'; it must match the folder name 'needwing'")
        self.assertProblem(problems, "has no instructions below its front matter")

        def no_front_matter(package):
            (package / "skills" / "needwing" / "SKILL.md").write_text("# Needwing\nUse it.", encoding="utf-8")
        self.assertProblem(self.package_problems(no_front_matter), "does not start with YAML front matter")

        def extra_folders(package):
            (package / "skills" / ".hidden").mkdir()
            (package / "skills" / "empty").mkdir()
        problems = self.package_problems(extra_folders)
        self.assertProblem(problems, "is a hidden folder")
        self.assertProblem(problems, "skills/empty/SKILL.md is missing")

        def no_skills(package):
            shutil.rmtree(package / "skills")
        self.assertProblem(self.package_problems(no_skills), "skills/ is missing or empty")

    def test_a_source_that_is_not_an_object_stops_the_build(self):
        with tempfile.TemporaryDirectory(prefix="chatgpt-bundle-source-") as temporary:
            not_an_object = Path(temporary) / "openai.json"
            not_an_object.write_text("[]", encoding="utf-8")
            with mock.patch.object(bundle, "OVERLAY", not_an_object):
                with self.assertRaisesRegex(ValueError, "must hold a JSON object"):
                    bundle.assemble(Path(temporary) / "package")
            self.assertFalse((Path(temporary) / "package").exists())

    def test_skill_must_be_the_generated_copy(self):
        def edited(package):
            path = package / "skills" / "needwing" / "SKILL.md"
            path.write_text(path.read_text(encoding="utf-8") + "\nEdited by hand.\n", encoding="utf-8")
        self.assertProblem(self.package_problems(edited), "differs from chatgpt/SKILL.md")

        def leaked_client(package):
            (package / "skills" / "needwing" / "client.py").write_text("#!/usr/bin/env python3\n", encoding="utf-8")
        self.assertProblem(self.package_problems(leaked_client), "client.py must not be packaged")

    def test_unexpected_package_entries(self):
        def stray(package):
            (package / ".codex-plugin").mkdir()
            (package / "README.md").write_text("notes", encoding="utf-8")
        self.assertProblem(self.package_problems(stray),
                           "entries OpenAI does not expect at its root: .codex-plugin, README.md")

    def test_front_matter_reader(self):
        text = '---\nname: needwing\ndescription: "A skill."\n---\n\n# Body\n'
        self.assertEqual(bundle.split_front_matter(text), ({"name": "needwing", "description": "A skill."},
                                                         "\n# Body\n"))
        self.assertEqual(bundle.split_front_matter("# No front matter"), (None, "# No front matter"))
        self.assertEqual(bundle.split_front_matter("---\nname: a\n"), (None, "---\nname: a\n"))
        self.assertEqual(bundle.split_front_matter("---\nname: a\n  nested: 1\n---\nBody"), ({}, "Body"))


class TestTextRules(unittest.TestCase):
    def test_supported_text(self):
        self.assertEqual(bundle.unsupported_text("Plain text, \u4e2d\u6587 and caf\u00e9."), None)
        self.assertEqual(bundle.unsupported_text("Zero\u200dwidth joiner"), None)
        self.assertEqual(bundle.unsupported_text("Two\nlines", multiline=True), None)
        self.assertEqual(bundle.unsupported_text("Two\nlines"), "\n")
        self.assertEqual(bundle.unsupported_text("Tab\there", multiline=True), "\t")
        self.assertEqual(bundle.unsupported_text("Carriage\rreturn", multiline=True), "\r")
        self.assertEqual(bundle.unsupported_text("Zero\u200bwidth"), "\u200b")
        self.assertEqual(bundle.unsupported_text("Line\u2028separator", multiline=True), "\u2028")
        self.assertEqual(bundle.unsupported_text("Paragraph\u2029separator", multiline=True), "\u2029")

    def test_find_keys(self):
        document = {"a": [{"test_credentials": 1}], "com.openai": {"review": {"reviewer_instructions": "x"}}}
        wanted = ("test_credentials", "reviewer_instructions", "clientSecret")
        self.assertEqual(bundle.find_keys(document, wanted),
                         ["plugin.json.a[0].test_credentials",
                          "plugin.json.com.openai.review.reviewer_instructions"])

    def test_contrast(self):
        self.assertEqual(bundle.contrast("#FFFFFF", "#FFFFFF"), 1.0)
        self.assertGreater(bundle.contrast("#2357C6", "#FFFFFF"), 6)
        self.assertGreater(bundle.contrast("#8CB4FF", "#212121"), 7)


if __name__ == "__main__":
    unittest.main()
