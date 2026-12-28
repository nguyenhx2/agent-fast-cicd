# GitHub Actions facts the skill relies on

Checked on 27 December 2026. "Docs" names the page of docs.github.com that states it. "Tested" means
it was tried against the live service or tool on that day. Do not state more than is written here;
check the docs again when a rule depends on a detail.

## Verified

| Fact | Source |
|---|---|
| A job skipped by `if:` reports "Success" to a required status check. A job that depends on a failed job is skipped and "may not block merging". So the gate needs `if: always()` and has to judge each result itself. | Docs: troubleshooting required status checks |
| A workflow skipped by a path filter or by a skip instruction leaves required checks pending, and the pull request is blocked. | Docs: troubleshooting required status checks; workflow syntax (`paths`) |
| Skip instructions in a commit message: `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]`, and a `skip-checks: true` trailer. They apply to `push` and `pull_request` only. They cannot be switched off. | Docs: skipping workflow runs |
| Concurrency: by default one pending run per group, and an older pending run is cancelled. `queue: max` allows up to 100 pending. `queue: max` together with `cancel-in-progress: true` is a validation error. | Docs: control workflow concurrency |
| On `pull_request`, `GITHUB_SHA` is the merge commit of `refs/pull/N/merge`. Its first parent is the base, and its tree is the tree a squash merge will have if the base has not moved. | Docs: events that trigger workflows |
| A run uses the version of the workflow file in the commit or ref of its event; for `pull_request` that is the merge commit. A pull request from the same head into another base therefore runs the workflow file of that base, edited or not. | Docs: workflows ("Each workflow run will use the version of the workflow that is present in the associated commit SHA or Git ref of the event"); events that trigger workflows (`pull_request`) |
| The `pull_requests` field of a workflow run is filled while the pull request is open (2 of 2 runs) and was an empty list in 6 of 6 `pull_request` runs of merged pull requests whose head branch was in the same repository. After the merge a run cannot be tied to its pull request through that field. | Observed in 8 runs, 21 to 28 December 2026 |
| `GET /repos/{owner}/{repo}/commits/{sha}/pulls` returns only the merged pull request that brought in the commit once the commit is on the default branch, and otherwise only open and merged ones. So it can leave out a pull request from the same commit into another branch. `GET /repos/{owner}/{repo}/pulls?state=all&head={owner}:{branch}` lists all of a branch. | Docs: REST API endpoints for commits, for pull requests |
| A change of base shows in `GET /repos/{owner}/{repo}/issues/{number}/events` as `base_ref_changed`, or as `automatic_base_change_succeeded` when GitHub did it. `pull-requests: read` is enough for both lists. | Docs: issue event types; REST API endpoints for issue events |
| A job `if:` without a status check function gets `success()` added. So a job that needs a failed job is skipped (first row) unless its `if:` names a status function, for example `!cancelled()`. | Docs: expressions (status check functions) |
| Jobs inside a called (reusable) workflow whose `if:` named no status function were skipped after a job of the caller had failed, although the calling job itself ran. | Observed in one setup, December 2026 |
| `GET /repos/{owner}/{repo}/actions/artifacts` returns `expires_at` for each artifact, and the schema allows `null`. `actions/download-artifact` downloads from another run with `run-id` and a token that has `actions: read`. | Docs: REST API endpoints for artifacts; README of actions/download-artifact |
| `timeout-minutes` defaults to 360. The docs give no maximum for the key; a runner's own job limit applies if it is lower. `GITHUB_TOKEN` expires when the job ends, or after 24 hours at most. | Docs: workflow syntax |
| `continue-on-error: true` on a job "allows a workflow run to pass when this job fails". | Docs: workflow syntax |
| `GET /repos/{owner}/{repo}/actions/workflows/{file}/runs?branch=main&event=push&status=success&per_page=1` accepts the file name and returns `conclusion`, `path`, `event`, `head_sha`, `head_repository`. | Tested |
| `GET /repos/{owner}/{repo}/actions/artifacts?name=X` matches the exact name only and returns `workflow_run.id`, `repository_id`, `head_repository_id`, `expired`. | Tested |
| Caches: 10 GB per repository by default, evicted by last access, and after 7 days without use. A run can restore caches of its own branch, of the default branch and, for a pull request, of its base. | Docs: dependency caching |
| "Self-hosted runners should almost never be used for public repositories." Just-in-time runners take one job each. | Docs: secure use reference |
| gitleaks 8.30.1 does not find a secret that exists only in the resolution of a merge commit with `--log-opts="--all"` (exit 0). It finds it with `--diff-merges=first-parent` or `-m`, and not with `--cc`. It counts a commit as scanned when the commit has a patch. For a range git cannot read it prints an error, "0 commits scanned", and exits 0. | Tested in Docker |
| Ending the Docker client does not stop its container (`docker run --rm --name X`, client force-killed, container still running after 5 s; `docker rm -f X` removed it). | Tested on Windows with Docker Desktop. Not tested with a cancelled Actions job, and not on Linux |
| Action versions used in the templates: checkout v7.0.1, setup-node v7.2.0, setup-python v7.1.0, upload-artifact v7.0.2. Each is pinned by its commit id, looked up with `gh api repos/<owner>/<repo>/git/ref/tags/<tag>`. | Tested |

## Not verified

State these as open when they matter, and check before relying on them.

- The fields of the `merge_group` event payload. The plan therefore has no rule for `merge_group`
  and runs everything.
- Whether a matrix expression that reads a needed job's output is evaluated when that job failed.
  Keep dynamic matrices out of the gate's logic.
- Whether a cancelled Actions job on Linux leaves containers running. Clean up either way.
- The `merge_commit_sha` of a pull request merged by rebase. The plan does not use it.
- How the hosted runners perform with this kit. The measured values come from self-hosted runners.

## How the kit uses the API

Only the plan job calls the API, with `actions: read` and `pull-requests: read`, and only to read:
the last successful push run of this workflow on the branch, artifacts by exact name, one run, the
jobs of that run, the pull requests of its branch and their events. No other job gets these
permissions. When a call fails or returns nothing usable, nothing is reused.
