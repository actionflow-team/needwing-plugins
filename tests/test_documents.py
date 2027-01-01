"""The hand-written guides state what the Needwing service does now.

From the final review of the agent push: wake routes need an Account (the Limited and Verified
levels are retired), and the ChatGPT listing names the one server setting of the service's
submission pack (af-project `docs/openai-app-submission.md`) and its read-only review cases. For
Hermes they say only what the service's Hermes guide says: no alert is proven without the client.

  python3 -m unittest discover -s tests -v
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# The guides that say who can use wake routes.
GUIDES = ("README.md", "chatgpt/README.md", "docs/muse-setup.md")
ACCOUNT = "a Needwing Account (not a trial)"
# The two levels as the guides named them: in a sentence ("Limited or Verified level",
# "Verified accounts") and as rows of the README's level table.
RETIRED_LEVEL = re.compile(r"\bLimited (?:or Verified|level)\b|\| (?:Limited|Verified) \|"
                           r"|Verified (?:accounts?|level)|limited level")
SETTING = "NEEDWING_PUSH_OPENAI_APPS_CHALLENGE"
# UserInfo and `offline_access` are always on in the service: their switches are gone.
RETIRED_SWITCHES = ("NEEDWING_PUSH_USERINFO", "NEEDWING_PUSH_OFFLINE_ACCESS")


def guide(name):
    return (ROOT / name).read_text(encoding="utf-8")


class TestWakeRouteAccounts(unittest.TestCase):
    def test_wake_routes_need_an_account_and_no_retired_level_is_named(self):
        for name in GUIDES:
            with self.subTest(document=name):
                text = guide(name)
                self.assertIn(ACCOUNT, text)
                retired = RETIRED_LEVEL.search(text)
                self.assertIsNone(retired, f"{retired and retired[0]!r} is a retired level name")


class TestChatgptListing(unittest.TestCase):
    def test_the_one_server_setting_is_named_as_an_operator_setting(self):
        text = guide("chatgpt/README.md")
        self.assertIn(SETTING, text)
        for switch in RETIRED_SWITCHES:
            self.assertNotIn(switch, text)
        self.assertRegex(text, r"operator\s+setting")
        # The server metadata always lists `offline_access`; it is not missing.
        self.assertNotIn("lists no `offline_access`", text)

    def test_the_review_cases_are_the_read_only_ones(self):
        self.assertIn("read tools only", guide("chatgpt/README.md"))

    def test_no_challenge_token_value_is_written(self):
        for name in GUIDES:
            with self.subTest(document=name):
                # The guides name the setting; only the operator sets its value.
                self.assertNotRegex(guide(name), r"NEEDWING_PUSH_OPENAI_APPS_CHALLENGE\s*=\s*\S")


class TestHermesAlerts(unittest.TestCase):
    def test_no_alert_is_promised_without_the_client(self):
        sentence = "No way to alert a Hermes chat is proven without the Needwing client"
        readme = guide("README.md").split("### Hermes", 1)[1].split("### ", 1)[0]
        for name, text in (("README.md", readme), ("docs/hermes-toolset.md", guide("docs/hermes-toolset.md"))):
            with self.subTest(document=name):
                self.assertIn(sentence, text)
                self.assertNotRegex(text, r"(?i)\bevents\b|webhook|start a run|runs? (should )?start")


class TestMuseWaysIn(unittest.TestCase):
    """The Muse guide has Muse build a Needwing connector; the bundled Skill must not call Muse shell only."""
    # The two "Host classes" bullets of the Skill's MCP setup (a table, "Which way in for which host", before 4.0.0), by their class.
    ROW = re.compile(r"^- \*\*(?P<row>Shell only|Connector)[^*\n]*\*\*(?P<hosts>[^\n]*)$", re.MULTILINE)
    BUNDLED = ("plugins/needwing/skills/needwing/references/mcp-setup.md", "dsh/skill/references/mcp-setup.md")

    def test_the_muse_guide_builds_a_connector(self):
        self.assertIn("Build a custom connector to the Needwing MCP server", guide("docs/muse-setup.md"))

    def test_the_bundled_skill_lists_muse_as_a_connector_host(self):
        for name in self.BUNDLED:
            with self.subTest(document=name):
                rows = {match["row"]: match["hosts"] for match in self.ROW.finditer(guide(name))}
                self.assertEqual(sorted(rows), ["Connector", "Shell only"])
                self.assertIn("Muse", rows["Connector"])
                # Under "Shell only" an agent is told never to mention MCP or connectors to the person.
                self.assertNotIn("Muse", rows["Shell only"])


if __name__ == "__main__":
    unittest.main()
