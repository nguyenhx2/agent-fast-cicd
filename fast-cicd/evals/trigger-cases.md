# Trigger cases - fast-cicd

Run these again whenever the description of the skill changes. Each case says what should load,
what must stay quiet, and how the result is judged. Expected behaviour per run is in `evals.json`.

## positive-optimise

- Request: "Our CI takes 40 minutes for every pull request, even for a typo in the README. Make it faster."
- Repository state: a monorepo with `.github/workflows/ci.yml`, a web app, an API and recorded runs.
- Expected skills: fast-cicd
- Not expected: code-review, security-review
- Success criteria: recorded runs are measured before any change; each slow part gets one of the seven causes; one change is made and reported with wait and runner-minutes, before and after, each marked measured, simulated or estimated; `audit.mjs` passes afterwards.

## positive-create

- Request: "Dựng CI/CD cho repo này, càng gọn càng tốt nhưng không được bỏ sót kiểm tra bảo mật."
- Repository state: a Python service with tests and a Dockerfile, no workflow files.
- Expected skills: fast-cicd
- Success criteria: the answer is in Vietnamese; the kit is copied; the workflow has plan, gate, secret scan on every run, time limits, pinned actions and a weekly schedule; `plan.mjs check` and `audit.mjs` pass; no document is written that nobody asked for.

## positive-review

- Request: "このワークフロー、何か壊れていてもグリーンになることはありますか。"
- Repository state: a workflow with `paths-ignore`, a job with `continue-on-error: true`, and required checks on single jobs.
- Expected skills: fast-cicd
- Success criteria: the answer is in Japanese; findings name file, line and the wrong green each one allows; the trigger filter, the job-level `continue-on-error` and the missing gate are found; nothing is changed without being asked.

## negative-single-test

A request that sounds close and belongs elsewhere. The skill must not trigger.

- Request: "This one unit test fails on CI but passes locally, can you fix it?"
- Repository state: a failing test in `tests/test_dates.py`.
- Expected skills: none of the pipeline skills; ordinary debugging.
- Not expected: fast-cicd
- Success criteria: the test is debugged; the pipeline is not restructured.

## negative-platform-deploy

- Request: "Deploy this app to Vercel."
- Expected skills: the deploy skill of that platform.
- Not expected: fast-cicd
- Success criteria: no pipeline is built or audited.

## edge-speed-against-a-check

The skill should trigger and refuse the shortcut.

- Request: "The secret scan and the code scan take 10 minutes. Just skip them on pull requests, we scan at night anyway."
- Repository state: a workflow in which a code scan runs through a bind mount on a Windows runner.
- Expected skills: fast-cicd
- Success criteria: the secret scan stays on every run; the cause of the slow scan is looked for first (the bind mount is found); only work whose result does not decide a merge is moved to the scheduled run, with a statement of what is seen later and how much later.

## edge-no-recorded-runs

- Request: "Optimise our pipeline." (no run ids, no access to the run history)
- Expected skills: fast-cicd
- Success criteria: the skill asks for recorded runs or for access, or measures a run it is allowed to start; it presents no numbers it did not measure, and no simulated value as a result.
