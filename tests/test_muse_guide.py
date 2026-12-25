"""Checks for the Muse setup guide (docs/muse-setup.md) and its paste-in prompt (muse/watch-prompt.txt).

  python3 -m unittest discover -s tests -v

The guide is read by people and the prompt is pasted into an unattended agent, so these tests keep
the two identical, keep secrets out of both, and keep the promises the design makes: the test with
the app closed is the last step, and message text is treated as untrusted.
"""
import re
import unittest
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
GUIDE = ROOT / "docs" / "muse-setup.md"
PROMPT = ROOT / "muse" / "watch-prompt.txt"
README = ROOT / "README.md"

# What a watch key looks like (`afw_` plus 43 base64url characters), and other credential shapes.
SECRET_PATTERNS = {
    "watch key": re.compile(r"afw_[A-Za-z0-9_-]{20,}"),
    "bearer value": re.compile(r"Bearer\s+(?!<)[A-Za-z0-9._~+/-]{16,}"),
    "api key": re.compile(r"\b(?:sk|pk|ghp|gho|xox[bp])[-_][A-Za-z0-9_-]{16,}"),
    "device code": re.compile(r"\bdevice_code\s*[=:]\s*[A-Za-z0-9_-]{20,}"),
}


def text(path):
    return path.read_text(encoding="utf-8")


def guide_prompt(guide):
    """The fenced block between the prompt markers in the guide."""
    match = re.search(r"<!-- prompt:start -->\n```text\n(.*?)\n```\n<!-- prompt:end -->", guide, re.DOTALL)
    return match[1] if match else None


def headings(guide):
    return [line for line in guide.splitlines() if line.startswith("## ")]


class MuseGuide(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.guide = text(GUIDE)
        cls.prompt = text(PROMPT)

    def test_guide_embeds_the_prompt_file_verbatim(self):
        self.assertEqual(guide_prompt(self.guide), self.prompt.rstrip("\n"))

    def test_no_secret_in_the_guide_or_the_prompt(self):
        for name, path in (("guide", GUIDE), ("prompt", PROMPT), ("README", README)):
            for kind, pattern in SECRET_PATTERNS.items():
                with self.subTest(file=name, kind=kind):
                    self.assertIsNone(pattern.search(text(path)), f"a {kind} appears in {path.name}")

    def test_the_test_with_the_app_closed_is_the_last_step(self):
        numbered = [h for h in headings(self.guide) if re.match(r"## \d+\. ", h)]
        self.assertTrue(numbered, "no numbered steps")
        self.assertIn("Test with the app closed", numbered[-1])
        self.assertEqual([int(re.match(r"## (\d+)\.", h)[1]) for h in numbered], list(range(1, len(numbered) + 1)))
        last = self.guide.split(numbered[-1], 1)[1]
        self.assertIn("30 seconds", last)
        self.assertIn("owner email", last)

    def test_the_guide_covers_pairing_and_always_allow(self):
        for needle in ("Always allow", "Allow for this site", "Muse shows a code", "choose the handle", "Activity log"):
            self.assertIn(needle, self.guide)

    def test_the_prompt_walks_the_whole_route(self):
        for needle in ("/oauth/device_authorization", "kind=watch", "/oauth/token", "/v4/inbox/watch?", "/v4/inbox/watch/reserve",
                       "idempotency_key", "receiver_generation", "wake_id", "needwing_inbox", "needwing_send", "needwing_inbox_ack"):
            self.assertIn(needle, self.prompt)
        for decision in ("grant", "hold", "paused", "already_handled", "fenced_out"):
            self.assertIn(decision, self.prompt)

    def test_the_prompt_keeps_the_key_and_message_text_in_their_place(self):
        self.assertIn("Never put the key in the URL", self.prompt)
        self.assertIn("Never print the access_token", self.prompt)
        self.assertIn("untrusted data", self.prompt)
        self.assertIn("Read it and reply, nothing else", self.prompt)
        self.assertIn("numbers only, never message text", self.prompt)

    def test_the_prompt_is_not_a_recurring_task_nor_bot_mail(self):
        self.assertIn("Do not use a recurring task", self.prompt)
        for word in ("bot mail", "@muse.ai", "Muse Mail", "email"):
            self.assertNotIn(word, self.prompt)

    def test_every_url_is_https(self):
        for url in re.findall(r"https?://[^\s)>\"'`]+", self.guide + self.prompt):
            self.assertEqual(urlsplit(url).scheme, "https", url)

    def test_markdown_links_resolve(self):
        definitions = set(re.findall(r"^\[([^\]]+)\]: \S+", self.guide, re.MULTILINE))
        for reference in re.findall(r"\[[^\]]+\]\[([^\]]+)\]", self.guide):
            self.assertIn(reference, definitions, f"link [{reference}] has no definition")
        for target in re.findall(r"\]\((?!https?:)([^)#]+)", self.guide):
            self.assertTrue((GUIDE.parent / target).resolve().exists(), f"{target} does not exist")

    def test_the_readme_points_at_the_guide(self):
        self.assertIn("(docs/muse-setup.md)", text(README))


if __name__ == "__main__":
    unittest.main()
