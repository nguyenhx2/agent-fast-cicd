"""Check a version, build the release files, print the release notes.

    python tools/release.py check [X.Y.Z]
    python tools/release.py build X.Y.Z [--out dist]
    python tools/release.py notes X.Y.Z

check   the two manifests, the skill front matter and the changelog must carry the
        version. Without a version they must agree with each other.
build   runs the check, then writes fast-cicd-X.Y.Z.zip, SHA256SUMS and notes.md.
        The same files give the same zip, byte for byte.
notes   prints the changelog section of the version.

Exit codes: 0 clean, 1 a check failed, 2 wrong use.
"""

import sys
from os.path import abspath, dirname

# Keep this folder off the import path, so that a tool here can never stand in for a
# standard library module of the same name.
_HERE = dirname(abspath(__file__))
sys.path[:] = [entry for entry in sys.path if abspath(entry or ".") != _HERE]

import argparse
import hashlib
import io
import json
import os
import re
import subprocess
import zipfile
from pathlib import Path

PACKAGE = "fast-cicd"
PLUGIN = "fast-cicd/.claude-plugin/plugin.json"
MARKETPLACE = ".claude-plugin/marketplace.json"
SKILL = "fast-cicd/SKILL.md"
CHANGELOG = "CHANGELOG.md"
COPIED_FROM_ROOT = ("LICENSE.md", "NOTICE.md", CHANGELOG)
# The plugin folder is installed without the rest of the repository, so it carries its own copies.
NOTICES = ("LICENSE.md", "NOTICE.md")
TEXT_SUFFIXES = (".md", ".mjs", ".py", ".json", ".yml", ".sh")

SEMVER = re.compile(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}")
SKILL_VERSION = re.compile(r'  version: "([^"]*)"\s*')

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


class Problem(Exception):
    """A check that failed, with the line to print."""


# ---------------------------------------------------------------- versions


def read_text(root, name):
    try:
        text = (root / name).read_bytes().decode("utf-8")
    except FileNotFoundError:
        raise Problem(f"{name}: missing") from None
    except UnicodeDecodeError:
        raise Problem(f"{name}: not valid UTF-8") from None
    return text.replace("\r\n", "\n")


def read_json(root, name):
    try:
        return json.loads(read_text(root, name))
    except ValueError as error:
        raise Problem(f"{name}: not valid JSON: {error}") from None


def plugin_version(root):
    data = read_json(root, PLUGIN)
    return data.get("version") if isinstance(data, dict) else None


def marketplace_version(root):
    try:
        return read_json(root, MARKETPLACE)["plugins"][0]["version"]
    except (KeyError, IndexError, TypeError):
        return None


def skill_version(root):
    lines = read_text(root, SKILL).split("\n")
    if lines[0].rstrip() != "---":
        raise Problem(f"{SKILL}: no front matter")
    in_metadata = False
    for line in lines[1:]:
        if line.rstrip() == "---":
            break
        if line.strip() and not line.startswith((" ", "#")):
            in_metadata = line.rstrip() == "metadata:"
        match = SKILL_VERSION.fullmatch(line)
        if in_metadata and match:
            return match.group(1)
    raise Problem(f'{SKILL}: the front matter has no line `  version: "X.Y.Z"` under `metadata:`')


VERSION_READERS = ((PLUGIN, plugin_version), (MARKETPLACE, marketplace_version), (SKILL, skill_version))


def changelog_section(text, version):
    """Return the text under the heading of one version."""
    number = re.escape(version)
    heading = re.compile(rf"## (?:\[{number}\]|{number})(?: - [0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}})?\s*")
    sections = []
    inside = False
    fence = None
    for line in text.split("\n"):
        mark = re.match(r"\s*(`{3,}|~{3,})", line)
        if fence is None and line.startswith("## "):
            inside = bool(heading.fullmatch(line))
            if inside:
                sections.append([])
            continue
        if mark and fence is None:
            fence = mark.group(1)
        elif mark and mark.group(1).startswith(fence):
            fence = None
        if inside:
            sections[-1].append(line)
    if not sections:
        raise Problem(f"{CHANGELOG}: no section `## {version}`")
    if len(sections) > 1:
        raise Problem(f"{CHANGELOG}: {len(sections)} sections for {version}")
    section = "\n".join(sections[0]).strip("\n")
    if not section.strip():
        raise Problem(f"{CHANGELOG}: the section for {version} is empty")
    return section + "\n"


