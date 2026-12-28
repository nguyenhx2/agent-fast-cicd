# Lanes: which change runs which job

The plan (`plan.mjs`) reads `.github/fast-cicd.json`. The lanes are data in that file, so changing
them needs no change of code, and `plan.mjs check` can test them.

```json
{
  "workflow": "ci.yml",
  "defaultBranch": "main",
  "budgetMinutes": 10,
  "jobs": {
    "web": { "inputs": ["apps/web/**", "packages/**"] },
    "api": { "inputs": ["apps/api/**", "packages/**", "apps/web/lib/rights.ts"] },
    "scan": {},
    "report": { "fullOnly": true }
  },
  "lanes": [
    { "name": "pipeline", "match": [".github/**", "ci/**", "package-lock.json", "Dockerfile"], "jobs": "all" },
    { "name": "shared", "match": ["packages/**"], "jobs": ["web", "api", "scan"] },
    { "name": "read-by-api-check", "match": ["apps/web/lib/rights.ts"], "jobs": ["web", "api", "scan"] },
    { "name": "web", "match": ["apps/web/**"], "jobs": ["web", "scan"] },
    { "name": "api", "match": ["apps/api/**"], "jobs": ["api", "scan"] },
    { "name": "text", "match": ["**/*.md", "docs/**/*.png", "docs/**/*.svg"], "jobs": [] }
  ]
}
```

Further keys, all optional:

| Key | Meaning |
|---|---|
| `form` | `"jobs"` (default): each name under `jobs` is a job of the workflow. `"steps"`: one job holds everything and each name is a step with that id (`runners-and-caches.md`, "One job or several") |
| `always` | Names the gate requires with success in every run, whatever the plan says: in the form `steps` the ids of the secret scan, the proof of the commit and the clean step; in the form `jobs` jobs that never depend on the plan. Deleting or switching off one of them turns the gate and the audit red, because the list is here and not in the workflow that is judged |
| `jobs.<name>.parts` | Form `steps` only: the job consists of exactly the steps `<name>__<part>`. A missing part and a part that is not listed are both red |
| `private` | `true` states that the repository is private and takes no pull requests from outside. Without it the audit refuses a self-hosted runner in a workflow that runs on pull requests |
| `budgetMinutes` | A target for the wait on a pull request; the gate prints the real time beside it |

Unknown keys are refused, so a misspelled `inputs` or `always` cannot pass in silence.

## Rules

- **First match wins**, lane by lane, pattern by pattern. Put the narrow lane before the wide one.
  The jobs of all changed files add up.
- **A path no lane matches runs everything**, full-only jobs included. So does a lane with
  `"jobs": "all"`. Use that lane for the pipeline itself: workflows, the kit, the lanes file,
  scanner configuration, lock files, root manifests, Dockerfiles, toolchain versions.
- **A lane that runs nothing lists file types or single files, never a folder.** `docs/**/*.md` is
  allowed, `docs/**` is refused by the configuration loader. "Too small to test" is a list of file
  types. It is never a number of lines or somebody's judgement.
- `inputs` declare what a job reads. `plan.mjs check` fails when a tracked file that is an input
  of a job falls into a lane that does not run the job. This is how the trap "a check reads files of
  another package" (KI-12) stays closed. Fill it by opening each check script; a search of the test
  sources for paths they open finds more than a manual look, and still misses paths built at run
  time.
- `fullOnly` jobs run only when everything runs: the scheduled run, a manual full run, a
  pipeline change, an unknown path. Use it for work whose result does not decide a merge.
- Patterns are matched against the whole path with `/`. `*` stays inside one segment, `**` is
  whole segments, `?` one character. `*.md` is a Markdown file in the root; `**/*.md` is one
  anywhere.

## What the plan compares

| Event | Base | When there is none |
|---|---|---|
| `pull_request` | first parent of the merge commit GitHub checks out | everything |
| `push` to a branch | head of the last successful push run of this workflow on the branch, if it is an ancestor | everything, whole history scanned |
| `schedule` | none: everything, nothing reused | |
| `workflow_dispatch` | everything by default; with `FAST_CICD_MODE=auto` the merge base with the default branch | everything |
| anything else (`merge_group`, tags) | none: everything | |

A pull request is compared with its base branch, so a documents-only commit on a pull request that also
changes code runs the checks for that code again.

Changed files come from `git diff --name-only -z --no-renames`: names arrive unquoted whatever
characters they hold, and a moved file counts for its old and its new lane.

No state is kept on a runner. A state folder would be one more thing a pull request could write to
on a shared machine, and it is lost with the runner.

## Reuse of a tree that passed

When the gate passes it uploads a small artifact named `fast-cicd-passed-<tree hash>`. On a later
push the plan asks for an artifact with exactly that name and reuses a job only if all of this
holds: the artifact is not expired; it was uploaded by a run of this repository and not of a fork;
that run is a finished success of this workflow file on `pull_request` or `push`; and the job is
listed as succeeded among the jobs of that run. A job that was skipped there proves nothing here.

A `pull_request` run uses the workflow file of its merge commit, so one for another base can run a
file that nobody reviewed. The plan therefore reads the pull requests of the run's branch, with
`pull-requests: read`. Each one that was open when the run started must go into the branch of this
push and must never have had another base (KI-76). Otherwise the jobs run, and the plan says why.

Limits, stated plainly:

- Only push runs reuse. A pull request is always tested itself.
- The tree must be identical. If the base moved between the pull-request run and the merge, the
  tree differs and everything selected runs.
- The secret scan is never reused: the tree can be the same while the history differs.
- The record expires with the artifact (14 days in the template).
- Whoever can push a branch to the repository can make a run of the workflow upload such a record.
  The check of the base closes the way through another base, but reuse is still no proof against an
  insider. A scheduled full run reuses nothing.
- A branch with 100 pull requests or more gets no reuse, because the plan reads one page.
- A reuse that ships what the pull-request run built, a bundle for a deploy, needs more: a record
  named after every value the build freezes in, the same check of the base, and an expiry margin
  (`cd.md`, "Ship what the pull request built"; KI-76, KI-77, KI-79).
- There is a design without an artifact: compare the tree of a merge commit with the tree of its
  second parent and ask for a successful pull-request run of that commit. It covers merge commits
  only. The artifact design also covers squash and rebase merges.

## Commands

```text
node ci/plan.mjs check          # configuration sound, inputs reach their jobs
node ci/plan.mjs lanes          # tracked files per lane; --all lists every file, --json for programs
node ci/plan.mjs why <path>...  # lane and jobs of given paths
```

Read `lanes` after every change of the file. A lane that holds no file is reported by `check`.
