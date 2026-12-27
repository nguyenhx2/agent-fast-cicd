"""Check that the language versions of the documents stay in step.

    python tools/check_docs.py
    python tools/check_docs.py --allow-missing    for work in progress

The first file of a group is the source. Every other file of the group must have
the same headings, the same code blocks, the same links and the same numbers.
Every file must also have working relative links and no "{{TODO" left in it.

Anchors (the part after "#") are not checked: they follow the translated headings.

Exit codes: 0 clean, 1 a check failed, 2 wrong use.
"""

import sys
from os.path import abspath, dirname

# Keep this folder off the import path, so that a tool here can never stand in for a
# standard library module of the same name.
_HERE = dirname(abspath(__file__))
sys.path[:] = [entry for entry in sys.path if abspath(entry or ".") != _HERE]

import argparse
import os
import posixpath
import re
from collections import Counter
from pathlib import Path
from urllib.parse import unquote

GROUPS = (
    ("README.md", "README.vi.md", "README.ja.md"),
    ("docs/guide.md", "docs/guide.vi.md", "docs/guide.ja.md"),
)
SOURCE_OF = {name: group[0] for group in GROUPS for name in group}

# A fence may stand in a list (indented) or in a quote (after ">").
FENCE = re.compile(r"[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})(.*)")
HEADING = re.compile(r"^ {0,3}(#{1,6})(?=[ \t]|$)", re.MULTILINE)
COMMENT = re.compile(r"<!--.*?-->", re.DOTALL)
# Blocks that a tool writes from a data file; they are compared as a whole, not word by word.
MARKER = re.compile(r"<!--\s*((?:numbers|history):[^:\s]*):(begin|end)\s*-->")
# Code inside a line, which may wrap but never crosses an empty line.
CODE_SPAN = re.compile(r"(?<!`)(`+)(?!`)((?:(?!\n[ \t]*\n).)+?)(?<!`)\1(?!`)", re.DOTALL)
LINK = re.compile(
    r"\]\(\s*(?:<(?P<angle>[^<>\n]*)>|(?P<plain>[^\s()<>]*(?:\([^\s()]*\)[^\s()]*)*))"
    r"(?:\s+(?:\"[^\"]*\"|'[^']*'|\([^()]*\)))?\s*\)"
    r"|\b(?:src|href)\s*=\s*(?:\"(?P<double>[^\"]*)\"|'(?P<single>[^']*)')",
    re.IGNORECASE,
)
SCHEME = re.compile(r"[A-Za-z][A-Za-z0-9+.-]+:|//")
# 40.6 in English is 40,6 in Vietnamese, and 1,200 is 1.200: both separators count as one sign.
NUMBER = re.compile(r"[0-9]+(?:[.,][0-9]+)*")
FULL_WIDTH_DIGIT = re.compile("[\uff10-\uff19]")
UNFINISHED = "{{TODO"


def blank(text, start, end):
    """Replace a part of the text by spaces, so that every position and line stays."""
    return text[:start] + re.sub(r"[^\n]", " ", text[start:end]) + text[end:]


def line_of(text, position):
    return text.count("\n", 0, position) + 1


def split_code_blocks(text):
    """Return (text with the fenced blocks blanked, [(block, line)], line of an open fence)."""
    prose, blocks = [], []
    block, fence, start = [], None, 0
    for number, line in enumerate(text.split("\n"), 1):
        match = FENCE.match(line)
        if fence is None:
            # An opening line with a backtick after the fence is code inside a line.
            if match and not (match.group(1)[0] == "`" and "`" in match.group(2)):
                block, fence, start = [line], match.group(1), number
                prose.append(" " * len(line))
            else:
                prose.append(line)
            continue
        block.append(line)
        prose.append(" " * len(line))
        if match and match.group(1).startswith(fence) and not match.group(2).strip():
            blocks.append(("\n".join(block), start))
            fence = None
    if fence is not None:
        blocks.append(("\n".join(block), start))
        return "\n".join(prose), blocks, start
    return "\n".join(prose), blocks, None


