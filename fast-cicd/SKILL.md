---
name: fast-cicd
description: >-
  Build, speed up and review CI/CD pipelines so that code ships as fast as possible without a
  weaker pipeline. Measures recorded runs, gives every minute of waiting a cause (repeated,
  irrelevant, misplaced, slow for an unknown reason, shared limit, queueing, needed), changes one thing and proves
  it with wait time and runner-minutes. Ships zero-dependency scripts: a plan that picks jobs from
  changed files, one gate that cannot end green wrongly, secret and code scans that prove they read
  everything, parallel tasks, test shards, a workflow audit. Covers deploys: approval, only what
  changed, one image promoted, health check, rollback. GitHub Actions first. Use when asked to set
  up CI/CD, make CI faster or cheaper, find why a pipeline is slow, or check whether a pipeline can
  pass although something is broken. Not for fixing one failing test or for application code review.
when_to_use: >-
  Triggers: "our CI takes 40 minutes", "make the pipeline faster", "set up CI/CD for this repo",
  "why is this job slow", "can this workflow end green wrongly", "review our GitHub Actions",
  "split the test suite", "CI runs everything for a docs change", "deploy only what changed",
  "tối ưu CI/CD", "pipeline chạy quá lâu", "dựng CI cho repo này", "CI có thể xanh sai không",
  "CI を速くしたい", "パイプラインが遅い", "CI/CD を構築して", "誤ってグリーンにならないか確認".
argument-hint: "[create|optimise|review] [workflow file or run ids]"
compatibility: "Claude Code. Scripts: Node.js 20+ (no packages), Git; ci_times.py: Python 3.9+ (standard library) and the GitHub CLI to fetch runs; scans: Docker or Podman with Linux containers, or a native gitleaks. Windows, macOS, Linux."
metadata:
  version: "0.1.1"
  updated: "2026-12-27"
  github-facts-verified: "2026-12-27"
---

# fast-cicd

Skill v0.1.1. Answer in the user's language; these instructions stay in English.

## Goal

The shortest wait from finished code to shipped code, for agents and for people, with a pipeline
that is still safe and thorough. Pipelines are often slow because they repeat what has just passed,
run checks that cannot see the change, and block on reports that decide nothing.

When speed and a check collide, find the cause of the slowness first. A check is never dropped. It
may move out of the path of a change, and then you state what is seen later and how much later.

## Must-haves

No change you make may remove one of these. `scripts/audit.mjs` checks most of them.

1. A secret scan on every run over every new commit, merge commits included. No trigger filter and
   no skip may bypass it.
2. One gate with `if: always()` that judges each job against the plan: red for failed,
   cancelled, or selected but not run. It is the only required check. With a single self-hosted
   runner the pipeline is one job and the gate is its last step, with the same rules.
3. Everything runs when the plan is unsure (unknown path, pipeline changed, no base, API silent),
   and on a timer at least weekly with nothing reused.
4. Scans prove what they read (commits, files). Exit code 0 alone proves nothing.
5. `timeout-minutes` on every job, a read-only token by default, actions pinned to a commit id.
6. Deploys: approval by a person, the image that was tested, a health check, a way back. A release
   script fails closed.

## Pick the mode

| Asked for | Mode | Read |
|---|---|---|
| A pipeline for a repository that has none, or a rebuild | create | `reference/create.md` |
| A slow or costly pipeline | optimise | `reference/optimise.md` |
| "Can this end green wrongly?", a pipeline review, or after any change of yours | review | `reference/review.md` |
| Deploy, release, rollback | add to any mode | `reference/cd.md` |

Load a reference file only when its step comes up. Before you write a rule about GitHub behaviour,
check `reference/github-facts.md`. Before you propose a fix, search `reference/known-issues.md` for
the symptom.

Further files, each for one topic: `reference/lanes.md` (configuration of the plan),
`reference/scans.md`, `reference/shards.md`, `reference/runners-and-caches.md`.

## The scripts

Copy `scripts/*.mjs` into the target repository (default folder `ci/`), and `templates/` as the
starting point. They need Node.js 20 and nothing else. Each prints one line `FAST_CICD_<KIND> {json}`
for programs; read that line instead of the log. `--help` prints the use of a script (exit code 2, so a
step that only prints it is never green).

| Script | Use |
|---|---|
| `plan.mjs` | jobs from changed files; `check`, `lanes`, `why <path>`, `diff --base <sha>` |
| `gate.mjs` | the one result, as a job or as the last step of a single job; writes the record that a tree passed |
| `scan.mjs` | `secrets` (history), `tree` (any scanner over tracked files), `cleanup` |
| `tasks.mjs` | tasks of one job side by side, ordered by what they read and write |
| `shards.mjs` | `split`, `suggest`, `verify` that each test file ran exactly once |
| `checkout.mjs` | fast checkout on a runner whose workspace survives; refuses outside CI |
| `audit.mjs` | finds ways a workflow can end green wrongly |
| `ci_times.py` | `measure` recorded runs, `simulate` other runner counts (stays on your machine) |

## How to work

- Measure before you change anything: `ci_times.py measure` on at least two recorded runs. No
  recorded runs means create mode, or ask for them.
- One change at a time, the largest gain first. After every change to a workflow run `audit.mjs` and
  `plan.mjs check`.
- Prove each guard with a denied case: plant the failure and watch the gate go red.
- Wait for a run with `gh run watch <id> --exit-status` under a time limit, and do other work
  meanwhile. A waiting script of your own must stop when it cannot read the state (KI-46).
- Work from several branches or agents: join it locally before the first push. Run the quick checks of
  the workflow there (`tasks.mjs`), then the tests that look at everything: all pages, all languages,
  all routes (KI-75).
- Do not touch runners, secrets, branch rules or deploy targets without the user's word. Do not
  push, merge or deploy for them.

## How to report

- After each change give two numbers, before and after: the wait (trigger to gate) and the
  runner-minutes. A shorter wait bought with more runner-minutes shows both. Put the number of
  runners beside them; with fewer runners a better pipeline can look slower (KI-83).
- Durations come from `ci_times.py measure`, which reads the API's timestamps. Do not add times by
  hand. Give the time of the jobs and the time from trigger to end, both from the same run.
- Mark every number as measured (date, runs, conditions), simulated or estimated. Never present a
  simulation as a result.
- State a cause only when the data support it; otherwise say that the reason was not recorded.
- Report an action only after you have read its result back: the run is green, the pull request is
  merged, the service is healthy. Never in the same step as the command.

## When to stop

- Reach a first useful change fast: the first measured cause that costs the most, fixed and proven.
- Stop when what is left is "needed" time, or when the next step would save less than about a
  tenth of the current wait, or less than it costs to build and maintain. Say what is left and why.
- Write no plan, report or document nobody asked for. The result is the changed pipeline, the two
  numbers, and a short list of what was not done.
