<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-banner-dark.svg">
    <img src="docs/assets/readme-banner.svg" alt="Agent Fast CI/CD. Ship as fast as is safe. A Claude Code skill that builds, speeds up and reviews CI/CD pipelines." width="100%">
  </picture>
</p>

<p align="center"><b>Cut the waiting between finished code and shipped code, and keep every check that matters.</b></p>

<p align="center"><b>English</b> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.ja.md">日本語</a></p>

<p align="center">
  <a href="https://github.com/nguyenhx2/agent-fast-cicd/releases/latest"><img src="https://img.shields.io/github/v/release/nguyenhx2/agent-fast-cicd?display_name=tag&sort=semver" alt="Latest release"></a>
  <a href="https://github.com/nguyenhx2/agent-fast-cicd/actions/workflows/ci.yml"><img src="https://github.com/nguyenhx2/agent-fast-cicd/actions/workflows/ci.yml/badge.svg" alt="CI workflow"></a>
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
</p>

`fast-cicd` is a skill for Claude Code. It builds CI/CD pipelines, makes slow ones faster, and checks whether a pipeline can pass while something is broken. The method works for any repository; the templates are for GitHub Actions.

## The problem

AI writes code in minutes, but shipping it is still slow. Old rules, too much caution and overthinking have filled the pipeline with work nobody needs. It tests again what has just passed, runs jobs that have nothing to do with the change, and makes everybody wait for reports that decide nothing.

Meanwhile agents and people wait and miss what they could have done next, and every needless run burns power and CI compute.

## The goal

The shortest way from finished code to shipped code, for agents and for people, within three limits:

- **Lean, but not weak.** Superfluous work goes. What a pipeline must have stays.
- **No new holes.** A pipeline that got faster by letting a fault through has failed.
- **No result at any price.** When a check is slow, the skill looks for the reason before it touches the check.

## How it works

### Finding the wait

Ask for a faster pipeline, and the agent works in this order:

1. It measures recorded runs: how long somebody waited, and how many minutes the runners worked.
2. It gives every slow part a cause, such as repeated, not related to the change, or waiting for a runner.
3. It changes one thing, starting with the most expensive cause.
4. It measures again, and plants a fault to see that the pipeline still turns red.
5. It stops when only necessary work is left, or when the next step would cost more than it saves.

### Running only what the change needs

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/how-it-works-dark.svg">
    <img src="docs/assets/how-it-works.svg" alt="Flow: a change goes to the plan, which asks which jobs can see it. The secret scan runs every time, build and tests run for the affected parts side by side, database and browser tests run in shards of equal length, and unaffected jobs are skipped with the reason printed. One gate always reports. If it is green, the tested image ships after approval. An unknown path, a changed pipeline or a missing answer runs everything. A failed, cancelled or missing job turns the gate red." width="100%">
  </picture>
</p>

A **plan** reads the list of changed files and picks the jobs that can be affected. Those jobs run side by side. One **gate** then compares the plan with what really happened. It is the only result anybody has to read, and the one to set as the required check in GitHub. When the plan is not sure, everything runs.

An example with a typical configuration:

| You change | What runs |
|---|---|
| `README.md` | the secret scan and the gate |
| `apps/api/orders.ts` | the same, plus every job that reads the API's files |
| nothing new: a merge whose exact files have just passed | the secret scan and the gate; earlier results are reused |
| the workflow itself, or a path the plan does not know | everything |

## Scenarios covered

The [case log](docs/HISTORY.md) holds 114 cases from real pipelines, tests and public incidents:

| Topic | Cases | How the skill handles it |
|---|---|---|
| A pipeline passes wrongly | 33 | one gate, scans that prove what they read, an audit of the workflow |
| Slow pipelines | 28 | measure, name the cause, run only what the change needs |
| Runners and caches | 20 | no idle runner, no repeated downloads, nothing left over from earlier runs |
| Tests | 13 | parts of equal length, and proof that each file ran once |
| Deploy and release | 12 | approval, a commit that passed CI, the result read back |
| Measuring | 8 | recorded times only; an estimate is never reported as a result |
| Total | 114 | |

They led to 82 [known issues](fast-cicd/reference/known-issues.md) with symptom, cause and fix. Scripts, templates or tests guard against 47 of them, and the rest are rules the agent follows. These are the most common ones.

### Where time is lost

