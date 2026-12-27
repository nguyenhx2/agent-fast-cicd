"""Write the case log docs/HISTORY.md from docs/history.json.

    python tools/history.py            rewrite the page
    python tools/history.py --check    change nothing, fail when the page is out of date

A case says what happened, why, what fixed it and how sure we are. The data is checked
first, and nothing is written when a check fails: an unknown topic or source, an id
that is used twice, a known issue (KI-..) that fast-cicd/reference/known-issues.md
does not have. That file carries a table of its own counts, and the README one of the
cases per topic; both are checked too.

Exit codes: 0 clean, 1 a check failed, 2 wrong use.
"""

import argparse
import json
import re
import sys
from collections import Counter
from pathlib import Path

DATA_FILE = "docs/history.json"
PAGE = "docs/HISTORY.md"
ISSUES_FILE = "fast-cicd/reference/known-issues.md"
README = "README.md"
SOURCES = {
    "one-runner": "one-runner setup",
    "multi-runner": "multi-runner setup",
    "public-report": "public report",
    "own-tests": "tests of this repository",
}
TEXTS = ("title", "what", "why", "fix", "sure")
MAY_BE_EMPTY = ("why", "fix")
KEYS = ("id", "topic", "source") + TEXTS + ("links", "used_in")
ENTRY_ID = re.compile(r"H-[0-9]{3}")
ISSUE_ID = re.compile(r"KI-[0-9]{2,3}")
README_ROW = re.compile(r"^\| [^|]+ \| ([0-9]+) \| [^|]*\|$", re.MULTILINE)
ISSUE_ROW = re.compile(r"^\| (KI-[0-9]{2,3}) \|", re.MULTILINE)

INTRO = """\
# Case log

Cases met while pipelines were built and made faster: what happened, why, what fixed it, and how
sure we are. Look for your symptom under its topic. The rules that came out of these cases are in
the [known issues](../fast-cicd/reference/known-issues.md) of the skill, named here as KI numbers.
This page is written by `tools/history.py` from [history.json](history.json); do not edit it by hand.
"""


def load(root):
    """Return (data, problems). The data is only usable without problems."""
    try:
        data = json.loads((root / DATA_FILE).read_bytes().decode("utf-8"))
    except FileNotFoundError:
        return None, [f"{DATA_FILE}: missing"]
    except (UnicodeDecodeError, ValueError) as error:
        return None, [f"{DATA_FILE}: not valid UTF-8 JSON: {error}"]
    try:
        text = (root / ISSUES_FILE).read_text(encoding="utf-8")
    except FileNotFoundError:
        return None, [f"{ISSUES_FILE}: missing"]
    problems = [f"{DATA_FILE}: {problem}" for problem in check(data, set(ISSUE_ROW.findall(text)))]
    table = issue_counts(text)
    if table not in text:
        problems.append(f"{ISSUES_FILE}: the table of counts at the top must be exactly:\n{table}")
    return data, problems


def readme_problems(root, data):
    """The README quotes the number of cases per topic, in the order of the data file."""
    path = root / README
    if not path.is_file():
        return []
    counts = Counter(entry["topic"] for entry in data["entries"])
    wanted = [counts[topic["id"]] for topic in data["topics"]] + [len(data["entries"])]
    found = [int(number) for number in README_ROW.findall(path.read_text(encoding="utf-8"))]
    return [] if found == wanted else [f"{README}: the table of cases says {found}, the data file {wanted}"]


def issue_counts(text):
    """The table that says how many known issues each section of the file holds."""
    lines = ["| Topic | Known issues |", "| --- | --- |"]
    total = 0
    for section in re.split(r"^## ", text, flags=re.MULTILINE)[1:]:
        count = len(ISSUE_ROW.findall(section))
        if count:
            lines.append(f"| {section.splitlines()[0].strip()} | {count} |")
            total += count
    return "\n".join(lines + [f"| Total | {total} |"])


