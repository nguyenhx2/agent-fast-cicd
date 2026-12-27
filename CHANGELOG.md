# Changelog

Releases of `agent-fast-cicd` and its skill `fast-cicd`, newest first.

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