| Scenario | Usual pipeline | With fast-cicd |
|---|---|---|
| Only documents changed | every job runs | no build, no tests |
| One part of a monorepo changed | everything is built and tested | only jobs that read the changed files |
| A tested pull request is merged | the same files are tested again | the result is reused if the files are identical |
| A job runs several commands | one after another, up to the first failure | side by side, so one run shows more than the first failure |
| One test part takes much longer than the others | everybody waits for it | parts are divided by measured time |
| A scan is slow | accepted as it is | the reason is found first, for example a slow file mount |
| A report blocks nobody's merge | everybody still waits for it | it moves to the scheduled run, and the delay is stated |
| Only one self-hosted runner | jobs wait for each other | one job that runs its commands side by side |
| Every job downloads the same packages | repeated in each job | on your own runners they come with the runner image |

### Where a pipeline passes wrongly

| Scenario | Usual pipeline | With fast-cicd |
|---|---|---|
| A failed run is followed by a harmless push | the branch turns green | everything since the last passed run is checked again |
| A required job was skipped or cancelled | can count as passed | the gate is red |
| A command hides its failure, as in `npm test \| tee log` | the step can be green | the audit refuses the step |
| A scanner read nothing | green | red: the commits or files it got are counted |
| A secret was deleted in the next commit, or exists only in a merge | easily missed | every new commit is scanned, merges included |
| A build wrote nothing, but old output is still there | the old output is tested | declared output is deleted before the build |
| A test file belongs to no part | nobody notices | red: each file must run exactly once |
| A deploy | built again, or started without approval | approval, a commit that passed CI, one image for every environment, a health check, a way back |

## What always stays

No speed-up may remove these:

- a secret scan of every new commit
- one gate that is red when a selected job failed, was cancelled or did not run
- a full run when the plan is unsure, and at least once a week
- a time limit for every job, a token with the fewest rights, and actions pinned to a commit
- for every deploy: approval, a commit that passed CI, a health check and a way back

## Results

| What was measured | Before | With fast-cicd | Time saved |
|---|---|---|---|
| Full run on one runner | at least 36 min | about 5 min | 86% |
| Push with a small change in the web app | at least 36 min | about 3 min | 91% |
| Push to the main branch after a tested merge | at least 36 min | 45 s | 97% |
| Push that changes documents only | at least 36 min | 37 s | 98% |
| Code scan that blocks the merge | 10 min | 24 s | 96% |
| Full run of a large test suite | 45 to 53 min | 36 min | 19 to 31% |

These are rounded values from two private repositories with their own runners, most of them from a single run. Yours will differ. The large test suite ran on four and on six runners before, and on six after.

The new pipeline was also tested with planted faults on a real runner: a type error, a documents-only push after a red run, a step that was switched off, and a failure that was hidden. It was red each time.

The [benchmarks](docs/benchmarks.md) say what made the difference, and show the runs behind these values and what did not help.

## Install

As a plugin, inside Claude Code:

```text
/plugin marketplace add nguyenhx2/agent-fast-cicd
/plugin install fast-cicd@agent-fast-cicd
```

Or download the zip from the [latest release](https://github.com/nguyenhx2/agent-fast-cicd/releases/latest) and unpack it into your skills folder:

```bash
unzip fast-cicd-0.1.1.zip -d ~/.claude/skills/
```

```powershell
Expand-Archive fast-cicd-0.1.1.zip -DestinationPath $HOME\.claude\skills\
```

You need Claude Code, Git, Node.js 20 or newer and Python 3.9 or newer. Reading recorded runs needs the GitHub CLI. The scans need Docker or Podman; the secret scan also works with an installed gitleaks.

## Use

Ask in your own words, in any language:

```text
Set up CI/CD for this repository.
Our CI takes 40 minutes. Find out why and make it faster.
Can this pipeline pass although something is broken?
```

To create or speed up a pipeline, the skill copies small scripts, a workflow and two configuration files into your repository. They have no dependencies, and you own them. A review changes nothing unless you ask. The [user guide](docs/guide.md) explains each file and how to read the results.

## Limits

- The templates are for GitHub Actions. For other systems the agent can follow the method, but the files do not fit.
- The plan depends on a correct list of paths. An unknown path therefore runs everything, and a weekly full run helps to find gaps.
- Never let a self-hosted runner run pull requests from forks of a public repository. Their code would run on your machine.

## More

[User guide](docs/guide.md) · [Benchmarks](docs/benchmarks.md) · [Known issues](fast-cicd/reference/known-issues.md) · [Case log](docs/HISTORY.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

Licence: [MIT](LICENSE.md). Files that the skill writes into your project may be used without the copyright notice. The logos in the figure come from [Devicon](https://devicon.dev) and belong to their owners; see [NOTICE](NOTICE.md).
