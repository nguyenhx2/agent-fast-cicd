# Changelog

Releases of `agent-fast-cicd` and its skill `fast-cicd`, newest first.

## 0.1.3 - 2026-12-31

- The templates limit the upload of the passed-tree record to 3 minutes, and a failed upload of it no
  longer makes the run red. An upload can hang after the last byte until the job limit ends it
  (KI-84). Without the record the next push runs its tests again.
- To update a pipeline that exists, add `timeout-minutes: 3` and `continue-on-error: true` to that
  upload step, as in the templates. The scripts have not changed since 0.1.2.
- Review mode asks which branch a reused pull-request run was for, in a script of the repository's own
  too, and counts only the jobs and steps that succeeded in that run.
- The case log grew from 116 to 117 cases, the known issues from 82 to 83.

## 0.1.2 - 2026-12-30

Update from 0.1.1 if your pipeline reuses the result of a tested pull request (`plan.mjs`).

- Security: a push to the main branch could skip its tests on the word of a pull request into another
  branch whose workflow file had been edited, and a deploy that asks for a green run accepted that. It
  took write access to the repository; no use of it is known. `plan.mjs` now checks which branch the
  pull request went into (KI-76).
- To update a pipeline that exists, copy the new `plan.mjs` and `tasks.mjs` and give the plan job
  `pull-requests: read`, as in the templates. Where the plan cannot read the pull requests, it runs
  the tests again and says so in the summary.
- `ci_times.py measure` shows how many runners took the jobs and how long the jobs waited, so that a
  run with fewer runners is not mistaken for a slower pipeline (KI-83).
- `tasks.mjs` keeps its logs only when a task has failed, and never mixes the logs of two runs.
  `--logs` keeps them always.
- New advice: ship the bundle that the pull request has built and tested, test a joined branch before
  the first push, time limits with room for a busy machine, and reading a red local test run.
- The case log grew from 101 to 116 cases, the known issues from 73 to 82.

## 0.1.1 - 2026-12-27

- Every script answers `--help`. It ends with exit code 2, so that a step that only prints the help is
  never green.
- Agents wait for a run with `gh run watch --exit-status` under a time limit (KI-46).
- New advice, with measurements: starting the long jobs first, the time a runner needs between two
  jobs, two test groups in one job (no gain), hidden dependencies between tests, failing source
  uploads, and preparing a release while CI runs.
- Benchmarks and README show before, after and time saved.
- The case log grew from 93 to 101 cases, the known issues from 67 to 73.

## 0.1.0 - 2026-12-27

First version.

- Three modes: create a pipeline, make one faster, review whether it can pass wrongly.
- Scripts without dependencies: plan, gate, scans, parallel tasks, test parts, fast checkout, audit,
  and measuring of recorded runs.
- Templates for GitHub Actions: several jobs, one job for a single self-hosted runner, and deploy.
- Known issues with symptom, cause and fix, and a log of the cases behind them.
- README and user guide in English, Vietnamese and Japanese.
