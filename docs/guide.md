<!-- Languages: guide.md (English, the source), guide.vi.md, guide.ja.md. tools/check_docs.py keeps them in step. -->

# User guide

[English](guide.md) | [Tiếng Việt](guide.vi.md) | [日本語](guide.ja.md)

fast-cicd is a skill for Claude Code that builds, speeds up and reviews CI/CD pipelines on GitHub Actions. This guide shows how to ask for each job, what the skill adds to your repository, and how to read the results.

## Before you start

You need Claude Code, Git, Node.js 20 or newer and Python 3.9 or newer. To read recorded runs, the skill uses the GitHub CLI (`gh`), signed in to an account that can read the repository. The scans need Docker or Podman with Linux containers. For the secret scan, a locally installed gitleaks also works.

Install the skill as described in the [README](../README.md#install). The scripts need no further packages.

## Ask for what you need

Write in your own language. The skill answers in it and picks the mode.

```text
Our CI takes 40 minutes. Find out why and make it faster.
Set up CI/CD for this repository.
Can this pipeline end green although something is broken?
```

You can also name the mode yourself:

```text
/fast-cicd optimise
/fast-cicd create
/fast-cicd review .github/workflows/ci.yml
```

### Optimise: a pipeline that is too slow

The skill measures recorded runs before it changes anything. It gives each slow part one of seven causes: repeated, irrelevant, misplaced, slow for a reason nobody looked for, a limit that all runners share, queueing, or needed. It then changes one thing at a time, the most expensive first, and reports the waiting time and the runner-minutes before and after. Each number is marked as measured, simulated or estimated.

It stops when only needed time is left, or when the next step would save less than about a tenth of the current wait. It tells you what it left alone and why.

### Create: a repository without a pipeline

The skill copies its scripts into `ci/`, writes one workflow and two small configuration files, and checks the result with its own audit. The pipeline runs only the jobs a change can affect and gives you one result to read.

### Review: can this end green wrongly?

The skill reports, with file and line, each way in which the workflow could pass although something is broken. It changes nothing unless you ask. You can run the same check yourself:

```bash
node ci/audit.mjs .github/workflows/ci.yml
```

## What lands in your repository

| File | What it is |
|---|---|
| `ci/*.mjs` | the scripts: plan, gate, scans, parallel tasks, test shards, audit |
| `.github/workflows/ci.yml` | the workflow |
| `.github/fast-cicd.json` | the lanes: which change runs which job |
| `.github/fast-cicd.tasks.json` | the tasks of one job and what each reads and writes |

### The lanes

A lane maps file patterns to jobs. For each changed file the first matching lane decides, and the jobs of all changed files add up.

```json
{
  "workflow": "ci.yml",
  "defaultBranch": "main",
  "budgetMinutes": 10,
  "jobs": {
    "build": { "inputs": ["src/**", "tests/**"] }
  },
  "lanes": [
    { "name": "pipeline", "match": [".github/**", "ci/**"], "jobs": "all" },
    { "name": "source", "match": ["src/**", "tests/**"], "jobs": ["build"] },
    { "name": "text", "match": ["**/*.md"], "jobs": [] }
  ]
}
```

- A path that no lane knows runs everything.
- A lane that runs nothing may list file types or single files, never a folder.
- `inputs` name what a job reads. The check fails when such a file sits in a lane that does not run the job.

`check` tests the configuration. `why` shows which lane a path falls into and which jobs it starts.

```bash
node ci/plan.mjs check
node ci/plan.mjs why src/app.ts
```

### One job or several

With GitHub's hosted runners, or with several runners of your own, use `templates/ci.yml`: each part of the pipeline is a job, and the jobs run at the same time.

With exactly one self-hosted runner, use `templates/ci-single-runner.yml`: one job, with the parts as steps, so the runner does not stand idle between jobs. In one measured setup with separate jobs, it stood idle for up to about a minute before each job that waited for another one. In return, a part that was not selected shows as a skipped step, one time limit covers everything, and the job itself must be the required status check.

## What is never dropped

No speed-up removes these. The audit checks most of them.

- A secret scan on every run, over every new commit, merge commits included.
- One gate that always runs and judges every job against the plan. A job that failed, was cancelled, or was selected and did not run turns it red.
- A run of everything when the plan is unsure, and on a timer at least once a week.
- Scans that prove what they read. An exit code of 0 is not enough.
- A time limit on every job, a read-only token, and actions pinned to a commit.
- For a deploy: approval by a person, the image that was tested, a health check, and a way back.

When a check is slow, the skill looks for the cause first. It may move a check to the nightly or weekly run, and then it says what you will see later, and how much later.

## Read the result

The gate prints one table: each job, what the plan decided, how the job ended, and the reason. A skipped job always has a reason, such as "no changed file needs it" or "this tree already passed it". With several jobs, make the gate the only required status check.

Every script also prints one line for programs, so an agent does not need the log:

```text
FAST_CICD_GATE {"gate":"passed", ...}
```

## Measure

Save a recorded run and measure it:

```bash
gh api "repos/OWNER/REPO/actions/runs/RUN_ID/jobs?per_page=100" > run.json
python ~/.claude/skills/fast-cicd/scripts/ci_times.py measure run.json
```

The output gives the time of the jobs, the time from trigger to end, the idle time between jobs, the most jobs that ran at once, and the slowest steps. Measure at least two runs, because single values on a busy machine vary a lot. `simulate` estimates the same jobs on another number of runners. Confirm the estimate with a real run.

## Scans

The secret scan reads every commit of the range and compares each merge with its first parent, so it also finds a secret that exists only in a merge. It fails when the number of scanned commits differs from the number in the range.

```bash
node ci/scan.mjs secrets --image ghcr.io/gitleaks/gitleaks@sha256:<digest>
```

`scan.mjs tree` runs any scanner over the tracked files. It streams them into the container, compares the list inside with the list git has, and names every missing file.

## Deploy

`templates/deploy.yml` is a starting point. A person starts it. It refuses a commit whose CI did not pass or that is not the tip of the main branch, deploys only the services whose inputs changed, and ships the image that was built once. The steps you have to fill in fail until you do, so an unfinished copy cannot report success. A merge, a release or a deploy counts as done only after its state has been read back.

## When something goes wrong

Search the [known issues](../fast-cicd/reference/known-issues.md) for the symptom first. Each entry names the cause, the fix, and the script or rule that prevents it. The [history](HISTORY.md) is the case log behind the entries.

| Symptom | Where to look |
|---|---|
| A job you expected did not run | the gate table gives the reason; `node ci/plan.mjs why <path>` |
| Everything ran for a small change | a path no lane knows, a change of the pipeline, or no passed commit on record yet |
| The secret scan fails with a count | the range could not be read completely; the message names both numbers |
| The audit reports a finding | the message names the rule; the known issues explain it |

## Limits

- The templates are for GitHub Actions.
- The [measured results](benchmarks.md) come from self-hosted runners. There are no values for GitHub's hosted runners yet.
- A self-hosted runner must not run pull requests from forks of a public repository, because their code would run on that machine.
- The skill does not push, merge or deploy for you, and it does not change runners, secrets or branch rules without your word.
