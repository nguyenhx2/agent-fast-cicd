"""Check the subjects of commits, and that no AI assistant or bot is named as author.

    python tools/check_commits.py                  every commit of the repository
    python tools/check_commits.py --range A..B     only the commits of the range (--range=--all: every commit)

The subject of a commit follows Conventional Commits: "feat: add the plan script",
"fix(gate): refuse a cancelled job". Merge commits are left out. Author, committer
and message name no AI assistant or bot, and neither do the tags, the public text
files and manifests that git tracks. The product name of the program that the
skill runs in may appear in prose, it may not appear as the one who made the work.

Exit codes: 0 clean, 1 a check failed, 2 wrong use, or git cannot be read.
"""

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

TEXT_FILES = ("CHANGELOG.md", "NOTICE.md", "CONTRIBUTING.md", ":(glob)README*.md")
MANIFESTS = ("fast-cicd/.claude-plugin/plugin.json", ".claude-plugin/marketplace.json")
PERSON_KEYS = ("author", "authors", "contributor", "contributors", "maintainer", "maintainers", "owner")
LONGEST_LINE = 120

# Some of these are also parts of personal names and plain words (Claudette, Devinder,
# precursor), so they count only as a word of their own or with an ending that a tool has.
WORD_NAMES = ("claude", "codex", "gemini", "cursor", "devin", "aider")
OTHER_NAMES = ("anthropic", "openai", "chatgpt", "gpt-", "copilot", "[bot]")
NAME = (
    r"(?:(?<![a-z])(?:" + "|".join(WORD_NAMES) + r")(?=ai|agent|bot|code|[^a-z]|$)"
    r"|" + "|".join(map(re.escape, OTHER_NAMES)) + r")"
)
# Conventional Commits 1.0.0, with a closed list of types: https://www.conventionalcommits.org/en/v1.0.0/
TYPES = ("feat", "fix", "perf", "refactor", "docs", "test", "build", "ci", "chore", "revert")
SUBJECT = re.compile(r"(?:" + "|".join(TYPES) + r")(?:\([a-z0-9][a-z0-9-]*\))?!?: \S.*")
LONGEST_SUBJECT = 72

# At most 40 characters, not past the end of the sentence or an empty line.
NEARBY = r"(?:(?![.!?]\s|\n[ \t]*\n).){0,40}?"

# The patterns are put together from parts, so that this file does not match them.
TRAILER_KEY = "co-" + "authored" + "-by:"
TRAILER = re.compile(re.escape(TRAILER_KEY) + r"[ \t]*(?P<value>.*(?:\n[ \t]+\S.*)*)", re.IGNORECASE)
ANY_NAME = re.compile(NAME, re.IGNORECASE)


OWNER = "nguyenhx2"
OWNER_MAIL_ENDS = "@users.noreply.github.com"


def made_by(phrases):
    return re.compile(r"\b(?:" + "|".join(phrases) + r")\b" + NEARBY + NAME, re.IGNORECASE | re.DOTALL)


MADE_BY_IN_FILES = made_by((r"generated\s+with", r"generated\s+by"))
MADE_BY_IN_MESSAGES = made_by(
    (r"generated\s+with", r"generated\s+by", r"written\s+by", r"created\s+by", r"authored\s+by")
)
SESSION_LINE = re.compile("^[ \t]*claude-" + "session:", re.IGNORECASE | re.MULTILINE)
SESSION_LINK = re.compile(
    "|".join(
        re.escape(host + path)
        for host, path in (("claude.ai", "/code/session"), ("chatgpt.com", "/share"), ("chat.openai.com", "/share"))
    ),
    re.IGNORECASE,
)
BOT_ACCOUNTS = ("noreply@" + "anthropic.com", "+copilot@users.noreply.github.com", "github-actions")

# Set by git for its hooks. They would point the commands below at another repository.
GIT_LOCATION = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_PREFIX",
    "GIT_NAMESPACE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
)