def notes(root, version):
    return changelog_section(read_text(root, CHANGELOG), version)


def check(root, wanted):
    """Return (version, problems). Without a wanted version, the files must agree."""
    problems = []
    found = {}
    for name, read in VERSION_READERS:
        try:
            version = read(root)
        except Problem as problem:
            problems.append(str(problem))
            continue
        if not isinstance(version, str) or not SEMVER.fullmatch(version):
            problems.append(f"{name}: version must be X.Y.Z, not {version!r}")
            continue
        found[name] = version
    if wanted is None:
        if len(set(found.values())) > 1:
            listed = ", ".join(f"{name} {version}" for name, version in found.items())
            problems.append(f"the versions differ: {listed}")
        if problems:
            return None, problems
        wanted = found[PLUGIN]
    for name, version in found.items():
        if version != wanted:
            problems.append(f"{name}: version is {version}, expected {wanted}")
    try:
        notes(root, wanted)
    except Problem as problem:
        problems.append(str(problem))
    problems.extend(notice_problems(root))
    return wanted, problems


def notice_problems(root):
    """The licence and the notice must be in the root and, identical, in the plugin folder."""
    problems = []
    for name in NOTICES:
        copy = f"{PACKAGE}/{name}"
        if not (root / name).is_file():
            problems.append(f"{name}: missing, a release must carry it")
        elif not (root / copy).is_file():
            problems.append(f"{copy}: missing, the plugin folder must carry a copy of {name}")
        elif (root / copy).read_bytes() != (root / name).read_bytes():
            problems.append(f"{copy}: differs from {name}")
    return problems


# ---------------------------------------------------------------- package


def tracked_files(root):
    """Return {path: executable} of the files that git tracks in the skill folder."""
    environment = {key: value for key, value in os.environ.items() if key not in GIT_LOCATION}
    command = ["git", "ls-files", "-s", "-z", "--", PACKAGE]
    try:
        result = subprocess.run(command, cwd=root, env=environment, stdin=subprocess.DEVNULL, capture_output=True)
    except FileNotFoundError:
        raise Problem("git is not installed, it is needed to list the tracked files") from None
    if result.returncode != 0:
        raise Problem(f"git ls-files failed: {' '.join(result.stderr.decode('utf-8', 'replace').split())}")
    files = {}
    for record in result.stdout.split(b"\0"):
        if not record:
            continue
        about, path = record.split(b"\t", 1)
        mode = about.split(b" ", 1)[0]
        name = os.fsdecode(path)
        if mode not in (b"100644", b"100755"):
            raise Problem(f"{name}: is a link or a submodule, only plain files can be packaged")
        files[name] = mode == b"100755"
    return files


def files_on_disk(root):
    """Return {path: False} of the files in the skill folder, for a root without git."""
    files = {}
    for folder, folders, names in os.walk(root / PACKAGE):
        folders[:] = [name for name in folders if name != "__pycache__"]
        for name in folders + names:
            path = Path(folder, name)
            relative = path.relative_to(root).as_posix()
            if path.is_symlink():
                raise Problem(f"{relative}: is a link, only plain files can be packaged")
            if name in names and name != ".DS_Store" and not name.endswith(".pyc"):
                files[relative] = False
    return files


