#!/usr/bin/env python3
"""Assemble and check the ChatGPT submission package from the Needwing plugin sources.

ChatGPT's directory takes one ZIP: a plugin root with `plugin.json`, `mcp.json`,
`skills/` and `assets/`. This script builds it from what the repository already
keeps, so nothing is stored twice:

  chatgpt/plugin-source.json                    name, version, description, author, links
  plugins/needwing/skills/                      the generated skill, copied byte for byte
  plugins/needwing/.claude-plugin/icon.png      the icon
  chatgpt/openai.json                           the OpenAI-only part of the manifest
  chatgpt/mcp.json                              the MCP server as ChatGPT needs it

  python3 scripts/chatgpt-bundle.py check
  python3 scripts/chatgpt-bundle.py build --out needwing-chatgpt.zip

`check` assembles the package in a temporary directory and applies the package
rules OpenAI publishes for ZIP uploads and directory submission. It cannot do
the parts that need people: the portal's skill scans, a demo recording, test
cases run against a demo account, reviewer sign-in and domain verification.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import struct
import sys
import tempfile
import unicodedata
import xml.etree.ElementTree as ElementTree
import zipfile
from pathlib import Path, PurePosixPath
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "plugins" / "needwing"
ICON = PLUGIN / "assets" / "icon.png"
CHATGPT = ROOT / "chatgpt"
OVERLAY = CHATGPT / "openai.json"
MCP_ENTRY = CHATGPT / "mcp.json"
CHATGPT_SKILL = CHATGPT / "SKILL.md"
# Core references copied byte-for-byte into the ChatGPT package (excludes client.py, http-client.md and other hosts).
CHATGPT_REFERENCES = (
    "account.md",
    "conversations.md",
    "errors.md",
    "hosts/chatgpt.md",
    "intents.md",
    "mcp-setup.md",
    "memos.md",
    "plans.md",
    "provider.md",
    "research.md",
    "wakeups.md",
)
# The portable plugin identity and MCP server the package is built from. They live here, not in
# plugins/needwing: Codex reads a root plugin.json there and then loads none of the plugin's hooks.
PORTABLE_PLUGIN = CHATGPT / "plugin-source.json"
PORTABLE_MCP = CHATGPT / "mcp-source.json"

PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"
RULES = "https://developers.openai.com/plugins/deploy/submission-errors"
# Agent Plugins 1.0.0 defines these top-level manifest fields and no others.
MANIFEST_FIELDS = frozenset({"$schema", "name", "version", "description", "author", "homepage",
                             "repository", "license", "keywords", "extensions"})
# `apps` and `hooks` are left out on purpose: a ZIP with either cannot be submitted.
OPENAI_FIELDS = frozenset({"interface", "onboardingSkill", "review", "publication"})
INTERFACE_URLS = {"websiteURL": 1024, "supportURL": 1024, "privacyPolicyURL": 1024,
                  "termsOfServiceURL": 1024}
INTERFACE_ICONS = ("logo", "composerIcon", "logoDark", "composerIconDark")
REQUIRED_ICONS = ("logo", "composerIcon")
INTERFACE_FIELDS = (frozenset({"displayName", "shortDescription", "longDescription", "developerName",
                               "category", "capabilities", "defaultPrompt", "brandColor", "brandColorDark"})
                    | frozenset(INTERFACE_URLS) | frozenset(INTERFACE_ICONS))
CATEGORIES = frozenset({"Productivity", "Creativity", "Developer Tools", "Business & Operations",
                        "Data & Analytics", "Communication", "Education & Research", "Security",
                        "Finance", "Healthcare", "Travel", "Entertainment", "Other"})
REVIEW_FIELDS = frozenset({"test_cases", "demo_recording_url", "commerce", "commerce_description"})
PUBLICATION_FIELDS = frozenset({"countries", "release_notes", "translations"})
# The portal rejects a ZIP that carries any of these keys.
FORBIDDEN_KEYS = ("test_credentials", "reviewer_instructions", "clientSecret")
# kind of test case: (how many initial MCP review needs, allowed fields, required fields)
CASES = {
    "positive": (5, frozenset({"description", "prompt", "tools_triggered", "expected_behavior",
                               "file_attachment_urls", "expected_output_url"}),
                 ("description", "prompt", "tools_triggered", "expected_behavior")),
    "negative": (3, frozenset({"description", "prompt"}), ("description", "prompt")),
}
AUTH_MODES = frozenset({"dcr", "cimd", "provided"})
TOKEN_METHODS = frozenset({"none", "client_secret_basic", "client_secret_post", "private_key_jwt"})
AUTH_URLS = ("authorizationUrl", "tokenUrl", "registrationUrl", "authorizationServerBase")
PACKAGE_ENTRIES = frozenset({"plugin.json", "mcp.json", "assets", "skills"})
IMAGE_FORMATS = {".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".webp": "webp", ".svg": "svg"}
NAME_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]*")
VERSION_PATTERN = re.compile(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?")
MIB = 2 ** 20
# Invisible characters OpenAI's "supported text" keeps: the zero-width non-joiner and joiner.
JOINERS = frozenset({"\u200c", "\u200d"})
ZIP_TIMESTAMP = (1980, 1, 1, 0, 0, 0)  # fixed, so two builds of one commit are identical


# --- text and URL rules ---------------------------------------------------------------------------------

def unsupported_text(value, multiline=False):
    """The first character OpenAI's "supported text" rule rejects in `value`, or None.

    Control characters are out, except a line feed when line breaks are allowed. So are
    format characters other than the two zero-width joiners, and the Unicode line and
    paragraph separators.
    """
    allowed = {"\n"} if multiline else set()
    for char in value:
        kind = unicodedata.category(char)
        if kind in ("Zl", "Zp"):
            return char
        if kind in ("Cc", "Cf") and char not in allowed | JOINERS:
            return char
    return None


def check_text(problems, where, value, limit, multiline=False):
    """One text field: a string, not blank, supported characters, and within `limit`."""
    if not isinstance(value, str):
        problems.append(f"{where} must be a string")
        return
    if not value.strip():
        problems.append(f"{where} is blank")
        return
    if len(value) > limit:
        problems.append(f"{where} is {len(value)} characters; the limit is {limit}")
    wrong = unsupported_text(value, multiline)
    if wrong is not None:
        shape = "line breaks are allowed" if multiline else "it must fit on one line"
        problems.append(f"{where} contains an unsupported character (U+{ord(wrong):04X}); {shape}")


def check_url(problems, where, value, limit):
    """One listing URL: HTTPS, with a host, without credentials, and within `limit`."""
    if not isinstance(value, str):
        problems.append(f"{where} must be a string")
        return
    try:
        parts = urlsplit(value)
        host = parts.hostname
    except ValueError:
        parts, host = None, None
    if parts is None or parts.scheme != "https" or not host or "@" in parts.netloc or unsupported_text(value):
        problems.append(f"{where} must be an HTTPS URL with a host and no credentials")
    if len(value) > limit:
        problems.append(f"{where} is {len(value)} characters; the limit is {limit}")


def check_prompts(problems, where, prompts):
    """Starter prompts: at most three, unique after normalization, no @mention."""
    prompts = [prompts] if isinstance(prompts, str) else prompts
    if not isinstance(prompts, list):
        problems.append(f"{where} must be a string or a list of strings")
        return
    if len(prompts) > 3:
        problems.append(f"{where} lists {len(prompts)} prompts; three are allowed")
    seen = set()
    for index, prompt in enumerate(prompts, 1):
        check_text(problems, f"{where}[{index}]", prompt, 128)
        if not isinstance(prompt, str):
            continue
        if "@" in prompt:
            problems.append(f"{where}[{index}] has an @mention")
        key = " ".join(unicodedata.normalize("NFKC", prompt).casefold().split())
        if key in seen:
            problems.append(f"{where}[{index}] repeats an earlier prompt")
        seen.add(key)


def luminance(color):
    channels = [int(color[index:index + 2], 16) / 255 for index in (1, 3, 5)]
    linear = [value / 12.92 if value <= 0.03928 else ((value + 0.055) / 1.055) ** 2.4
              for value in channels]
    return sum(weight * value for weight, value in zip((0.2126, 0.7152, 0.0722), linear))


def contrast(first, second):
    low, high = sorted((luminance(first), luminance(second)))
    return (high + 0.05) / (low + 0.05)


def check_colors(problems, interface):
    for field, background in (("brandColor", "#FFFFFF"), ("brandColorDark", "#212121")):
        color = interface.get(field)
        if color is None:
            continue
        if not isinstance(color, str) or not re.fullmatch(r"#[0-9A-Fa-f]{6}", color or ""):
            problems.append(f"interface.{field} must be a six-digit hex color such as #1ABCFE")
        elif contrast(color, background) < 2:
            problems.append(f"interface.{field} {color} has less than 2:1 contrast against {background}")


def find_keys(node, wanted, where="plugin.json"):
    """Where `node` uses a key from `wanted`, at any depth."""
    found = []
    if isinstance(node, dict):
        for key, value in node.items():
            found += [f"{where}.{key}"] * (key in wanted)
            found += find_keys(value, wanted, f"{where}.{key}")
    elif isinstance(node, list):
        for index, value in enumerate(node):
            found += find_keys(value, wanted, f"{where}[{index}]")
    return found


# --- images ---------------------------------------------------------------------------------------------

def svg_size(root):
    """Width and height in pixels: numeric `width` and `height`, else a `viewBox`."""
    def number(name):
        match = re.fullmatch(r"\s*([0-9]*\.?[0-9]+)\s*(?:px)?\s*", root.get(name) or "")
        return float(match[1]) if match else None

    width, height = number("width"), number("height")
    if width is not None and height is not None:
        return width, height
    box = (root.get("viewBox") or "").replace(",", " ").split()
    if len(box) == 4:
        return float(box[2]), float(box[3])
    raise ValueError("neither numeric width and height nor a viewBox")


def image_size(data):
    """(format, width, height) of a PNG, JPEG, WebP or SVG image; ValueError when unreadable."""
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        if len(data) < 33 or data[12:16] != b"IHDR" or not data.endswith(b"IEND\xaeB`\x82"):
            raise ValueError("a truncated PNG")
        width, height = struct.unpack(">II", data[16:24])
        return "png", width, height
    if data[:2] == b"\xff\xd8":
        offset = 2
        while offset + 4 <= len(data):
            if data[offset] != 0xFF:
                break
            marker = data[offset + 1]
            if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                offset += 2
                continue
            length = int.from_bytes(data[offset + 2:offset + 4], "big")
            if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                height, width = struct.unpack(">HH", data[offset + 5:offset + 9])
                return "jpeg", width, height
            offset += 2 + length
        raise ValueError("a JPEG without an image frame")
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        kind = data[12:16]
        if kind == b"VP8X":
            return "webp", 1 + int.from_bytes(data[24:27], "little"), 1 + int.from_bytes(data[27:30], "little")
        if kind == b"VP8L":
            bits = int.from_bytes(data[21:25], "little")
            return "webp", 1 + (bits & 0x3FFF), 1 + ((bits >> 14) & 0x3FFF)
        if kind == b"VP8 ":
            return ("webp", int.from_bytes(data[26:28], "little") & 0x3FFF,
                    int.from_bytes(data[28:30], "little") & 0x3FFF)
        raise ValueError("a WebP that is neither VP8, VP8L nor VP8X")
    if data.lstrip().startswith(b"<"):
        try:
            root = ElementTree.fromstring(data)
        except ElementTree.ParseError:
            raise ValueError("XML that does not parse") from None
        if root.tag.split("}")[-1] != "svg":
            raise ValueError("XML whose root is not svg")
        return ("svg",) + svg_size(root)
    raise ValueError("not a PNG, JPEG, WebP or SVG image")


def check_image(problems, where, path):
    """A logo or composer icon: a readable square image, 48 to 4096 pixels, at most 5 MiB."""
    suffix = path.suffix.lower()
    if suffix not in IMAGE_FORMATS:
        problems.append(f"{where} must be a .png, .jpg, .jpeg, .webp or .svg file")
        return
    if path.stat().st_size > 5 * MIB:
        problems.append(f"{where} is larger than 5 MiB")
        return
    try:
        image_format, width, height = image_size(path.read_bytes())
    except (OSError, ValueError) as error:
        problems.append(f"{where} cannot be read as an image: {error}")
        return
    if IMAGE_FORMATS[suffix] != image_format:
        problems.append(f"{where} is a {image_format.upper()} file under another extension")
    if width != height:
        problems.append(f"{where} is {width:g} by {height:g}; it must be square")
    elif width < 48:
        problems.append(f"{where} is {width:g} by {height:g}; it must be at least 48 by 48")
    elif image_format != "svg" and width > 4096:
        problems.append(f"{where} is {width:g} by {height:g}; the limit is 4096 by 4096")


def check_assets(problems, package, interface):
    """Icon paths start with ./ and point at image files; `assets/` holds nothing else."""
    referenced = set()
    for field in INTERFACE_ICONS:
        value = interface.get(field)
        if value is None:
            if field in REQUIRED_ICONS:
                problems.append(f"interface.{field} is required for directory submission")
            continue
        path = package / value if isinstance(value, str) else None
        safe = (isinstance(value, str) and value.startswith("./") and value == value.strip()
                and not unsupported_text(value) and "\\" not in value
                and ".." not in PurePosixPath(value).parts
                and not re.match(r"\./[A-Za-z]:", value))
        if not safe:
            problems.append(f"interface.{field} must be a ./-prefixed path inside the plugin, "
                            "such as ./assets/icon.png")
        elif path is None or not path.is_file() or path.is_symlink():
            problems.append(f"interface.{field} points at {value}, which is not a file in the package")
        else:
            referenced.add(path.relative_to(package).as_posix())
            check_image(problems, f"interface.{field} ({value})", path)
    assets = package / "assets"
    for path in sorted(assets.rglob("*")) if assets.is_dir() else []:
        if path.is_file() and path.relative_to(package).as_posix() not in referenced:
            problems.append(f"{path.relative_to(package).as_posix()} is in the package, but no manifest field uses it")


# --- plugin.json ----------------------------------------------------------------------------------------

def check_interface(problems, interface, package):
    if not isinstance(interface, dict):
        problems.append("extensions.com.openai.interface must be an object")
        return
    unknown = sorted(set(interface) - INTERFACE_FIELDS)
    if unknown:
        problems.append(f"interface has fields OpenAI does not define: {', '.join(unknown)}")
    check_text(problems, "interface.displayName", interface.get("displayName"), 30)
    check_text(problems, "interface.shortDescription", interface.get("shortDescription"), 30)
    check_text(problems, "interface.longDescription", interface.get("longDescription"), 4000, multiline=True)
    check_text(problems, "interface.developerName", interface.get("developerName"), 80)
    if interface.get("category") not in CATEGORIES:
        problems.append("interface.category must be one OpenAI lists: " + ", ".join(sorted(CATEGORIES)))
    capabilities = interface.get("capabilities")
    if capabilities is not None:
        if not isinstance(capabilities, list):
            problems.append("interface.capabilities must be a list of strings")
        else:
            if len(capabilities) > 20:
                problems.append(f"interface.capabilities lists {len(capabilities)} items; 20 are allowed")
            for index, capability in enumerate(capabilities, 1):
                check_text(problems, f"interface.capabilities[{index}]", capability, 120)
    for field, limit in INTERFACE_URLS.items():
        check_url(problems, f"interface.{field}", interface.get(field), limit)
    if interface.get("defaultPrompt") is not None:
        check_prompts(problems, "interface.defaultPrompt", interface["defaultPrompt"])
    check_colors(problems, interface)
    check_assets(problems, package, interface)


def check_test_cases(problems, cases):
    if not isinstance(cases, dict) or set(cases) - set(CASES):
        problems.append("review.test_cases must hold positive and negative lists")
        return
    for kind, (count, fields, required) in CASES.items():
        entries = cases.get(kind)
        if not isinstance(entries, list):
            problems.append(f"review.test_cases.{kind} must be a list")
            continue
        if len(entries) != count:
            problems.append(f"review.test_cases.{kind} lists {len(entries)} cases; "
                            f"initial MCP review needs exactly {count}")
        for index, entry in enumerate(entries, 1):
            where = f"review.test_cases.{kind}[{index}]"
            if not isinstance(entry, dict) or set(entry) - fields:
                problems.append(f"{where} must be an object with only {', '.join(sorted(fields))}")
                continue
            for field in required:
                check_text(problems, f"{where}.{field}", entry.get(field), 4000)
            attachments = entry.get("file_attachment_urls")
            if attachments is not None and (not isinstance(attachments, list)
                                            or not all(isinstance(item, str) for item in attachments)):
                problems.append(f"{where}.file_attachment_urls must be a list of URLs")
            if entry.get("expected_output_url") is not None:
                check_url(problems, f"{where}.expected_output_url", entry["expected_output_url"], 2048)


def check_publication(problems, publication):
    if publication is None:
        return
    if not isinstance(publication, dict) or set(publication) - PUBLICATION_FIELDS:
        problems.append("extensions.com.openai.publication must hold countries, release_notes "
                        "and translations only")
        return
    countries = publication.get("countries")
    if countries is not None and (not isinstance(countries, list) or not all(
            isinstance(code, str) and len(code) == 2 and code.isalpha() and code.isupper() for code in countries)):
        problems.append("publication.countries must be a list of uppercase two-letter country codes")
    if publication.get("release_notes") is not None:
        check_text(problems, "publication.release_notes", publication["release_notes"], 4000, multiline=True)
    translations = publication.get("translations")
    if translations is None:
        return
    if not isinstance(translations, dict):
        problems.append("publication.translations must be an object keyed by locale")
        return
    for locale, texts in translations.items():
        where = f"publication.translations.{locale}"
        if not str(locale).strip():
            problems.append("publication.translations has a blank locale key")
        if texts is None:
            continue
        if not isinstance(texts, dict) or set(texts) - {"subtitle", "description"}:
            problems.append(f"{where} must hold subtitle and description only")
            continue
        if texts.get("subtitle") is not None:
            check_text(problems, f"{where}.subtitle", texts["subtitle"], 30)
        if texts.get("description") is not None:
            check_text(problems, f"{where}.description", texts["description"], 4000, multiline=True)


def check_review(problems, review):
    if review is None:
        return
    if not isinstance(review, dict) or set(review) - REVIEW_FIELDS:
        problems.append("extensions.com.openai.review must hold test_cases, demo_recording_url, "
                        "commerce and commerce_description only")
        return
    if review.get("test_cases") is not None:
        check_test_cases(problems, review["test_cases"])
    if review.get("demo_recording_url") is not None:
        check_url(problems, "review.demo_recording_url", review["demo_recording_url"], 2048)
    if review.get("commerce") is not None and not isinstance(review["commerce"], bool):
        problems.append("review.commerce must be true or false")
    if review.get("commerce_description") is not None:
        check_text(problems, "review.commerce_description", review["commerce_description"], 4000)


def check_openai(problems, openai, package):
    """`extensions.com.openai`: the listing, the review material and the publication settings."""
    if not isinstance(openai, dict):
        problems.append("plugin.json must carry extensions.com.openai as an object")
        return
    unknown = sorted(set(openai) - OPENAI_FIELDS)
    if unknown:
        note = "; a ZIP with apps or lifecycle hooks cannot be submitted" if {"apps", "hooks"} & set(unknown) else ""
        problems.append(f"extensions.com.openai has fields OpenAI does not define: {', '.join(unknown)}{note}")
    skill = openai.get("onboardingSkill")
    if skill is not None and (not isinstance(skill, str) or not skill.startswith("./")
                              or ".." in PurePosixPath(skill).parts or not skill.endswith("/SKILL.md")
                              or not (package / skill).is_file()):
        problems.append("extensions.com.openai.onboardingSkill must point at a SKILL.md in the package")
    check_interface(problems, openai.get("interface"), package)
    check_review(problems, openai.get("review"))
    check_publication(problems, openai.get("publication"))


def check_manifest(problems, manifest, package):
    """`plugin.json`: the Agent Plugins root fields, then the OpenAI extension."""
    if not isinstance(manifest, dict):
        problems.append("plugin.json must hold a JSON object")
        return
    unknown = sorted(set(manifest) - MANIFEST_FIELDS)
    if unknown:
        problems.append(f"plugin.json has fields Agent Plugins 1.0.0 does not define: {', '.join(unknown)}")
    if manifest.get("$schema") != PLUGIN_SCHEMA:
        problems.append(f"plugin.json $schema must be {PLUGIN_SCHEMA}")
    name = manifest.get("name")
    if not isinstance(name, str) or not NAME_PATTERN.fullmatch(name):
        problems.append("plugin.json name must start with an ASCII letter or digit "
                        "and use letters, digits, _ and - only")
    elif len(name) > 64:
        problems.append(f"plugin.json name is {len(name)} characters; the limit is 64")
    version = manifest.get("version")
    if not isinstance(version, str) or not VERSION_PATTERN.fullmatch(version):
        problems.append("plugin.json version must be a semantic version such as 1.0.0")
    elif len(version) > 64:
        problems.append(f"plugin.json version is {len(version)} characters; the limit is 64")
    check_text(problems, "plugin.json description", manifest.get("description"), 1024, multiline=True)
    author = manifest.get("author")
    if not isinstance(author, dict) or set(author) - {"name", "email", "url"}:
        problems.append("plugin.json author must be an object with name, email and url only")
    else:
        check_text(problems, "author.name", author.get("name"), 120)
        if author.get("email") is not None:
            check_text(problems, "author.email", author["email"], 320)
        if author.get("url") is not None:
            check_url(problems, "author.url", author["url"], 2048)
    if manifest.get("homepage") is not None:
        check_url(problems, "plugin.json homepage", manifest["homepage"], 2048)
    keywords = manifest.get("keywords")
    if keywords is not None and (not isinstance(keywords, list)
                                 or not all(isinstance(word, str) for word in keywords)):
        problems.append("plugin.json keywords must be a list of strings")
    for where in find_keys(manifest, FORBIDDEN_KEYS):
        problems.append(f"{where} must not be in the package; credentials and reviewer "
                        "instructions are entered in the portal")
    extensions = manifest.get("extensions")
    openai = extensions.get("com.openai") if isinstance(extensions, dict) else None
    check_openai(problems, openai, package)


# --- mcp.json -------------------------------------------------------------------------------------------

def check_mcp(problems, mcp, portable):
    """One remote server, declared the way the portal can connect to it."""
    if not isinstance(mcp, dict):
        problems.append("mcp.json must hold a JSON object")
        return
    if set(mcp) != {"$schema", "mcpServers"}:
        problems.append("mcp.json must hold exactly $schema and mcpServers")
    if mcp.get("$schema") != MCP_SCHEMA:
        problems.append(f"mcp.json $schema must be {MCP_SCHEMA}")
    servers = mcp.get("mcpServers")
    if not isinstance(servers, dict) or len(servers) != 1:
        problems.append("mcp.json must declare exactly one MCP server; one can be connected per plugin")
        return
    name, server = next(iter(servers.items()))
    where = f"mcpServers.{name}"
    if not isinstance(server, dict):
        problems.append(f"{where} must be an object")
        return
    if server.get("type") != "streamable-http":
        problems.append(f"{where}.type must be streamable-http")
    check_url(problems, f"{where}.url", server.get("url"), 2048)
    if server.get("headers"):
        problems.append(f"{where} sets headers; a public submission rejects nonempty server headers")
    for place in find_keys(server, FORBIDDEN_KEYS, "mcp.json"):
        problems.append(f"{place} must not be in the package; a client secret is entered in the portal")
    extensions = server.get("extensions")
    openai = extensions.get("com.openai") if isinstance(extensions, dict) else None
    auth = openai.get("auth") if isinstance(openai, dict) else None
    if not isinstance(auth, dict) or auth.get("type") not in ("none", "oauth", "mixed"):
        problems.append(f"{where} must declare extensions.com.openai.auth with type none, oauth or mixed")
    elif auth["type"] != "none":
        check_oauth(problems, where, auth)
    # The entry must lead where the plugin every other host installs leads.
    origin = portable.get("mcpServers") if isinstance(portable, dict) else None
    if not isinstance(origin, dict) or name not in origin:
        problems.append(f"{where}: chatgpt/mcp-source.json has no server named {name}")
    elif isinstance(origin[name], dict) and origin[name].get("url") != server.get("url"):
        problems.append(f"{where}.url differs from chatgpt/mcp-source.json")


def check_oauth(problems, where, auth):
    """OAuth as the portal connects it: a client registration mode, never a secret in the file."""
    client = auth.get("client")
    if not isinstance(client, dict) or client.get("mode") not in AUTH_MODES:
        problems.append(f"{where} auth.client.mode must be provided, dcr or cimd")
    else:
        if client["mode"] == "provided" and not isinstance(client.get("clientId"), str):
            problems.append(f"{where}: a provided OAuth client needs auth.client.clientId")
        if client["mode"] != "provided" and "clientId" in client:
            problems.append(f"{where}: a {client['mode']} client object must not carry clientId")
        method = client.get("tokenEndpointAuthMethod")
        if method is not None and method not in TOKEN_METHODS:
            problems.append(f"{where} auth.client.tokenEndpointAuthMethod must be one of: "
                            + ", ".join(sorted(TOKEN_METHODS)))
    for field in ("authorizationUrl", "tokenUrl"):
        if not auth.get(field):
            problems.append(f"{where} auth.{field} is required for OAuth remote MCP servers")
    for field in AUTH_URLS:
        if auth.get(field) is not None:
            check_url(problems, f"{where} auth.{field}", auth[field], 2048)
    scopes = auth.get("baseScopes")
    if scopes is not None and (not isinstance(scopes, list)
                               or not all(isinstance(scope, str) and scope.strip() for scope in scopes)):
        problems.append(f"{where} auth.baseScopes must be a list of scopes")


# --- skills ---------------------------------------------------------------------------------------------

def split_front_matter(text):
    """(fields, body) of a SKILL.md; `fields` is None without front matter between --- lines.

    Reads the flat `key: value` lines a skill's front matter is written with; a line that is
    not one gives an empty `fields`."""
    lines = text.split("\n")
    if not lines or lines[0].strip() != "---":
        return None, text
    end = next((index for index in range(1, len(lines)) if lines[index].strip() == "---"), None)
    if end is None:
        return None, text
    fields = {}
    for line in lines[1:end]:
        match = re.fullmatch(r"([A-Za-z_][\w-]*):[ \t]?(.*)", line)
        if match is None:
            return {}, "\n".join(lines[end + 1:])
        fields[match[1]] = match[2].strip().strip("\"'")
    return fields, "\n".join(lines[end + 1:])


def tree_digest(directory):
    """Relative path -> sha256 for every regular file under `directory`; refuses symlinks."""
    files = {}
    for path in sorted(directory.rglob("*")):
        if path.is_symlink():
            raise ValueError(f"{path.relative_to(ROOT)} is a symlink; the package copies regular files only")
        if path.is_file():
            files[path.relative_to(directory).as_posix()] = hashlib.sha256(path.read_bytes()).hexdigest()
    return files


def check_skills(problems, package, plugin_name, source):
    skills = package / "skills"
    if not skills.is_dir() or not any(skills.iterdir()):
        problems.append("skills/ is missing or empty; a public submission needs at least one valid skill")
        return
    names = set()
    for folder in sorted(skills.iterdir()):
        skill, label = folder / "SKILL.md", f"skills/{folder.name}/SKILL.md"
        if folder.name.startswith("."):
            problems.append(f"skills/{folder.name} is a hidden folder; skill folders must not start with a dot")
        if not skill.is_file():
            problems.append(f"{label} is missing; each skill folder needs one")
            continue
        fields, body = split_front_matter(skill.read_text(encoding="utf-8"))
        if fields is None:
            problems.append(f"{label} does not start with YAML front matter between --- lines")
            continue
        name = fields.get("name")
        if not isinstance(name, str) or not name.strip():
            problems.append(f"{label} front matter has no name")
        else:
            if name != folder.name:
                problems.append(f"{label} name is {name!r}; it must match the folder name {folder.name!r}")
            if name in names:
                problems.append(f"{label} repeats the skill name {name!r}")
            names.add(name)
            if len(f"{plugin_name}:{name}") > 64:
                problems.append(f"the combined plugin and skill name {plugin_name}:{name} is longer "
                                "than 64 characters")
        if not fields:
            problems.append(f"{label} front matter is not a flat key: value mapping")
        check_text(problems, f"{label} description", fields.get("description"), 1024)
        if not body.strip():
            problems.append(f"{label} has no instructions below its front matter")
    if source.is_dir():
        try:
            copied = tree_digest(skills)
            expected = {"needwing/SKILL.md": hashlib.sha256(CHATGPT_SKILL.read_bytes()).hexdigest()}
            refs_root = source / "needwing" / "references"
            for rel in CHATGPT_REFERENCES:
                ref_path = refs_root / rel
                if ref_path.is_symlink():
                    raise ValueError(f"{ref_path.relative_to(ROOT)} is a symlink; the package copies regular files only")
                expected[f"needwing/references/{rel}"] = hashlib.sha256(ref_path.read_bytes()).hexdigest()
        except ValueError as error:
            problems.append(str(error))
        else:
            if "needwing/client.py" in copied:
                problems.append("skills/needwing/client.py must not be packaged in the ChatGPT ZIP")
            if copied != expected:
                problems.append("skills/ differs from chatgpt/SKILL.md and the curated ChatGPT references")


# --- the package and the ZIP ----------------------------------------------------------------------------

def check_tree(problems, package):
    extra = sorted(entry.name for entry in package.iterdir() if entry.name not in PACKAGE_ENTRIES)
    if extra:
        problems.append(f"the package has entries OpenAI does not expect at its root: {', '.join(extra)}")


def check_package(package, manifest):
    """Every rule the package itself must satisfy; an empty list means it passes."""
    problems = []
    overlay, unreadable = load(OVERLAY)
    problems += unreadable
    if isinstance(overlay, dict) and set(overlay) != {"extensions"}:
        problems.append("chatgpt/openai.json must hold extensions only; the package takes its identity "
                        "from chatgpt/plugin-source.json")
    check_tree(problems, package)
    check_manifest(problems, manifest, package)
    mcp, unreadable = load(package / "mcp.json")
    problems += unreadable
    check_mcp(problems, mcp, read_json(PORTABLE_MCP))
    name = manifest.get("name") if isinstance(manifest, dict) else None
    check_skills(problems, package, name if isinstance(name, str) else "", PLUGIN / "skills")
    return problems


def check_archive(archive_path):
    """The archive rules the portal applies before it reads the package."""
    problems = []
    if archive_path.stat().st_size > 100 * MIB:
        problems.append("the ZIP is larger than 100 MB")
    with zipfile.ZipFile(archive_path) as archive:
        infos = archive.infolist()
        if not infos:
            problems.append("the ZIP is empty")
        if len(infos) > 5000:
            problems.append(f"the ZIP has {len(infos)} entries; 5000 are allowed")
        names = set()
        for info in infos:
            name, segments = info.filename, info.filename.split("/")
            if info.is_dir():
                problems.append(f"ZIP entry {name!r} is a directory entry; the build lists files only")
            if info.file_size > 100 * MIB:
                problems.append(f"ZIP entry {name!r} is larger than 100 MiB")
            if info.flag_bits & 1:
                problems.append(f"ZIP entry {name!r} is encrypted")
            if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                problems.append(f"ZIP entry {name!r} uses a compression the portal does not support")
            if not name:
                problems.append("a ZIP entry has an empty path")
                continue
            for failed, message in (
                    (name != name.strip(), "begins or ends with whitespace"),
                    ("\\" in name, "uses a backslash"),
                    (name.startswith("/"), "is absolute"),
                    ("" in segments, "has an empty segment"),
                    (".." in segments, "has a .. segment"),
                    (len(segments) > 20, "has more than 20 segments")):
                if failed:
                    problems.append(f"ZIP entry {name!r} {message}")
            key = unicodedata.normalize("NFC", name).casefold()
            if key in names:
                problems.append(f"ZIP entry {name!r} repeats an earlier path after case and "
                                "Unicode normalization")
            names.add(key)
        if sum(info.file_size for info in infos) > 512 * MIB:
            problems.append("the ZIP unpacks to more than 512 MiB")
        files = {info.filename for info in infos if not info.is_dir()}
        for info in infos:
            # A directory entry counts from its own name; a file from its first folder.
            segments = info.filename.rstrip("/").split("/")
            for depth in range(1, len(segments) + info.is_dir()):
                if "/".join(segments[:depth]) in files:
                    problems.append(f"ZIP entry {info.filename!r} is inside "
                                    f"{'/'.join(segments[:depth])!r}, which is a file entry")
                    break
        if not any(info.filename == "plugin.json" for info in infos):
            problems.append("the ZIP has no plugin.json at its root")
    return problems


def write_zip(package, archive_path):
    with zipfile.ZipFile(archive_path, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(item for item in package.rglob("*") if item.is_file()):
            info = zipfile.ZipInfo(path.relative_to(package).as_posix(), ZIP_TIMESTAMP)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            archive.writestr(info, path.read_bytes())


# --- commands -------------------------------------------------------------------------------------------

def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def read_object(path):
    """The JSON file at `path`, which has to hold an object."""
    document = read_json(path)
    if not isinstance(document, dict):
        shown = path.relative_to(ROOT) if path.is_relative_to(ROOT) else path
        raise ValueError(f"{shown} must hold a JSON object")
    return document


def load(path):
    """(document, problems): the JSON file read, or the problem that stopped it."""
    try:
        return read_json(path), []
    except (OSError, ValueError) as error:
        return None, [f"{path.name} is not readable JSON: {error}"]


def write_json(path, document):
    path.write_text(json.dumps(document, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def assemble(destination):
    """Write the package into the new directory `destination`; return its `plugin.json`.

    The identity comes from `chatgpt/plugin-source.json`; its own `extensions`, if it ever
    has one, give way to the ChatGPT overlay."""
    manifest = {key: value for key, value in read_object(PORTABLE_PLUGIN).items()
                if key != "extensions"}
    manifest.update(read_object(OVERLAY))
    destination.mkdir(parents=True)
    write_json(destination / "plugin.json", manifest)
    shutil.copyfile(MCP_ENTRY, destination / "mcp.json")
    extensions = manifest.get("extensions")
    openai = extensions.get("com.openai") if isinstance(extensions, dict) else None
    interface = openai.get("interface") if isinstance(openai, dict) else None
    if isinstance(interface, dict) and ICON.is_file():
        for field in INTERFACE_ICONS:
            value = interface.get(field)
            if isinstance(value, str) and value.startswith("./") and ".." not in PurePosixPath(value).parts:
                target = destination / value
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ICON, target)
    skill_dest = destination / "skills" / "needwing"
    skill_dest.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(CHATGPT_SKILL, skill_dest / "SKILL.md")
    refs_src = PLUGIN / "skills" / "needwing" / "references"
    for rel in CHATGPT_REFERENCES:
        target = skill_dest / "references" / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(refs_src / rel, target)
    return manifest


def still_needed(manifest):
    """What directory submission needs and this package does not carry."""
    openai = manifest.get("extensions", {}).get("com.openai")
    openai = openai if isinstance(openai, dict) else {}
    review = openai.get("review") if isinstance(openai.get("review"), dict) else {}
    publication = openai.get("publication") if isinstance(openai.get("publication"), dict) else {}
    missing = []
    if not review.get("test_cases"):
        missing.append("five positive and three negative test cases, each run against the demo account")
    if not review.get("demo_recording_url"):
        missing.append("a demo recording URL")
    notes = publication.get("release_notes")
    if not isinstance(notes, str) or not notes.strip():
        missing.append("release notes")
    return missing + [
        "reviewer sign-in for the demo account, entered in the portal (never in the ZIP)",
        "a verified developer identity and the policy attestations in the portal",
        "the domain-verification challenge file on the MCP host",
        "a current tool scan and passing skill scans, both in the portal",
    ]


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("check", help="assemble in a temporary directory and report problems")
    build = commands.add_parser("build", help="write the validated package as a ZIP")
    build.add_argument("--out", type=Path, required=True, help="where to write the ZIP")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="needwing-chatgpt-") as temporary:
        package = Path(temporary) / "package"
        archive = Path(temporary) / "package.zip"
        try:
            manifest = assemble(package)
            problems = check_package(package, manifest)
            if not problems:
                write_zip(package, archive)
                problems = check_archive(archive)
        except (OSError, TypeError, ValueError, zipfile.BadZipFile) as error:
            print(f"chatgpt-bundle: cannot assemble the package: {error!r}", file=sys.stderr)
            return 1
        for problem in problems:
            print(f"chatgpt-bundle: {problem}", file=sys.stderr)
        if problems:
            print(f"chatgpt-bundle: {len(problems)} problem(s); the rules are at {RULES}", file=sys.stderr)
            return 1
        version = manifest.get("version") if isinstance(manifest, dict) else None
        print(f"chatgpt-bundle: ok needwing {version} "
              f"({sum(1 for path in package.rglob('*') if path.is_file())} files)")
        if args.command == "build":
            out = args.out.expanduser().absolute()
            out.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(archive, out)
            print(f"chatgpt-bundle: wrote {out}")
        for item in still_needed(manifest):
            print(f"chatgpt-bundle: before you submit, still needed: {item}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