class GitError(Exception):
    """Git is missing, or it refused a command."""


def git(root, *arguments):
    environment = {key: value for key, value in os.environ.items() if key not in GIT_LOCATION}
    command = ["git", "-c", "i18n.logOutputEncoding=UTF-8", *arguments]
    try:
        result = subprocess.run(command, cwd=root, env=environment, stdin=subprocess.DEVNULL, capture_output=True)
    except FileNotFoundError:
        raise GitError("git is not installed") from None
    if result.returncode != 0:
        reason = " ".join(result.stderr.decode("utf-8", "replace").split())
        raise GitError(f"git {arguments[0]} failed: {reason}")
    return result.stdout.decode("utf-8", "replace")


# ---------------------------------------------------------------- text


def line_at(text, position):
    """Return (line number, the line) at a position, short and safe to print."""
    start = text.rfind("\n", 0, position) + 1
    end = text.find("\n", position)
    line = text[start:] if end < 0 else text[start:end]
    return text.count("\n", 0, position) + 1, shorten(line)


def shorten(line):
    line = "".join(letter if letter.isprintable() else " " for letter in line).strip()
    return line if len(line) <= LONGEST_LINE else line[: LONGEST_LINE - 3] + "..."


def text_hits(text, made_by_pattern):
    """Yield (position, what is wrong) for the patterns that count in every text."""
    for match in TRAILER.finditer(text):
        if ANY_NAME.search(match.group("value")):
            yield match.start(), "co-author trailer names an AI assistant or a bot"
    for match in made_by_pattern.finditer(text):
        yield match.start(), "names an AI assistant or a bot as the maker"


def message_hits(message):
    yield from text_hits(message, MADE_BY_IN_MESSAGES)
    for match in SESSION_LINE.finditer(message):
        yield match.start(), "session line of an AI assistant"
    for match in SESSION_LINK.finditer(message):
        yield match.start(), "link to a session with an AI assistant"


def subject_problem(message):
    """Return what is wrong with the first line of a commit message, or None."""
    subject = message.lstrip("\n").split("\n", 1)[0]
    if not SUBJECT.fullmatch(subject):
        return f"subject is not 'type: what it does' (types: {', '.join(TYPES)})"
    if len(subject) > LONGEST_SUBJECT:
        return f"subject has {len(subject)} characters, at most {LONGEST_SUBJECT} are allowed"
    return None


def is_bot(text):
    lowered = text.lower()
    return bool(ANY_NAME.search(text)) or any(account in lowered for account in BOT_ACCOUNTS)


# ---------------------------------------------------------------- commits and files


def check_commits(root, selection):
    """Return (number of commits, problems)."""
    log = git(
        root,
        "log",
        "-z",
        "--no-color",
        "--no-show-signature",
        "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B",
        selection,
        "--",
    )
    problems = []
    commits = [record for record in log.split("\0") if record.strip()]
    for record in commits:
        commit, parents, author, author_mail, committer, committer_mail, message = record.split("\x1f", 6)
        short = commit.strip()[:10]
        for role, name, mail in (("author", author, author_mail), ("committer", committer, committer_mail)):
            if is_bot(name) or is_bot(mail):
                problems.append(f"{short} {role} is an AI assistant or a bot: {shorten(f'{name} <{mail}>')}")
            # The owner commits under an address that names no mailbox. Other people choose their own.
            if name.strip() == OWNER and not mail.strip().lower().endswith(OWNER_MAIL_ENDS):
                problems.append(f"{short} {role} {OWNER} must use an address that ends in {OWNER_MAIL_ENDS}")
        # Git and GitHub write the subject of a merge commit themselves.
        wrong = None if " " in parents else subject_problem(message)
        if wrong:
            problems.append(f"{short} {wrong}: {line_at(message.lstrip(chr(10)), 0)[1]}")
        for position, what in message_hits(message):
            problems.append(f"{short} {what}: {line_at(message, position)[1]}")
    return len(commits), problems