def check(data, issues):
    if not isinstance(data, dict) or set(data) != {"topics", "entries"}:
        return ["the top level must be an object with topics and entries"]
    problems = []
    topics = {}
    for topic in data["topics"] if isinstance(data["topics"], list) else []:
        if not isinstance(topic, dict) or set(topic) != {"id", "title"} or not all(isinstance(value, str) and value.strip() for value in topic.values()):
            problems.append("every topic needs an id and a title")
        elif topic["id"] in topics:
            problems.append(f"topic {topic['id']} is given twice")
        else:
            topics[topic["id"]] = topic["title"]
    if not topics:
        problems.append("topics: must be a list with at least one topic")
    seen = set()
    for position, entry in enumerate(data["entries"] if isinstance(data["entries"], list) else [], 1):
        if not isinstance(entry, dict) or set(entry) != set(KEYS):
            problems.append(f"entry {position}: needs exactly the keys {', '.join(KEYS)}")
            continue
        name = entry["id"]
        if not isinstance(name, str) or not ENTRY_ID.fullmatch(name):
            problems.append(f"entry {position}: id must look like H-001")
            continue
        if name in seen:
            problems.append(f"{name}: id is used twice")
        seen.add(name)
        if entry["topic"] not in topics:
            problems.append(f"{name}: unknown topic {entry['topic']!r}")
        if entry["source"] not in SOURCES:
            problems.append(f"{name}: source must be one of {', '.join(SOURCES)}")
        for key in TEXTS:
            value = entry[key]
            if not isinstance(value, str) or value != value.strip() or "\n" in value:
                problems.append(f"{name}: {key} must be one line of text")
            elif value == "" and key not in MAY_BE_EMPTY:
                problems.append(f"{name}: {key} must not be empty")
        links = entry["links"]
        if not isinstance(links, list) or not all(isinstance(link, str) and link.startswith("https://") for link in links):
            problems.append(f"{name}: links must be a list of https addresses")
        used = entry["used_in"]
        if not isinstance(used, list) or not all(isinstance(issue, str) and ISSUE_ID.fullmatch(issue) for issue in used):
            problems.append(f"{name}: used_in must be a list of known issues such as KI-01")
        else:
            problems += [f"{name}: {issue} is not in {ISSUES_FILE}" for issue in used if issue not in issues]
    if not seen and not problems:
        problems.append("entries: must be a list with at least one entry")
    return problems


def cell(text):
    return re.sub(r"(?<!\\)\|", r"\\|", text)


def page(data):
    entries = data["entries"]
    counts = Counter(entry["topic"] for entry in entries)
    lines = [INTRO, "| Topic | Cases |", "| --- | --- |"]
    for topic in data["topics"]:
        anchor = re.sub(r"[^a-z0-9 -]", "", topic["title"].lower()).replace(" ", "-")
        lines.append(f"| [{cell(topic['title'])}](#{anchor}) | {counts[topic['id']]} |")
    lines += [f"| Total | {len(entries)} |", ""]
    for topic in data["topics"]:
        lines += [f"## {topic['title']}", ""]
        for entry in entries:
            if entry["topic"] != topic["id"]:
                continue
            lines += [f'<a id="{entry["id"].lower()}"></a>', f"### {entry['title']}", "", f"- What happened: {entry['what']}"]
            if entry["why"]:
                lines.append(f"- Why: {entry['why']}")
            if entry["fix"]:
                lines.append(f"- What fixed it: {entry['fix']}")
            last = [f"{entry['id']}, {SOURCES[entry['source']]}"]
            if entry["used_in"]:
                last.append("rules: " + ", ".join(entry["used_in"]))
            last += [f"<{link}>" for link in entry["links"]]
            lines += [f"- How sure: {entry['sure']} ({'; '.join(last)})", ""]
    return "\n".join(lines)


def main(argv=None):
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    parser = argparse.ArgumentParser(prog="history.py", description="Write docs/HISTORY.md from docs/history.json.")
    parser.add_argument("--check", action="store_true", help="change nothing, fail when the page is out of date")
    parser.add_argument("--root", default=str(Path(__file__).resolve().parent.parent), help="repository root (default: the parent of tools/)")
    args = parser.parse_args(argv)
    root = Path(args.root)
    if not root.is_dir():
        parser.error(f"{args.root}: not a folder")
    data, problems = load(root)
    problems = problems or readme_problems(root, data)
    if problems:
        print("\n".join(problems))
        return 1
    new = page(data)
    path = root / PAGE
    old = path.read_bytes() if path.is_file() else None
    if old == new.encode("utf-8"):
        print(f"history: {len(data['entries'])} cases, page up to date")
        return 0
    if args.check:
        print(f"{PAGE}: out of date, run python tools/history.py")
        return 1
    with open(path, "w", encoding="utf-8", newline="\n") as file:
        file.write(new)
    print(f"wrote {PAGE} ({len(data['entries'])} cases)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
