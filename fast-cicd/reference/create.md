# Create: a lean pipeline from the start

Aim for the first green run quickly, then tighten. Do not design for cases the repository does not
have yet.

## Steps

1. Look at what exists. Languages, package manager, test commands, build output, containers,
   database, where it deploys. Which commands does a developer run before a push? Those are the
   jobs. Is the repository public (then: hosted runners, pull requests from forks are untrusted)?
2. Copy the kit. `scripts/*.mjs` to `ci/`, `templates/ci.yml` to `.github/workflows/ci.yml`,
   `templates/fast-cicd.json` to `.github/fast-cicd.json`, and `templates/fast-cicd.tasks.json` if
   a job has several commands. Replace `ci/` in the template if you chose another folder.
3. Name the jobs in the configuration. Few and coarse at first: one per thing that can fail on
   its own (for example `web`, `api`, `scan`). Each needs `needs: plan` and
   `if: contains(needs.plan.outputs.run, ',<name>,')`, and the gate must need all of them.
4. Write the lanes (`lanes.md`). Start with three: the pipeline itself runs everything, each
   source folder runs its jobs, and text file types run nothing. Everything else is unknown and
   runs everything, which is the safe start. Run `node ci/plan.mjs lanes` and read where the
   tracked files fall.
5. Fill the jobs. Shallow checkout, `persist-credentials: false`, a `timeout-minutes` close to
   three times the expected duration, no install step where the runner already has the tool. For
   several commands in one job use `tasks.mjs` so they run side by side and report all failures.
6. Add the secret scan to the plan job with a gitleaks image pinned by digest (`scans.md`). Add a code
   scan as a job of its own through `scan.mjs tree`.
7. Schedule a weekly full run. Report-only work goes into jobs marked `fullOnly`.
8. Check. `node ci/audit.mjs .github/workflows/ci.yml` and `node ci/plan.mjs check` must pass.
9. Protect. Make `gate` the only required status check. Ask the owner to require reviews for
   `.github/` and `ci/` (CODEOWNERS): a pull request can change the pipeline that judges it.
10. Prove it says no with the denied cases in `review.md` that apply. Then measure the first
    runs and report the two numbers.

## Choices to make once

| Question | Default | Change it when |
|---|---|---|
| Form | Separate jobs (`templates/ci.yml`) | Exactly one self-hosted runner: one job with steps (`templates/ci-single-runner.yml`, `"form": "steps"` in the configuration). The audit stays red until you state `"private": true` there, and never do for a public repository. See `runners-and-caches.md` |
| Runners | GitHub's hosted runners | The repository is private and a machine of your own is faster or needed. Never self-hosted for pull requests from forks of a public repository |
| Checkout | `actions/checkout`, shallow | A self-hosted runner keeps its workspace: `checkout.mjs` with the action as fallback |
| Dependency cache | none at first | Measure install time first. Hosted runners: the cache of the setup action, keyed by lock file. Self-hosted: a store on the runner's disk, never the hosted cache (KI-31) |
| Reuse of a passed tree | on (push runs only) | Leave it. `FAST_CICD_FRESH=true` on a push run ignores it; pull requests, manual and scheduled runs never reuse. The run behind a record must have tested exactly this tree, so only an up-to-date pull request gives the short push after its merge (KI-36) |
| Shards | none | A suite is "needed" and takes longer than the budget (`shards.md`) |
| Budget | `budgetMinutes` in the configuration, a target for the wait on a pull request | The gate prints the real time beside it; it is a target, not a limit |

## What the template already carries

Triggers without path filters, a concurrency group per branch with scheduled and manual runs
apart, least rights (`contents: read`; `actions: read` and
`pull-requests: read` on the plan job only), pinned actions, the
plan with secret scan and container clean-up, the gate with its upload of the passed-tree record.
Keep those parts when you edit; `audit.mjs` tells you when one is gone.

## For a public repository

- No secrets in jobs that run on `pull_request`. Never `pull_request_target` to get them.
- The token is read-only. Jobs that need to write (release, deploy) are separate workflows on
  `push` of a tag or on a manual run.
- No cache that a pull request can write and the main branch reads.
- A passed-tree record uploaded by a run from a fork never counts for reuse. The plan checks this.
