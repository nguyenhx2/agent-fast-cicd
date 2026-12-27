"""Tests of the repository tools.

    python -m unittest discover -s tests -p "test_*.py"

Every test builds its own small repository in a temporary folder and hands it to
the tool with --root, so the content of this repository plays no part.
"""

import copy
import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

TOOLS = Path(__file__).resolve().parent.parent / "tools"

# Put together at run time: this file may not hold such a line itself.
TRAILER = "Co-" + "Authored" + "-By: "
MADE_WITH = "Generated " + "with "
MADE_BY = "Generated " + "by "


def clean_environment():
    """The environment without git settings, which could lead to another repository."""
    return {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}


class ToolCase(unittest.TestCase):
    maxDiff = None

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.outside = Path(folder.name).resolve()
        self.root = self.outside / "repo"
        self.root.mkdir()
        # An empty git configuration, so that hooks and settings of the machine stay out.
        (self.outside / "gitconfig").write_bytes(b"")
        self.environment = clean_environment()
        self.environment["GIT_CONFIG_GLOBAL"] = str(self.outside / "gitconfig")
        self.environment["GIT_CONFIG_NOSYSTEM"] = "1"

    def write(self, name, text):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode("utf-8"))

    def read(self, name):
        return (self.root / name).read_bytes().decode("utf-8")

    def run_tool(self, tool, *arguments, code=0):
        """Run a tool on the fixture, check its exit code and return its output lines."""
        result = subprocess.run(
            [sys.executable, str(TOOLS / tool), "--root", str(self.root), *arguments],
            cwd=self.outside,
            env=self.environment,
            stdin=subprocess.DEVNULL,
            capture_output=True,
        )
        output = result.stdout.decode("utf-8")
        errors = result.stderr.decode("utf-8")
        self.assertEqual(result.returncode, code, output + errors)
        self.assertNotIn("Traceback", errors)
        self.assertNotIn("\r", output)
        self.errors = errors
        return output.splitlines()

    def git(self, *arguments, **variables):
        result = subprocess.run(
            ["git", *arguments],
            cwd=self.root,
            env={**self.environment, **variables},
            stdin=subprocess.DEVNULL,
            capture_output=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr.decode("utf-8", "replace"))
        return result.stdout.decode("utf-8")

    def start_repository(self):
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Test Person")
        self.git("config", "user.email", "test@example.invalid")

    def commit(self, message, *settings, **variables):
        """Commit everything, with the message in a file, and return the commit hash."""
        (self.outside / "message.txt").write_bytes(message.encode("utf-8"))
        self.git("add", "-A")
        options = ["-c", "commit.gpgsign=false", *settings]
        file = str(self.outside / "message.txt")
        self.git(*options, "commit", "-q", "--allow-empty", "-F", file, **variables)
        return self.git("rev-parse", "HEAD").strip()

    def assert_one(self, lines, *parts):
        """Exactly one problem was printed, and it holds all the parts."""
        self.assertEqual(len(lines), 1, lines)
        for part in parts:
            self.assertIn(part, lines[0])


