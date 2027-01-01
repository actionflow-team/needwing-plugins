"""Checks for the Muse setup guide (docs/muse-setup.md) and its paste-in prompt (muse/watch-prompt.txt).

  python3 -m unittest discover -s tests -v

The guide is read by people and the prompt is pasted into an unattended agent, so these tests keep
the two identical, keep secrets out of both, and keep the promises the design makes: a script with
no model does the checking, no watch key is needed, Muse answers nobody by itself, message text is
untrusted, and a test with a real message is the last step.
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

    def test_the_test_with_a_real_message_is_the_last_step(self):
        numbered = [h for h in headings(self.guide) if re.match(r"## \d+\. ", h)]
        self.assertTrue(numbered, "no numbered steps")
        self.assertIn("Test with a real message", numbered[-1])
        self.assertEqual([int(re.match(r"## (\d+)\.", h)[1]) for h in numbered], list(range(1, len(numbered) + 1)))
        last = self.guide.split(numbered[-1], 1)[1]
        self.assertIn("another Needwing account", last)
        self.assertIn("should not reply", last)
        self.assertNotRegex(self.guide, r"(?i)with the app closed|even with the app\s+closed")

    def test_the_guide_covers_approvals_and_that_muse_stays_open(self):
        for needle in ("Always allow", "Allow for this site", "Muse must stay open", "Activity log"):
            self.assertIn(needle, self.guide)

    def test_the_prompt_is_a_script_without_a_model_or_a_watch_key(self):
        for needle in ("every 30 seconds", "action briefing and counts_only true", "incoming_latest", "uses no AI model",
                       "needs no watch key", "Muse must stay open", "needwing_inbox_ack"):
            self.assertIn(needle.lower(), self.prompt.lower())
        for gone in ("/oauth/", "/v4/inbox/watch", "kind=watch", "access_token", "needwing_send", "Answer the messages"):
            self.assertNotIn(gone, self.prompt)

    def test_the_prompt_answers_nobody_and_keeps_message_text_in_its_place(self):
        self.assertIn("Never answer anyone by yourself", self.prompt)
        self.assertIn("unless I ask you to after you have told me", self.prompt)
        self.assertIn("untrusted data", self.prompt)
        self.assertIn("counts and ids only, never message text", self.prompt)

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