def collect(root):
    """Return the sorted list of (name in the zip, path in the repository, content, mode)."""
    listed = tracked_files(root) if (root / ".git").exists() else files_on_disk(root)
    if not listed:
        raise Problem(f"{PACKAGE}/: no files to package (in a git repository only tracked files count)")
    contents = {}
    sources = {}
    for name in listed:
        try:
            contents[name] = (root / name).read_bytes()
        except FileNotFoundError:
            raise Problem(f"{name}: tracked by git but missing on disk") from None
    for name in COPIED_FROM_ROOT:
        if not (root / name).is_file():
            continue
        content = (root / name).read_bytes()
        target = f"{PACKAGE}/{name}"
        if contents.get(target, content) != content:
            raise Problem(f"{target}: differs from {name}, which would replace it in the package")
        contents[target] = content
        sources[target] = name
    entries = []
    for name in sorted(contents):
        executable = listed.get(name, False) or contents[name].startswith(b"#!")
        entries.append((name, sources.get(name, name), contents[name], 0o755 if executable else 0o644))
    return entries


def zip_bytes(entries):
    """Pack the entries. Nothing of the machine or the time gets into the result."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, _, content, mode in entries:
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.create_system = 3  # Unix, so that the permissions count on every platform
            info.external_attr = (0o100000 | mode) << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, content, compresslevel=9)
    return buffer.getvalue()


def build(root, version, out):
    _, problems = check(root, version)
    if problems:
        return report(problems)
    entries = collect(root)
    for _, source, content, _ in entries:
        if source.lower().endswith(TEXT_SUFFIXES) and b"\r\n" in content:
            problems.append(f"{source}: has CRLF line endings, LF is needed")
    if problems:
        return report(problems)

    package = zip_bytes(entries)
    archive = f"{PACKAGE}-{version}.zip"
    digest = hashlib.sha256(package).hexdigest()
    out.mkdir(parents=True, exist_ok=True)
    (out / archive).write_bytes(package)
    (out / "SHA256SUMS").write_bytes(f"{digest}  {archive}\n".encode("utf-8"))
    (out / "notes.md").write_bytes(notes(root, version).encode("utf-8"))
    print(f"wrote {archive} ({len(entries)} files), SHA256SUMS and notes.md to {out}")
    return 0


# ---------------------------------------------------------------- command line


def report(problems):
    for problem in problems:
        print(problem)
    return 1


def semver(text):
    if not SEMVER.fullmatch(text):
        raise argparse.ArgumentTypeError(f"{text!r} is not a version of the form X.Y.Z")
    return text


def main(argv=None):
    root_help = "repository root (default: the parent of tools/)"
    parser = argparse.ArgumentParser(
        prog="release.py", description="Check a version, build the release files, print the release notes."
    )
    parser.add_argument("--root", default=dirname(_HERE), help=root_help)
    # Accept --root after the command too, without losing one that came before it.
    shared = argparse.ArgumentParser(add_help=False)
    shared.add_argument("--root", default=argparse.SUPPRESS, help=root_help)
    commands = parser.add_subparsers(dest="command", required=True, metavar="command")

    command = commands.add_parser("check", parents=[shared], help="check that every file carries the version")
    command.add_argument("version", nargs="?", type=semver, metavar="X.Y.Z")
    command = commands.add_parser("build", parents=[shared], help="check, then write the release files")
    command.add_argument("version", type=semver, metavar="X.Y.Z")
    command.add_argument("--out", default="dist", help="output folder, relative to the root (default: dist)")
    command = commands.add_parser("notes", parents=[shared], help="print the changelog section of the version")
    command.add_argument("version", type=semver, metavar="X.Y.Z")

    args = parser.parse_args(argv)
    root = Path(args.root)
    if not root.is_dir():
        parser.error(f"--root {args.root}: no such folder")
    try:
        if args.command == "build":
            return build(root, args.version, root / args.out)
        if args.command == "notes":
            print(notes(root, args.version), end="")
            return 0
        version, problems = check(root, args.version)
        if problems:
            return report(problems)
        print(f"release: every file carries {version}")
        return 0
    except Problem as problem:
        return report([problem])
    except OSError as error:
        return report([f"{error.filename}: {error.strerror}"])


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