class Document:
    """The parts of one file that must be the same in every language."""

    def __init__(self, name, text):
        self.name = name
        self.problems = []
        if "\r\n" in text:
            self.problems.append(f"{name}: has CRLF line endings, LF is needed")
            text = text.replace("\r\n", "\n")
        prose, self.blocks, open_fence = split_code_blocks(text)
        if open_fence is not None:
            self.problems.append(f"{name}:{open_fence}: code block is never closed")

        markers = list(MARKER.finditer(prose))
        self.markers = [(f"{m.group(1)}:{m.group(2)}", line_of(prose, m.start())) for m in markers]
        generated = list(self.generated_blocks(markers, prose))

        visible = prose
        for match in COMMENT.finditer(prose):
            visible = blank(visible, *match.span())
        self.headings = [(m.group(1), line_of(visible, m.start())) for m in HEADING.finditer(visible)]

        without_code = visible
        for match in CODE_SPAN.finditer(visible):
            without_code = blank(without_code, *match.span())
        counted = visible
        self.links = []  # all of them must work
        self.own_links = []  # those outside generated blocks must be the same in every language
        for match in LINK.finditer(without_code):
            group = match.lastgroup
            link = (match.group(group), line_of(visible, match.start(group)))
            self.links.append(link)
            if not any(begin <= match.start() < end for begin, end in generated):
                self.own_links.append(link)
            counted = blank(counted, *match.span(group))
        for begin, end in generated:
            counted = blank(counted, begin, end)
        # A single digit is left out: one language writes "three modes", the next "3つのモード".
        self.numbers = Counter(
            number.replace(",", ".") for number in NUMBER.findall(counted) if len(number) > 1
        )

        for number, line in enumerate(text.split("\n"), 1):
            if FULL_WIDTH_DIGIT.search(line):
                self.problems.append(f"{name}:{number}: full-width digit, write it as 0-9")
            if UNFINISHED in line:
                self.problems.append(f"{name}:{number}: {UNFINISHED} is left")

    def generated_blocks(self, markers, prose):
        opened = None
        for marker in markers:
            block, edge = marker.groups()
            if edge == "begin" and opened is None:
                opened = marker
            elif edge == "end" and opened is not None and opened.group(1) == block:
                yield opened.end(), marker.start()
                opened = None
            else:
                line = line_of(prose, marker.start())
                self.problems.append(f"{self.name}:{line}: {block}:{edge} has no partner")
        if opened is not None:
            line = line_of(prose, opened.start())
            self.problems.append(f"{self.name}:{line}: {opened.group(1)}:begin has no partner")


def repository_path(name, target):
    """Path of a relative link target from the repository root, without query and anchor."""
    path = unquote(re.split(r"[?#]", target, maxsplit=1)[0])
    if not path:
        return name
    folder = "" if path.startswith("/") else posixpath.dirname(name)
    return posixpath.normpath(posixpath.join(folder, path.lstrip("/") or "."))


def common_target(name, target):
    """Write a link target the way it reads in the source language."""
    if not SCHEME.match(target):
        path = repository_path(name, target)
        if path in SOURCE_OF:
            return SOURCE_OF[path]
    path, rest = re.fullmatch(r"([^?#]*)(.*)", target, re.DOTALL).groups()
    folder, slash, file = path.rpartition("/")
    if folder.endswith(("/", ":")):  # "https://host": there is no file name to change
        return target
    return folder + slash + re.sub(r"\.(?:vi|ja)(?=\.)", "", file) + rest


def exists(root, path):
    """True when the path exists with exactly this spelling, also on Windows and macOS."""
    folder = root
    for part in path.split("/"):
        if part == ".":
            continue
        try:
            if part not in os.listdir(folder):
                return False
        except (FileNotFoundError, NotADirectoryError):
            return False
        folder = folder / part
    return True


def check_links(root, document, allow_missing):
    for target, line in document.links:
        at = f"{document.name}:{line}"
        if not target:
            yield f"{at}: empty link target"
        elif not SCHEME.match(target):
            path = repository_path(document.name, target)
            if path == ".." or path.startswith("../"):
                yield f"{at}: link {target} leaves the repository"
            elif not exists(root, path) and not (allow_missing and path in SOURCE_OF):
                yield f"{at}: link {target} does not exist"