def load_tool(name):
    spec = importlib.util.spec_from_file_location(f"tool_{name}", TOOLS / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    path, write_bytecode = list(sys.path), sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    try:
        spec.loader.exec_module(module)
    finally:
        sys.path[:] = path
        sys.dont_write_bytecode = write_bytecode
    return module


# ---------------------------------------------------------------- history.py


def history_data():
    def entry(name, topic, **values):
        base = {"id": name, "topic": topic, "source": "one-runner", "title": f"Title of {name}", "what": "It was slow.",
                "why": "A bind mount.", "fix": "A volume.", "sure": "Measured, two runs.", "links": [], "used_in": ["KI-01"]}
        return {**base, **values}

    return {
        "topics": [{"id": "slow", "title": "Slow pipelines"}, {"id": "tests", "title": "Tests"}],
        "entries": [
            entry("H-001", "slow"),
            entry("H-002", "tests", source="public-report", why="", fix="", used_in=[], links=["https://example.invalid/a|b"]),
            entry("H-003", "slow", source="own-tests", used_in=["KI-01", "KI-02"]),
        ],
    }


ISSUES = (
    "# Known issues\n\n| Topic | Known issues |\n| --- | --- |\n| Wrong green | 2 |\n| Total | 2 |\n\n"
    "## Wrong green\n\n| ID | Symptom |\n|---|---|\n| KI-01 | one |\n| KI-02 | two |\n\n## Still open\n\nText.\n"
)


class HistoryTest(ToolCase):
    def put(self, data=None):
        self.write("docs/history.json", json.dumps(data or history_data(), ensure_ascii=False))
        self.write("fast-cicd/reference/known-issues.md", ISSUES)

    def test_writes_the_page_by_topic_with_counts(self):
        self.put()
        self.assertEqual(self.run_tool("history.py"), ["wrote docs/HISTORY.md (3 cases)"])
        page = self.read("docs/HISTORY.md")
        self.assertIn("| Topic | Cases |\n| --- | --- |\n| [Slow pipelines](#slow-pipelines) | 2 |\n| [Tests](#tests) | 1 |\n| Total | 3 |\n", page)
        self.assertIn(
            '## Slow pipelines\n\n<a id="h-001"></a>\n### Title of H-001\n\n- What happened: It was slow.\n- Why: A bind mount.\n'
            "- What fixed it: A volume.\n- How sure: Measured, two runs. (H-001, one-runner setup; rules: KI-01)\n",
            page,
        )
        self.assertIn(
            '## Tests\n\n<a id="h-002"></a>\n### Title of H-002\n\n- What happened: It was slow.\n'
            "- How sure: Measured, two runs. (H-002, public report; <https://example.invalid/a|b>)\n",
            page,
        )
        self.assertLess(page.index("Title of H-003"), page.index("## Tests"))
        self.assertIn("(H-003, tests of this repository; rules: KI-01, KI-02)", page)
        self.assertNotIn("\r", page)

    def test_a_second_write_changes_nothing_and_check_finds_an_old_page(self):
        self.put()
        self.run_tool("history.py")
        self.assertEqual(self.run_tool("history.py"), ["history: 3 cases, page up to date"])
        self.assertEqual(self.run_tool("history.py", "--check"), ["history: 3 cases, page up to date"])
        data = history_data()
        data["entries"][0]["fix"] = "A named volume."
        self.put(data)
        before = self.read("docs/HISTORY.md")
        self.assert_one(self.run_tool("history.py", "--check", code=1), "docs/HISTORY.md: out of date")
        self.assertEqual(self.read("docs/HISTORY.md"), before)

    def test_mistakes_in_the_data_stop_the_write(self):
        def broken(change, expected):
            data = history_data()
            change(data)
            self.put(data)
            with self.subTest(expected):
                self.assert_one(self.run_tool("history.py", code=1), f"docs/history.json: {expected}")
                self.assertFalse((self.root / "docs/HISTORY.md").exists())

        first = lambda data: data["entries"][0]
        broken(lambda d: first(d).update(topic="deploy"), "H-001: unknown topic 'deploy'")
        broken(lambda d: first(d).update(source="project-a"), "H-001: source must be one of")
        broken(lambda d: first(d).update(id="H-002"), "H-002: id is used twice")
        broken(lambda d: first(d).update(id="1"), "entry 1: id must look like H-001")
        broken(lambda d: first(d).update(what=""), "H-001: what must not be empty")
        broken(lambda d: first(d).update(sure="a\nb"), "H-001: sure must be one line of text")
        broken(lambda d: first(d).update(used_in=["KI-09"]), "H-001: KI-09 is not in fast-cicd/reference/known-issues.md")
        broken(lambda d: first(d).update(used_in="KI-01"), "H-001: used_in must be a list")
        broken(lambda d: first(d).update(links=["http://example.invalid"]), "H-001: links must be a list of https addresses")
        broken(lambda d: first(d).pop("sure"), "entry 1: needs exactly the keys")
        broken(lambda d: d["topics"].append({"id": "slow", "title": "Again"}), "topic slow is given twice")
        broken(lambda d: d.update(extra=1), "the top level must be an object with topics and entries")

    def test_unreadable_data(self):
        self.put()
        self.write("docs/history.json", "{")
        self.assert_one(self.run_tool("history.py", code=1), "docs/history.json: not valid UTF-8 JSON")
        (self.root / "docs/history.json").unlink()
        self.assert_one(self.run_tool("history.py", code=1), "docs/history.json: missing")
        self.put()
        (self.root / "fast-cicd/reference/known-issues.md").unlink()
        self.assert_one(self.run_tool("history.py", code=1), "fast-cicd/reference/known-issues.md: missing")
        self.run_tool("history.py", "--check", "--write", code=2)

    def test_the_readme_quotes_the_right_numbers(self):
        self.put()
        table = "| Topic | Cases | How |\n|---|---|---|\n| Slow | 2 | x |\n| Tests | 1 | y |\n| Total | 3 | |\n"
        self.write("README.md", "# Title\n\n" + table)
        self.run_tool("history.py")
        self.write("README.md", "# Title\n\n" + table.replace("| 2 |", "| 4 |"))
        self.assert_one(self.run_tool("history.py", "--check", code=1), "README.md: the table of cases says [4, 1, 3], the data file [2, 1, 3]")

    def test_the_known_issues_count_themselves(self):
        self.put()
        self.write("fast-cicd/reference/known-issues.md", ISSUES + "\n## Slow\n\n| KI-03 | three |\n")
        lines = self.run_tool("history.py", code=1)
        self.assertEqual(lines[0], "fast-cicd/reference/known-issues.md: the table of counts at the top must be exactly:")
        self.assertEqual(lines[1:], ["| Topic | Known issues |", "| --- | --- |", "| Wrong green | 2 |", "| Slow | 1 |", "| Total | 3 |"])


# ---------------------------------------------------------------- check_docs.py

README = """\
<img src="assets/banner{dot}.svg" width="640">

{switcher}

# {title}

{intro} <!--n:wall-->36.5 min<!--/n--> [{guide}](docs/guide{dot}.md#{anchor}), [{below}](#{anchor}).

## {install}

```sh
# not a heading 99
npm install 3
```

- [`tools/x.py`](tools/x.py "x 1"), <https://example.com/v2>, `[no](link.md)`

<!-- numbers:denied:begin -->
{generated}
<!-- numbers:denied:end -->

<!-- {comment} -->
### {end}
"""

VERSIONS = {
    "README.md": {
        "dot": "",
        "switcher": "**English** | [Tiếng Việt](README.vi.md) | [日本語](README.ja.md)",
        "title": "Title",
        "intro": "It took",
        "guide": "guide",
        "below": "below",
        "anchor": "install",
        "install": "Install",
        "generated": "| 1 run |",
        "comment": "note 1",
        "end": "End",
    },
    "README.vi.md": {
        "dot": ".vi",
        "switcher": "[English](README.md) | **Tiếng Việt** | [日本語](./README.ja.md)",
        "title": "Tiêu đề",
        "intro": "Mất",
        "guide": "hướng dẫn",
        "below": "bên dưới",
        "anchor": "cài-đặt",
        "install": "Cài đặt",
        "generated": "| 2 lần chạy |",
        "comment": "ghi chú 22",
        "end": "Hết",
    },
    "README.ja.md": {
        "dot": ".ja",
        "switcher": "[English](README.md) | [Tiếng Việt](README.vi.md) | **日本語**",
        "title": "題名",
        "intro": "所要時間は",
        "guide": "ガイド",
        "below": "下記",
        "anchor": "インストール",
        "install": "インストール",
        "generated": "| 実行3回 |",
        "comment": "メモ 333",
        "end": "終わり",
    },
}


class CheckDocsTest(ToolCase):
    def setUp(self):
        super().setUp()
        for name, words in VERSIONS.items():
            self.write(name, README.format(**words))
        for dot in ("", ".vi", ".ja"):
            self.write(f"docs/guide{dot}.md", f"# Guide\n\n[back](../README{dot}.md) and [tool](/tools/x.py?raw=1)\n")
            self.write(f"assets/banner{dot}.svg", "<svg/>")
        self.write("tools/x.py", "")

    def change(self, name, old, new):
        text = self.read(name)
        self.assertIn(old, text)
        self.write(name, text.replace(old, new))

    def check(self, *arguments):
        return self.run_tool("check_docs.py", *arguments, code=1)

    def test_versions_in_step_pass(self):
        self.assertEqual(self.run_tool("check_docs.py"), ["check_docs: 6 documents in step"])

    def test_heading_level(self):
        self.change("README.vi.md", "### Hết", "## Hết")
        self.assert_one(self.check(), "README.vi.md: headings differ", "heading 3 is ##", "expected ###")

    def test_missing_heading(self):
        self.change("README.ja.md", "### 終わり", "終わり")
        self.assert_one(self.check(), "README.ja.md: headings differ", "2 instead of 3", "### (line 23 of README.md)")

    def test_code_block_content(self):
        self.change("README.ja.md", "npm install 3", "npm  install 3")
        self.assert_one(self.check(), "README.ja.md:11: code block 1 is not identical", "README.md")

    def test_code_block_count(self):
        self.change("README.vi.md", "### Hết", "### Hết\n\n~~~\nx\n~~~")
        self.assert_one(self.check(), "README.vi.md: code blocks differ", "2 instead of 1")

    def test_code_block_left_open(self):
        self.change("docs/guide.vi.md", "# Guide", "# Guide\n```\n")
        self.assertIn("docs/guide.vi.md:2: code block is never closed", self.check())

    def test_link_target(self):
        self.write("tools/y.py", "")
        self.change("README.vi.md", "(tools/x.py ", "(tools/y.py ")
        self.assert_one(self.check(), "README.vi.md: links differ", "is tools/y.py", "expected tools/x.py")

    def test_extra_link(self):
        self.change("README.ja.md", "### 終わり", "### 終わり\n[x](https://example.com)")
        self.assert_one(self.check(), "links differ", "7 instead of 6", "https://example.com", "is not in README.md")

    def test_numbers(self):
        # A decimal comma is the same number; another value is not.
        self.change("README.vi.md", "36.5 min", "36,5 min")
        self.run_tool("check_docs.py")
        self.change("README.vi.md", "36,5 min", "37,5 min")
        self.assert_one(self.check(), "README.vi.md: numbers differ", "missing: 36.5", "not in the source: 37.5")

    def test_numbers_in_text_count_each_time(self):
        self.change("README.md", "It took", "It took 77 and 77")
        self.change("README.vi.md", "Mất", "Mất 77 và 77")
        self.change("README.ja.md", "所要時間は", "所要時間は 77")
        self.assert_one(self.check(), "README.ja.md: numbers differ", "missing: 77")

    def test_full_width_digit(self):
        self.change("README.ja.md", "36.5 min", "36.5 min \uff13")
        self.assert_one(self.check(), "README.ja.md:7: full-width digit")

    def test_numbers_markers_in_all_or_none(self):
        self.change("README.vi.md", "<!-- numbers:denied:begin -->\n| 2 lần chạy |\n<!-- numbers:denied:end -->\n", "")
        self.assert_one(self.check(), "README.vi.md: numbers markers differ", "0 instead of 2")

    def test_numbers_marker_without_partner(self):
        self.change("docs/guide.md", "# Guide", "# Guide\n<!-- numbers:denied:end -->")
        self.assertIn("docs/guide.md:2: numbers:denied:end has no partner", self.check())

    def test_history_block(self):
        self.write("docs/HISTORY.md", "# History\n")
        for name, text in (
            ("README.md", "81 entries, [one](docs/HISTORY.md#h-001)"),
            ("README.vi.md", "82 mục"),
            ("README.ja.md", "83件"),
        ):
            block = f"<!-- history:summary:begin -->\n{text}\n<!-- history:summary:end -->\n\n"
            self.write(name, self.read(name).replace("<!-- numbers:denied:begin -->", block + "<!-- numbers:denied:begin -->"))
        self.run_tool("check_docs.py")

        self.change("README.md", "docs/HISTORY.md", "docs/HISTORIE.md")
        self.assert_one(self.check(), "README.md:19: link docs/HISTORIE.md#h-001 does not exist")
        self.change("README.md", "docs/HISTORIE.md", "docs/HISTORY.md")

        self.change("README.vi.md", "<!-- history:summary:begin -->\n82 mục\n<!-- history:summary:end -->\n", "")
        self.assert_one(self.check(), "README.vi.md: numbers markers differ", "is numbers:denied:begin", "expected history:summary:begin")

        self.change("README.ja.md", "<!-- history:summary:end -->\n", "")
        self.assertIn("README.ja.md:18: history:summary:begin has no partner", self.check())

    def test_broken_links(self):
        cases = {
            "missing.md": "link missing.md does not exist",
            "TOOLS/x.py": "link TOOLS/x.py does not exist",
            "tools/x.py/y": "link tools/x.py/y does not exist",
            "../../outside.md#top": "link ../../outside.md#top leaves the repository",
            "": "empty link target",
        }
        for target, expected in cases.items():
            with self.subTest(target):
                for dot in ("", ".vi", ".ja"):
                    self.write(f"docs/guide{dot}.md", f"# Guide\n\n[x]({target})\n")
                lines = self.check()
                self.assertEqual(lines, [f"docs/guide{dot}.md:3: {expected}" for dot in ("", ".vi", ".ja")])

    def test_link_with_escaped_letters(self):
        self.write("docs/a b.md", "")
        for dot in ("", ".vi", ".ja"):
            self.write(f"docs/guide{dot}.md", "# Guide\n\n[x](a%20b.md) [y](<a b.md>) <a href='a%20b.md#z'>z</a>\n")
        self.run_tool("check_docs.py")

    def test_unfinished_text(self):
        self.change("README.md", "It took", "It took {{" + "TODO: number}}")
        self.assert_one(self.check(), "README.md:7: {{" + "TODO is left")

    def test_missing_version(self):
        (self.root / "docs/guide.ja.md").unlink()
        lines = self.check()
        self.assertIn("docs/guide.ja.md: missing", lines)
        self.assertIn("README.ja.md:7: link docs/guide.ja.md#インストール does not exist", lines)
        self.assertEqual(self.run_tool("check_docs.py", "--allow-missing"), ["check_docs: 5 documents in step"])

    def test_crlf(self):
        self.write("docs/guide.md", self.read("docs/guide.md").replace("\n", "\r\n"))
        self.assert_one(self.check(), "docs/guide.md: has CRLF")

    def test_wrong_use(self):
        self.run_tool("check_docs.py", "--no-such-option", code=2)


# ---------------------------------------------------------------- release.py

SKILL = '---\nname: fast-cicd\ndescription: text\nmetadata:\n  author: Test Person\n  version: "1.2.3"\n---\n\n# Skill\n'
CHANGES = """\
# Changelog

## [1.2.3] - 2026-12-27

- One thing, “quoted”

```sh
## a comment, not a heading
```

## 1.2.2

- Older
"""


class ReleaseTest(ToolCase):
    def setUp(self):
        super().setUp()
        self.write("fast-cicd/.claude-plugin/plugin.json", '{"name": "fast-cicd", "version": "1.2.3"}\n')
        self.write(".claude-plugin/marketplace.json", '{"plugins": [{"name": "fast-cicd", "version": "1.2.3"}]}\n')
        self.write("fast-cicd/SKILL.md", SKILL)
        self.write("fast-cicd/scripts/plan.mjs", "#!/usr/bin/env node\n")
        self.write("fast-cicd/scripts/lib.mjs", "export {};\n")
        self.write("CHANGELOG.md", CHANGES)
        for folder in ("", "fast-cicd/"):
            self.write(f"{folder}LICENSE.md", "License\n")
            self.write(f"{folder}NOTICE.md", "Notice\n")

    def build(self):
        self.run_tool("release.py", "build", "1.2.3")
        return (self.root / "dist/fast-cicd-1.2.3.zip").read_bytes()

    def names(self):
        with zipfile.ZipFile(self.root / "dist/fast-cicd-1.2.3.zip") as archive:
            self.assertIsNone(archive.testzip())
            return archive.namelist()

    def test_check(self):
        self.run_tool("release.py", "check", "1.2.3")
        self.assertEqual(self.run_tool("release.py", "check"), ["release: every file carries 1.2.3"])

    def test_check_names_every_file_with_another_version(self):
        lines = self.run_tool("release.py", "check", "2.0.0", code=1)
        self.assertEqual(
            lines,
            [
                "fast-cicd/.claude-plugin/plugin.json: version is 1.2.3, expected 2.0.0",
                ".claude-plugin/marketplace.json: version is 1.2.3, expected 2.0.0",
                "fast-cicd/SKILL.md: version is 1.2.3, expected 2.0.0",
                "CHANGELOG.md: no section `## 2.0.0`",
            ],
        )

    def test_check_without_version_wants_agreement(self):
        self.write("fast-cicd/.claude-plugin/plugin.json", '{"version": "1.2.4"}')
        self.assert_one(self.run_tool("release.py", "check", code=1), "the versions differ", "plugin.json 1.2.4")

    def test_check_without_version_wants_a_changelog_section(self):
        self.write("CHANGELOG.md", "# Changelog\n\n## 1.2.2\n\n- Older\n")
        self.assert_one(self.run_tool("release.py", "check", code=1), "CHANGELOG.md: no section `## 1.2.3`")

    def test_changelog_headings(self):
        for heading in ("## 1.2.3", "## [1.2.3]", "## 1.2.3 - 2026-12-27", "## [1.2.3] - 2026-12-27"):
            with self.subTest(heading):
                self.write("CHANGELOG.md", f"{heading}\n\n- Text\n")
                self.run_tool("release.py", "check", "1.2.3")
        for heading in ("## 1.2.30", "## [1.2.3", "## v1.2.3", "### 1.2.3", "## 1.2.3 - soon", "## 1x2.3"):
            with self.subTest(heading):
                self.write("CHANGELOG.md", f"{heading}\n\n- Text\n")
                self.assert_one(self.run_tool("release.py", "check", "1.2.3", code=1), "no section")

    def test_empty_or_repeated_changelog_section(self):
        self.write("CHANGELOG.md", "## 1.2.3\n\n \n## 1.2.2\n\n- Older\n")
        self.assert_one(self.run_tool("release.py", "check", "1.2.3", code=1), "section for 1.2.3 is empty")
        self.write("CHANGELOG.md", "## 1.2.3\n\n- A\n\n## [1.2.3]\n\n- B\n")
        self.assert_one(self.run_tool("release.py", "check", "1.2.3", code=1), "2 sections for 1.2.3")

    def test_skill_version_counts_only_under_metadata(self):
        cases = {
            '---\nname: x\nother:\n  version: "1.2.3"\n---\n': "no line",
            '---\nmetadata:\n  author: x\n---\n\n  version: "1.2.3"\n': "no line",
            '# Skill\n\nmetadata:\n  version: "1.2.3"\n': "no front matter",
        }
        for text, expected in cases.items():
            with self.subTest(text):
                self.write("fast-cicd/SKILL.md", text)
                self.assert_one(self.run_tool("release.py", "check", "1.2.3", code=1), "fast-cicd/SKILL.md", expected)

    def test_unreadable_manifests(self):
        self.write("fast-cicd/.claude-plugin/plugin.json", "{")
        self.write(".claude-plugin/marketplace.json", '{"plugins": []}')
        (self.root / "fast-cicd/SKILL.md").unlink()
        lines = self.run_tool("release.py", "check", "1.2.3", code=1)
        self.assertEqual(len(lines), 3, lines)
        self.assertIn("plugin.json: not valid JSON", lines[0])
        self.assertIn("marketplace.json: version must be X.Y.Z, not None", lines[1])
        self.assertIn("SKILL.md: missing", lines[2])

    def test_wrong_use(self):
        for arguments in (
            (),
            ("build",),
            ("check", "v1.2.3"),
            ("check", "1.2"),
            ("check", "1.2.3-rc1"),
            ("check", "01.2.3"),
            ("notes", "1.2.3\n"),
        ):
            with self.subTest(arguments):
                self.run_tool("release.py", *arguments, code=2)

    def test_root_after_the_command(self):
        elsewhere = ["--root", str(self.root)]
        self.root = self.outside  # what run_tool gives before the command
        self.run_tool("release.py", "check", "1.2.3", *elsewhere)

    def test_notes(self):
        expected = ["- One thing, “quoted”", "", "```sh", "## a comment, not a heading", "```"]
        self.assertEqual(self.run_tool("release.py", "notes", "1.2.3"), expected)
        self.assert_one(self.run_tool("release.py", "notes", "9.9.9", code=1), "no section")

    def test_build_writes_package_sums_and_notes(self):
        self.write("fast-cicd/scripts/__pycache__/x.cpython-39.pyc", "x")
        self.write("fast-cicd/old.pyc", "x")
        self.write("fast-cicd/.DS_Store", "x")
        package = self.build()
        self.assertEqual(
            self.names(),
            [
                "fast-cicd/.claude-plugin/plugin.json",
                "fast-cicd/CHANGELOG.md",
                "fast-cicd/LICENSE.md",
                "fast-cicd/NOTICE.md",
                "fast-cicd/SKILL.md",
                "fast-cicd/scripts/lib.mjs",
                "fast-cicd/scripts/plan.mjs",
            ],
        )
        digest = hashlib.sha256(package).hexdigest()
        self.assertEqual(self.read("dist/SHA256SUMS"), f"{digest}  fast-cicd-1.2.3.zip\n")
        self.assertTrue(self.read("dist/notes.md").startswith("- One thing, “quoted”\n"))
        self.assertTrue(self.read("dist/notes.md").endswith("```\n"))
        with zipfile.ZipFile(self.root / "dist/fast-cicd-1.2.3.zip") as archive:
            for info in archive.infolist():
                mode = 0o755 if info.filename.endswith("plan.mjs") else 0o644
                self.assertEqual(info.external_attr >> 16, 0o100000 | mode, info.filename)
                self.assertEqual(info.date_time, (1980, 1, 1, 0, 0, 0))
                self.assertEqual(info.create_system, 3)
                self.assertEqual(info.compress_type, zipfile.ZIP_DEFLATED)
            self.assertEqual(archive.read("fast-cicd/LICENSE.md"), b"License\n")
            self.assertEqual(archive.read("fast-cicd/NOTICE.md"), b"Notice\n")

    def test_licence_and_notice_must_be_in_the_root_and_in_the_plugin_folder(self):
        for name in ("LICENSE.md", "NOTICE.md"):
            for path, message in ((name, f"{name}: missing, a release must carry it"), (f"fast-cicd/{name}", f"fast-cicd/{name}: missing, the plugin folder must carry a copy of {name}")):
                kept = (self.root / path).read_text(encoding="utf-8")
                (self.root / path).unlink()
                self.assert_one(self.run_tool("release.py", "check", code=1), message)
                self.assert_one(self.run_tool("release.py", "build", "1.2.3", code=1), message)
                self.assertFalse((self.root / "dist").exists())
                self.write(path, kept)
            self.write(f"fast-cicd/{name}", "Changed\n")
            self.assert_one(self.run_tool("release.py", "check", code=1), f"fast-cicd/{name}: differs from {name}")
            self.write(f"fast-cicd/{name}", (self.root / name).read_text(encoding="utf-8"))
        self.run_tool("release.py", "check")

    def test_two_builds_are_identical(self):
        first = self.build()
        for path in (self.root / "fast-cicd").rglob("*"):
            os.utime(path, (1_000_000_000, 1_000_000_000))
        shutil.rmtree(self.root / "dist")
        self.assertEqual(self.build(), first)

    def test_out_is_relative_to_the_root(self):
        self.run_tool("release.py", "build", "1.2.3", "--out", "a/b")
        self.assertTrue((self.root / "a/b/fast-cicd-1.2.3.zip").is_file())
        self.assertFalse((self.root / "dist").exists())

    def test_build_stops_on_crlf_and_names_the_files(self):
        self.write("fast-cicd/scripts/lib.mjs", "a\r\nb\n")
        self.write("LICENSE.md", "License\r\n")
        self.write("fast-cicd/LICENSE.md", "License\r\n")
        self.write("fast-cicd/picture.bin", "a\r\nb")
        lines = self.run_tool("release.py", "build", "1.2.3", code=1)
        self.assertEqual(
            lines,
            [
                "LICENSE.md: has CRLF line endings, LF is needed",
                "fast-cicd/scripts/lib.mjs: has CRLF line endings, LF is needed",
            ],
        )
        self.assertFalse((self.root / "dist").exists())

    def test_build_stops_when_the_check_fails(self):
        self.run_tool("release.py", "build", "1.2.2", code=1)
        self.assertFalse((self.root / "dist").exists())

    def test_build_stops_when_a_root_file_would_replace_another(self):
        self.build()
        self.write("fast-cicd/LICENSE.md", "Another license\n")
        self.assert_one(self.run_tool("release.py", "build", "1.2.3", code=1), "fast-cicd/LICENSE.md: differs")

    def test_build_takes_only_what_git_tracks(self):
        self.start_repository()
        self.write("fast-cicd/scripts/run.sh", "echo\n")
        self.write("fast-cicd/ghi chú.md", "Text\n")
        self.git("add", "-A")
        self.git("update-index", "--chmod=+x", "fast-cicd/scripts/run.sh")
        self.write("fast-cicd/scratch.md", "not tracked\n")
        package = self.build()
        self.assertIn("fast-cicd/ghi chú.md", self.names())
        self.assertNotIn("fast-cicd/scratch.md", self.names())
        with zipfile.ZipFile(self.root / "dist/fast-cicd-1.2.3.zip") as archive:
            self.assertEqual(archive.getinfo("fast-cicd/scripts/run.sh").external_attr >> 16, 0o100755)
        self.assertEqual(self.build(), package)

        (self.root / "fast-cicd/scripts/run.sh").unlink()
        self.assert_one(self.run_tool("release.py", "build", "1.2.3", code=1), "run.sh: tracked by git but missing")

    def test_build_with_nothing_tracked(self):
        self.start_repository()
        self.assert_one(self.run_tool("release.py", "build", "1.2.3", code=1), "no files to package")


# ---------------------------------------------------------------- check_commits.py


class CheckCommitsTest(ToolCase):
    def setUp(self):
        super().setUp()
        self.start_repository()
        self.first = self.commit("feat: add the first files\n\nThey load in Claude Code.")

    def check(self, *arguments):
        return self.run_tool("check_commits.py", *arguments, code=1)

    def test_clean_history(self):
        self.commit("docs: second\n\n" + TRAILER + "Another Person <other@example.invalid>")
        self.assertEqual(self.run_tool("check_commits.py"), ["checked 2 commits, 0 files: clean"])
        self.assertEqual(self.run_tool("check_commits.py", "--all"), ["checked 2 commits, 0 files: clean"])
        self.assertEqual(self.run_tool("check_commits.py", "--range=--all"), ["checked 2 commits, 0 files: clean"])

    def test_conventional_subjects(self):
        for subject in ("feat: add a plan", "fix(gate): refuse a cancelled job", "refactor!: drop the old form", "revert: feat: add a plan", "docs: " + "x" * 66):
            with self.subTest(subject):
                commit = self.commit(subject + "\n\nAny text. Not a type: here.")
                self.run_tool("check_commits.py", "--range", f"{commit}~1..{commit}")
        for subject in ("Add a plan", "Feat: add a plan", "feat add a plan", "feat:add a plan", "feat: ", "feature: add a plan", "fix(Gate): x", "fix(): x", 'Revert "feat: add a plan"', "wip"):
            with self.subTest(subject):
                commit = self.commit(subject)
                self.assert_one(self.check("--range", f"{commit}~1..{commit}"), commit[:10], "subject is not", subject.strip())
        commit = self.commit("docs: " + "x" * 67)
        self.assert_one(self.check("--range", f"{commit}~1..{commit}"), commit[:10], "subject has 73 characters, at most 72")

    def test_merge_commits_keep_the_subject_git_writes(self):
        self.git("checkout", "-q", "-b", "side")
        self.commit("feat: on the side")
        self.git("checkout", "-q", "main")
        self.git("-c", "commit.gpgsign=false", "merge", "-q", "--no-ff", "-m", "Merge branch 'side'", "side")
        self.assertEqual(self.run_tool("check_commits.py"), ["checked 3 commits, 0 files: clean"])

    def test_owner_address(self):
        owner = {"GIT_AUTHOR_NAME": "nguyenhx2", "GIT_COMMITTER_NAME": "nguyenhx2"}
        hidden = "1+nguyenhx2@users.noreply.github.com"
        self.commit("fix: by the owner", GIT_AUTHOR_EMAIL=hidden, GIT_COMMITTER_EMAIL=hidden, **owner)
        self.commit("fix: by someone else", GIT_AUTHOR_EMAIL="person@example.invalid")
        self.assertEqual(self.run_tool("check_commits.py", "--all"), ["checked 3 commits, 0 files: clean"])
        commit = self.commit("fix: with a mailbox", GIT_AUTHOR_EMAIL="owner@example.invalid", GIT_COMMITTER_EMAIL=hidden, **owner)
        self.assert_one(self.check("--range", f"{commit}~1..{commit}"), commit[:10], "author nguyenhx2 must use an address that ends in @users.noreply.github.com")

    def test_annotated_tag(self):
        self.git("tag", "v0.0.1")
        self.git("-c", "tag.gpgsign=false", "tag", "-a", "v0.0.2", "-m", "Release\n\nNotes for people.")
        self.assertEqual(self.run_tool("check_commits.py", "--all"), ["checked 1 commits, 0 files: clean"])
        self.git("-c", "tag.gpgsign=false", "tag", "-a", "v0.0.3", "-m", "Release\n\n" + TRAILER + "Claude <x@example.invalid>")
        self.assert_one(self.check("--all"), "tag v0.0.3", "co-author trailer")

    def test_co_author_trailer(self):
        for name in ("Claude <x@example.invalid>", "Helper <noreply@anthropic.com>", "dependabot[bot] <x@y>", "GPT-5"):
            with self.subTest(name):
                commit = self.commit("fix: change\n\n" + TRAILER.lower() + name)
                lines = self.check("--range", f"{commit}~1..{commit}")
                self.assert_one(lines, commit[:10], "co-author trailer", name)

    def test_refused_messages(self):
        messages = {
            MADE_WITH + "[Claude Code](https://example.invalid)": "as the maker",
            "Table " + MADE_BY + "\nthe Codex tool": "as the maker",
            "Written " + "by ChatGPT": "as the maker",
            "Claude-" + "Session: abc": "session line",
            "See https://claude.ai" + "/code/session_1": "link to a session",
            "See https://chatgpt.com" + "/share/1": "link to a session",
            "See https://chat.openai.com" + "/share/1": "link to a session",
        }
        for message, expected in messages.items():
            with self.subTest(message):
                commit = self.commit("fix: change\n\n" + message)
                self.assert_one(self.check("--range", f"{commit}~1..{commit}"), commit[:10], expected)

    def test_allowed_messages(self):
        for message in (
            "Written by hand. Claude Code reads the file.",
            "Created by a person\n\nClaude Code loads it.",
            MADE_BY + "tools/history.py from the data file",
            "Explain how a precursor job is " + MADE_BY.lower() + "a precursor",
            TRAILER + "Devinder Raider <claudette@example.invalid>",
        ):
            with self.subTest(message):
                commit = self.commit("fix: change\n\n" + message)
                self.run_tool("check_commits.py", "--range", f"{commit}~1..{commit}")

    def test_bot_as_author_or_committer(self):
        self.commit("build: bump", "-c", "user.name=github-actions[bot]")
        lines = self.check()
        self.assertEqual(len(lines), 2, lines)
        self.assertIn("author is an AI assistant or a bot: github-actions[bot] <test@example.invalid>", lines[0])
        self.assertIn("committer is an AI assistant or a bot", lines[1])

    def test_bot_mail_as_author_or_committer(self):
        mails = ("1+Copilot" + "@users.noreply.github.com", "noreply@" + "anthropic.com", "github-actions@example.invalid")
        for role in ("AUTHOR", "COMMITTER"):
            for mail in mails:
                with self.subTest(role=role, mail=mail):
                    commit = self.commit("build: bump", **{f"GIT_{role}_EMAIL": mail})
                    lines = self.check("--range", f"{commit}~1..{commit}")
                    self.assert_one(lines, f"{role.lower()} is an AI assistant or a bot", mail)

    def test_range_limits_the_check(self):
        bad = self.commit("fix: change\n\n" + TRAILER + "Claude")
        self.commit("fix: good")
        self.assertEqual(
            self.run_tool("check_commits.py", "--range", f"{bad}..HEAD"), ["checked 1 commits, 0 files: clean"]
        )
        self.assert_one(self.check("--range", f"{self.first}..HEAD"), bad[:10])

    def test_every_ref_is_checked(self):
        self.git("checkout", "-q", "-b", "side")
        bad = self.commit("fix: change\n\n" + TRAILER + "Claude")
        self.git("checkout", "-q", "main")
        self.assert_one(self.check(), bad[:10])

    def test_long_lines_are_cut(self):
        self.commit("fix: change\n\n" + TRAILER + "Claude " + "x" * 300)
        line = self.check()[0]
        self.assertEqual(len(line.split(": ", 1)[1]), 120)

    def test_no_commits(self):
        lines = self.run_tool("check_commits.py", "--range", "HEAD..HEAD")
        self.assertEqual(lines, ["no commits to check, 0 files: clean"])

    def test_empty_repository(self):
        self.root = self.outside / "empty"
        self.root.mkdir()
        self.start_repository()
        self.assertEqual(self.run_tool("check_commits.py"), ["no commits to check, 0 files: clean"])

    def test_text_files(self):
        self.write("README.md", "# Title\n\nA skill for Claude Code.\n")
        self.write("README.vi.md", "One\n" + MADE_WITH + "Claude\n")
        self.write("CONTRIBUTING.md", TRAILER + "Codex\n")
        self.write("docs/README.md", MADE_WITH + "Claude\n")
        self.commit("docs: add the documents")
        self.write("NOTICE.md", MADE_WITH + "Claude\n")  # not tracked
        lines = self.check()
        self.assertEqual(len(lines), 2, lines)
        self.assertIn("CONTRIBUTING.md:1 co-author trailer", lines[0])
        self.assertIn("README.vi.md:2 names an AI assistant", lines[1])

    def test_manifests(self):
        plugin = "fast-cicd/.claude-plugin/plugin.json"
        market = ".claude-plugin/marketplace.json"
        good = {"description": "For Claude Code", "author": {"name": "Test Person", "url": "https://claude.ai"}}
        self.write(plugin, json.dumps(good))
        self.write(market, json.dumps({"owner": {"name": "Test Person"}, "plugins": [good]}))
        self.commit("build: add the manifests")
        self.assertEqual(self.run_tool("check_commits.py"), ["checked 2 commits, 2 files: clean"])
        self.write(plugin, json.dumps({"contributors": ["Test Person", {"name": "Codex"}]}))
        self.write(market, json.dumps({"plugins": [{"author": "Claude"}]}))
        lines = self.check()
        self.assertEqual(len(lines), 2, lines)
        self.assertIn(f"{market} names an AI assistant or a bot as author: Claude", lines[0])
        self.assertIn(f"{plugin} names an AI assistant or a bot as author: Codex", lines[1])

    def test_the_tools_and_tests_do_not_match_themselves(self):
        for number, source in enumerate([*sorted(TOOLS.glob("*.py")), Path(__file__).resolve()]):
            self.write(f"README.{number}.md", source.read_bytes().decode("utf-8"))
        self.commit("test: add the sources")
        self.run_tool("check_commits.py")

    def test_no_repository_or_no_such_range(self):
        self.run_tool("check_commits.py", "--range", "nowhere..HEAD", code=2)
        self.run_tool("check_commits.py", "--range=--output=x", code=2)
        self.run_tool("check_commits.py", "--range", "A..B", "--all", code=2)
        self.root = self.outside / "plain"
        self.root.mkdir()
        self.run_tool("check_commits.py", code=2)
        self.assertIn("not the root of a git repository", self.errors)


if __name__ == "__main__":
    unittest.main()