def people(value, inside=False):
    """Yield every name and e-mail in the person fields of a manifest."""
    if isinstance(value, str):
        if inside:
            yield value
    elif isinstance(value, list):
        for item in value:
            yield from people(item, inside)
    elif isinstance(value, dict):
        for key, item in value.items():
            if key.lower() in PERSON_KEYS:
                yield from people(item, True)
            elif not inside or key.lower() in ("name", "email") or not isinstance(item, str):
                yield from people(item, inside)


def check_files(root):
    """Return (number of files, problems)."""
    listed = git(root, "ls-files", "-z", "--", *TEXT_FILES, *MANIFESTS)
    problems = []
    count = 0
    for name in sorted(set(filter(None, listed.split("\0")))):
        try:
            text = (root / name).read_bytes().decode("utf-8", "replace").replace("\r\n", "\n")
        except FileNotFoundError:
            continue  # deleted, but not committed yet
        count += 1
        for position, what in text_hits(text, MADE_BY_IN_FILES):
            number, line = line_at(text, position)
            problems.append(f"{name}:{number} {what}: {line}")
        if name in MANIFESTS:
            try:
                manifest = json.loads(text)
            except ValueError as error:
                problems.append(f"{name}: not valid JSON: {error}")
                continue
            for person in people(manifest):
                if is_bot(person):
                    problems.append(f"{name} names an AI assistant or a bot as author: {shorten(person)}")
    return count, problems


def check_tags(root):
    """Tagger and message of every annotated tag. A lightweight tag has neither."""
    listing = git(
        root,
        "for-each-ref",
        "--format=%(objecttype)%1f%(refname:short)%1f%(taggername)%1f%(taggeremail)%1f%(contents)%00",
        "refs/tags",
    )
    problems = []
    for record in listing.split("\0"):
        if not record.strip():
            continue
        kind, name, tagger, mail, message = record.lstrip("\n").split("\x1f", 4)
        if kind != "tag":
            continue
        if is_bot(tagger) or is_bot(mail):
            problems.append(f"tag {name} tagger is an AI assistant or a bot: {shorten(f'{tagger} {mail}')}")
        for position, what in message_hits(message):
            problems.append(f"tag {name} {what}: {line_at(message, position)[1]}")
    return problems


def run(root, selection):
    commits, problems = check_commits(root, selection)
    problems += check_tags(root)
    files, in_files = check_files(root)
    problems += in_files
    if git(root, "rev-parse", "--is-shallow-repository").strip() == "true":
        print("note: this is a shallow clone, commits that are not in it were not checked", file=sys.stderr)
    for problem in problems:
        print(problem)
    if problems:
        return 1
    if commits == 0:
        print(f"no commits to check, {files} files: clean")
    else:
        print(f"checked {commits} commits, {files} files: clean")
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="check_commits.py",
        description="Check that commit subjects follow Conventional Commits and that no AI assistant or bot is named as author.",
    )
    which = parser.add_mutually_exclusive_group()
    which.add_argument("--range", metavar="A..B", help="check only these commits, as git log reads them")
    which.add_argument("--all", action="store_true", help="check every commit of HEAD and all refs (the default)")
    parser.add_argument("--root", default=Path(__file__).resolve().parent.parent, help="repository root (default: the parent of tools/)")
    args = parser.parse_args(argv)
    root = Path(args.root)
    if not root.is_dir():
        parser.error(f"--root {args.root}: no such folder")
    if args.range == "--all":  # what the plan step says when the range is not known
        args.range = None
    if args.range is not None and (not args.range or args.range.startswith("-")):
        parser.error(f"--range {args.range!r} is not a range of commits")
    if not (root / ".git").exists():
        parser.error(f"{args.root} is not the root of a git repository")
    try:
        return run(root, args.range or "--all")
    except GitError as error:
        print(error, file=sys.stderr)
        return 2
    except OSError as error:
        print(f"{error.filename}: {error.strerror}")
        return 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
