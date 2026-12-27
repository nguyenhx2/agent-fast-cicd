# Contributing

The skill changes other people's pipelines. Two questions decide about a change: can a pipeline built
with it pass although something is broken, and is it still as fast as before?

## Setup

You need Git, Node.js 20 or newer and Python 3.9 or newer. There is nothing to install. With Docker
the scan tests also run against the real scanner.

## Run the checks

One command runs everything CI runs, side by side:

```text
node fast-cicd/scripts/tasks.mjs
```

Single parts:

```text
node --test                                                # the kit, against throwaway repositories and a fake API
python -B -m unittest discover -s tests -p "test_*.py"     # the timing script and the repository tools
node fast-cicd/scripts/audit.mjs .github/workflows/ci.yml  # can this workflow pass wrongly?
python -B tools/check_docs.py                              # the language versions are in step
python -B tools/check_commits.py                           # commit subjects and authors
```

Set `FAST_CICD_TEST_DOCKER=1` to include the tests against the real scanner.

## Commits

Subjects follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/), at most 72
characters:

```text
feat(plan): reuse the result of an identical tree
fix(gate): refuse a cancelled job
docs: explain the lanes
```

Types: `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `build`, `ci`, `chore`, `revert`. A `!`
before the colon marks a change that breaks existing pipelines.

Author and committer are people. No co-author line for an AI or a bot, no "generated with" line and no
session link, in commits, tags, changelog or release notes. CI checks both rules.

## Rules for a change

- **Test the refusal.** A change to a script that decides something comes with a test in which it must
  say no.
- **No dependencies.** The scripts are copied into other repositories.
- **Keep it generic.** Examples use neutral names. No hosts, paths, people or business terms of a real
  project.
- **Numbers go into `docs/benchmarks.md`**, one row per run, the slow and failed ones too.
- **Claims about GitHub need a source** in `fast-cicd/reference/github-facts.md`: the documentation page
  or the test you ran.
- **A new problem** goes into `fast-cicd/reference/known-issues.md` with symptom, cause, fix and what
  prevents it. The case behind it goes into `docs/history.json`; then run `python tools/history.py`.
- **English is the source.** README and user guide also exist in Vietnamese and Japanese. Translate by
  meaning. The files of the skill itself stay English.

## Releasing

1. Set the version in `fast-cicd/SKILL.md`, `fast-cicd/.claude-plugin/plugin.json` and
   `.claude-plugin/marketplace.json`, and add the section to `CHANGELOG.md`.
2. Run the `release` workflow by hand. It builds and tests everything and publishes nothing.
3. Push the tag `vX.Y.Z`. The workflow publishes exactly the files it tested, with `SHA256SUMS` and
   build provenance.