def compare_lists(what, source, other, source_items, other_items):
    """Give one line for the first difference between two lists of (value, line)."""
    if [value for value, _ in source_items] == [value for value, _ in other_items]:
        return
    text = f"{other.name}: {what}s differ from {source.name}"
    if len(source_items) != len(other_items):
        text += f" ({len(other_items)} instead of {len(source_items)})"
    for number, (expected, actual) in enumerate(zip(source_items, other_items), 1):
        # A block marked `text` holds words for a person, such as example requests, and is translated.
        if expected[0].split("\n", 1)[0].strip().lower().endswith("text") and actual[0].split("\n", 1)[0] == expected[0].split("\n", 1)[0]:
            continue
        if expected[0] != actual[0]:
            yield (
                f"{text}: {what} {number} is {actual[0]} (line {actual[1]}),"
                f" expected {expected[0]} (line {expected[1]})"
            )
            return
    if len(source_items) > len(other_items):
        value, line = source_items[len(other_items)]
        yield f"{text}: {value} (line {line} of {source.name}) is missing"
    else:
        value, line = other_items[len(source_items)]
        yield f"{text}: {value} (line {line}) is not in {source.name}"


def compare_blocks(source, other):
    if len(source.blocks) != len(other.blocks):
        yield (
            f"{other.name}: code blocks differ from {source.name}:"
            f" {len(other.blocks)} instead of {len(source.blocks)}"
        )
        return
    for number, (expected, actual) in enumerate(zip(source.blocks, other.blocks), 1):
        # A block marked `text` holds words for a person, such as example requests, and is translated.
        if expected[0].split("\n", 1)[0].strip().lower().endswith("text") and actual[0].split("\n", 1)[0] == expected[0].split("\n", 1)[0]:
            continue
        if expected[0] != actual[0]:
            yield (
                f"{other.name}:{actual[1]}: code block {number} is not identical to"
                f" the one in {source.name} (line {expected[1]})"
            )


def compare_numbers(source, other):
    missing = source.numbers - other.numbers
    extra = other.numbers - source.numbers
    parts = []
    for word, numbers in (("missing", missing), ("not in the source", extra)):
        if numbers:
            listed = sorted(numbers.elements(), key=lambda number: (float(number), number))
            parts.append(f"{word}: {', '.join(listed)}")
    if parts:
        yield f"{other.name}: numbers differ from {source.name}: {'; '.join(parts)}"


def compare(source, other):
    def targets(document):
        return [(common_target(document.name, target), line) for target, line in document.own_links]

    yield from compare_lists("heading", source, other, source.headings, other.headings)
    yield from compare_blocks(source, other)
    yield from compare_lists("link", source, other, targets(source), targets(other))
    yield from compare_lists("numbers marker", source, other, source.markers, other.markers)
    yield from compare_numbers(source, other)


def run(root, allow_missing):
    problems = []
    checked = 0
    for group in GROUPS:
        documents = {}
        for name in group:
            try:
                text = (root / name).read_bytes().decode("utf-8")
            except FileNotFoundError:
                if not allow_missing:
                    problems.append(f"{name}: missing")
                continue
            except UnicodeDecodeError:
                problems.append(f"{name}: not valid UTF-8")
                continue
            document = documents[name] = Document(name, text)
            checked += 1
            problems += document.problems
            problems += check_links(root, document, allow_missing)
        source = documents.pop(group[0], None)
        if source is not None:
            for other in documents.values():
                problems += compare(source, other)
    for problem in problems:
        print(problem)
    if problems:
        return 1
    print(f"check_docs: {checked} documents in step")
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="check_docs.py", description="Check that the language versions of the documents stay in step."
    )
    parser.add_argument("--allow-missing", action="store_true", help="accept a language version that does not exist yet")
    parser.add_argument("--root", default=dirname(_HERE), help="repository root (default: the parent of tools/)")
    args = parser.parse_args(argv)
    root = Path(args.root)
    if not root.is_dir():
        parser.error(f"--root {args.root}: no such folder")
    try:
        return run(root, args.allow_missing)
    except OSError as error:
        print(f"{error.filename}: {error.strerror}")
        return 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
