# Known issues

Search this file for the symptom before you propose a fix. Every entry was met in a real pipeline,
reproduced by a test of this repository, or documented by a linked public source. The cases behind
the entries, with their numbers and how well each is proven, are in `docs/HISTORY.md` of the
repository.

A number here shows the size of an effect in one measured setup. Yours will differ. Simulated and
calculated numbers are marked. "Prevented by" names the script, audit rule or test that stops the
problem; "rule" means it is an instruction to follow, with no script behind it.

| Topic | Known issues |
| --- | --- |
| Wrong green | 29 |
| Slow for a reason nobody had looked for | 17 |
| Runners, containers, concurrency | 18 |
| Measuring and estimating | 5 |
| Total | 69 |

## Wrong green

| ID | Symptom | Cause | Fix | Prevented by |
|---|---|---|---|---|
| KI-01 | A red or cancelled run on the main branch is forgotten after the next push that only changes documents | The push is compared with the commit before it (`github.event.before`), which never passed | Compare with the last commit whose run passed. No usable answer: run everything, with no fallback to the commit before. A commit also stops counting as passed when the newest full run (scheduled or by hand) at or after it is red | `plan.mjs`, tests/plan.test.mjs |
| KI-02 | Same, after a force push | The recorded commit is no ancestor of the new head | Run everything, scan the whole history | `plan.mjs`, tests/plan.test.mjs |
| KI-03 | A required check is satisfied although the job never ran | A job skipped by `if:` reports success to a required check; a job that depends on a failed job is skipped | One gate with `if: always()` that judges every result against the plan | `gate.mjs`, `audit.mjs` rule `no-gate` |
| KI-04 | A cancelled job is counted as passed | Cancelled is treated like skipped | Green only for a terminal success of a selected job | `gate.mjs`, tests/gate.test.mjs |
| KI-05 | A job the plan selected does not run and nobody notices | Its `if` does not follow the plan, or the gate does not wait for it | The gate compares the selection with the results and needs every job | `gate.mjs`, `audit.mjs` rules `gate-needs`, `job-not-planned`, tests/gate.test.mjs |
| KI-06 | The secret scan is green with "0 commits scanned" | git failed inside the container (linked worktree, file ownership, unreadable range) and the scanner still exits 0 | Compare the commits scanned with the commits of the range; fail when the range cannot be read | `scan.mjs secrets`, tests/scan.test.mjs |
| KI-07 | A secret that exists only in the resolution of a merge commit is never found | `git log -p` shows no diff for a merge by default, so the scanner gets nothing for it (reproduced with gitleaks 8.30.1, see `github-facts.md`) | Diff every merge against its first parent | `scan.mjs secrets`, tests/scan.test.mjs |
| KI-08 | A secret added in one commit and removed in the next is not found | Only the head commit or the final diff is scanned | Scan every commit of the range | `scan.mjs secrets`, tests/scan.test.mjs |
| KI-09 | A code scan shrinks unseen | `export-ignore` in `.gitattributes`, a memory limit, ignore defaults that differ outside a git repository | Compare the files in the container with the tracked files and name the missing ones; compare the scanner's own count | `scan.mjs tree` with `--proof`, tests/scan.test.mjs |
| KI-10 | A completeness limit in per cent lets a whole folder go missing | A share of a large tree is many files: 5 per cent of a few thousand files is a folder | A small fixed number of missing files (default 0), and their names | `scan.mjs tree --max-missing` |
| KI-11 | A whole-workflow skip also skips the secret scan | `paths-ignore` on the trigger, or `[skip ci]` in a commit message | The workflow always starts and the plan decides per job. A skip instruction cannot be switched off; the next run covers the skipped commits because it starts from the last passed commit | `audit.mjs` rule `paths-filter`; `plan.mjs` note "carry a skip instruction" |
| KI-12 | A change in one application breaks a check of another one, and that check did not run | The check also reads files of the first application | A check belongs to every lane whose files it reads. Open each check and list its inputs | `plan.mjs check` with `inputs`; `reference/lanes.md` |
| KI-13 | A check passes on output that is half written, or fails on output that does not exist yet | Tasks run side by side without knowing who writes what | Declare reads and writes; the order follows from them | `tasks.mjs` |
| KI-14 | Type check and build of one application run together and corrupt each other | Both write the same generated files | Tasks that write the same place never run together | `tasks.mjs` (`writes` overlap) |
| KI-15 | Lint stays green after a stricter rule | The kept build cache holds the lint cache | Delete the lint cache in the clean step; keep only what is safe | rule, `reference/runners-and-caches.md` |
| KI-16 | Nothing is rebuilt although the output is gone | Build output was deleted but the incremental build information was kept, or the other way round | Delete build output and incremental information together | rule, `reference/runners-and-caches.md` |
| KI-17 | A test file runs in no shard and the run is green | The shards were built from different lists, or the file is new | A final job proves that every test file ran in exactly one part | `shards.mjs verify` |
| KI-18 | A job fails, the run passes | `continue-on-error` at job level | Use it on a reporting step only, or keep the job out of the gate | `audit.mjs` rule `continue-on-error` |
| KI-27 | An audit passes a workflow whose secret scan is deleted, whose gate runs `echo ok`, or whose gate ends with `\|\| true` | The audit looks at the shape of the jobs and ignores what the deciding steps run | Require a `scan.mjs secrets` step and a `gate.mjs` step that gets the results; refuse `continue-on-error`, `\|\| true` or a switching condition on either | `audit.mjs` rules `no-secret-scan`, `no-gate`, tests/audit.test.mjs |
| KI-28 | Old output stands in for a build that wrote nothing | A workspace that survives (`clean: false`) with no clean step | Clean everything git does not track except the dependency folder. `tasks.mjs` deletes the declared outputs of its tasks first, inside CI only, and refuses a path that is outside the repository or tracked | `templates/ci-single-runner.yml` (step `clean`), `tasks.mjs`, tests/review.test.mjs |
| KI-29 | A scan is clean over nothing: a `--targets` pattern that matches no file, zero files read inside the allowed number of missing ones, a secret in a file git takes for binary | Each count is compared with a limit and never with "something was read"; `git log` shows no text for a binary file | Zero files read is never clean; a pattern that matches nothing is an error; the history is read with `--text` | `scan.mjs`, tests/review.test.mjs |
| KI-19 | A verdict taken from the scanner's JSON report misses findings | Severity names in the report do not map one to one onto the command-line filter | Let the scanner decide with its own exit code; a second pass writes the report | rule, `reference/scans.md` |
| KI-20 | An isolation test suite passes against a database whose protection is off | Nobody checked that the suite can fail | Negative control: switch the protection off, the suite must fail; restore; run again | rule, `reference/review.md` |
| KI-21 | A failed step hides a later one | Steps of the first job depend on each other | Independent steps carry `if: ${{ !cancelled() }}`, so a failed plan does not skip the secret scan | `templates/ci.yml` |
| KI-22 | Tests fail for the first time when a short job replaces a whole suite, or when two groups run side by side | The tests rely on files or data that other tests left before them | Let each test set up what it needs. Before you run two groups side by side, run each one alone against an empty database: what fails there fails side by side too. Keep the full suite in the weekly run | rule, `reference/shards.md` |
| KI-23 | With everything in one job, a part that was skipped by its `if:` or failed under `continue-on-error` leaves the job green | A job has no notion of "selected but not run"; `conclusion` hides a failure under `continue-on-error` | The last step runs with `if: always()`, reads the `outcome` of every step from `toJSON(steps)` and judges it against the plan. Every step before it has an id. What must be there comes from the configuration (`always`, `parts`), never from the workflow that is judged. The job itself is the required check, because a cancelled job may not reach its last step | `gate.mjs` (form `steps`), `audit.mjs`, tests/steps.test.mjs |
| KI-24 | A script that switches the work tree to the commit of the run cannot vouch for itself | It comes from whatever the work tree held before | A step written in the workflow itself compares HEAD with the commit of the run before anything is judged | `templates/ci-single-runner.yml`, tests/steps.test.mjs |
| KI-25 | A wrapper reports success for a tool that failed | A later command (an `echo`) replaced the exit code | Take the verdict from the tool's own exit code, and check that the files it should have written exist | rule; `scan.mjs` |
| KI-26 | A merge is reported although the command failed | The report was written in the same step as the command. One way it fails: on Windows the GitHub CLI cannot open a message passed by process substitution | A merge, a release or a deploy counts only after its state has been read back; the report follows after that check. Give `--body-file` a real file | rule, `reference/cd.md`, `SKILL.md` |

## Slow for a reason nobody had looked for

| ID | Symptom | Cause | Fix | Prevented by |
|---|---|---|---|---|
| KI-30 | A code scan takes ten minutes | The checkout is bind-mounted from Windows into a Linux container | Stream the tree in with `git archive`: 30 s instead of 614 s with the same image, rules and findings | `scan.mjs tree`; `audit.mjs` warning `bind-mount` |
| KI-31 | Install takes 5 to 8 minutes | A self-hosted runner saves the package store to the hosted cache on every job | Keep the store on a disk of the runner, no remote cache | rule, `reference/runners-and-caches.md` |
| KI-32 | Every job loses its dependency folder | `actions/checkout` with `clean: true` deletes untracked files | `clean: false` and a clean step of your own that keeps what is safe | rule, `checkout.mjs --keep` |
| KI-33 | Checkout is slow in every job (23 to 119 s each) | Every job loads the whole history | Shallow checkout everywhere; only the plan job, which reads history, uses `fetch-depth: 0` | `templates/ci.yml` |
| KI-34 | Jobs take minutes for tests whose result changes nothing | Tests on a list of accepted failures run in every pull request, and each waits for its time limit (315 to 519 s, where a test that must pass takes 5 to 20 s) | Run the required ones in the pull request, the listed ones at night, and still in the pull request when it touches them | rule, `reference/optimise.md` cause "misplaced" |
| KI-35 | A second scan pass for a report takes minutes of every run | Report-only work in the path of a change | Move it to the scheduled full run; say how much later the lower findings are seen | job option `fullOnly` in the lanes |
| KI-36 | Every merge runs everything again on the main branch | The merged tree is the tree the pull request has tested | Reuse the result for the identical tree, and only with proof: the run behind the record must name this tree as the tree of its head commit. The secret scan still runs, because history differs. No reuse when the range changes `.github/` or the kit. The price: a pull request behind its base is tested on a merged tree, so the push after its merge runs everything | `plan.mjs`, `gate.mjs`, tests/plan.test.mjs |
| KI-37 | A corrected sentence costs a full run | No selection by changed files | Lanes; a lane that runs nothing lists file types only | `plan.mjs`, `plan.mjs check` |
| KI-38 | More shards alone do not shorten the run (simulated) | All runners are busy anyway | Count the runners that really work before adding parts | `ci_times.py measure` (peak and average of jobs at once) |
| KI-39 | One more shard hardly helps | The longest test file sets the limit. Calculated with one file of 9.2 min: five parts 12.9 min at most, six 12.3 | Stop where the longest part is close to the longest file; then split that file | `shards.mjs suggest` |
| KI-40 | A shared build costs more time than it saves | Every job waits for the one build and then loads its output. Moving the output between jobs took 8.8 min in total, building again in each job 3.8 min | Share a build only when loading it is faster than building it. Measure both | rule, `reference/shards.md` |
| KI-41 | The first push after the kit is introduced takes longer than later ones | No passed commit is on record yet, so the whole history is scanned | Expected: unsure means everything. It happens once | `plan.mjs` |
| KI-42 | More runners do not make the run faster | The added runners are not all at work. In one run with six runners, six jobs ran at the same time only after 18 minutes. The reason was not recorded, and one run gives no rule about the number of runners | Check that all runners really work before you count on them | `ci_times.py measure --plan` (ready jobs beside free runners), `reference/optimise.md` |
| KI-43 | A single self-hosted runner stands idle before each job that waited for another one | A job that becomes ready only because the previous one ended (a `needs` edge) can wait up to about a minute; a job that is queued already starts within seconds. Observed in one setup and not in every run; GitHub does not document it | With one self-hosted runner: one job, with plan, scans, build and tests as steps and tasks side by side inside. With hosted or several runners: separate jobs. Count jobs as well as steps | `templates/ci-single-runner.yml`, `ci_times.py measure` (idle time between jobs), `reference/runners-and-caches.md` |
| KI-44 | A pipeline rebuilt with more jobs is not faster | Every job adds its own checkout, install and artifact transfers: 74 of 250 runner-minutes, against 21 of 216 before. Whether the network was slower or more jobs downloaded at once was not separated | Add up these steps over all jobs before adding parts or runners. On self-hosted runners put git history and packages into the runner image: both steps then take a stable few seconds | `reference/optimise.md` (cause "shared limit"), `reference/runners-and-caches.md` |
| KI-45 | A job that only reads results loads the whole repository | The checkout step was copied from the other jobs | No checkout in a job that reads results only, or only the one file it needs | rule, `templates/ci.yml` (the gate job fetches only the kit) |
| KI-46 | An agent or script waits for a run without end and does not see that a job failed | The script could not read the state and took that for "not finished". In one case `grep -P` only printed an error, because the locale in the background was a different one | `gh run watch <id> --exit-status` under a time limit. In a script of your own read JSON with `jq`, stop on every answer you cannot read, and try it on a finished red run and on a running one first | rule, `SKILL.md` |

## Runners, containers, concurrency

| ID | Symptom | Cause | Fix | Prevented by |
|---|---|---|---|---|
| KI-50 | A job holds the only runner for hours | No `timeout-minutes`; the default is 360 minutes | A limit on every job | `audit.mjs` rule `no-timeout` |
| KI-51 | A scheduled run started by hand cancels the run of the main branch | Same concurrency group | Scheduled and manual runs get groups of their own | `templates/ci.yml` |
| KI-52 | The third run evicts the second as "cancelled" | A shared resource is guarded with a concurrency group, and GitHub keeps one pending run per group | Give each run its own resource names (compose project, database, port from run id and attempt) so no mutex is needed | rule, `reference/runners-and-caches.md` |
| KI-53 | Two runs at once push a job over its time limit | Both share one computer | A new push cancels the older run of the same branch | `templates/ci.yml` (`concurrency`) |
| KI-54 | Every bash step fails after the runner was started by a logon task | On Windows the WSL launcher comes before Git Bash on `PATH` | Put Git Bash first on `GITHUB_PATH`. The kit itself needs no shell: every script is Node | rule; the scripts |
| KI-55 | A verbose secret scan crashes the runner | Output over the whole history | No verbose flag; a redacted report as a file | `scan.mjs secrets` |
| KI-56 | A container keeps running after its job ended | Ending the client does not stop the container (tested on Windows only, see `github-facts.md`) | Name every container after run, attempt and job; remove them in a step with `if: always()` | `scan.mjs` (names), `scan.mjs cleanup` |
| KI-57 | A teardown failure goes unseen and leaves a container | `\|\| true` after the teardown | A failed teardown is red or warns loudly. Target only the resources of this run; never a global prune on a shared engine. A sweep of older leftovers removes only what belongs to a run that the API reports as over; a 404 for the run means leave it alone | rule |
| KI-58 | A fast checkout started by hand in a working copy deletes uncommitted edits | The script forces a checkout and cleans | It runs only inside CI and stops when tracked files have changes | `checkout.mjs`, tests/checkout.test.mjs |
| KI-59 | A workspace that survives has stale files, a leftover `index.lock`, or lacks the commit | Earlier jobs, killed jobs, another runner | Guard each case and fall back to the checkout action | `checkout.mjs` |
| KI-60 | Code of a pull request runs on a machine that keeps its state and holds credentials ([PyTorch](https://johnstawinski.com/2024/01/11/playing-with-fire-how-we-executed-a-critical-supply-chain-attack-on-pytorch/)) | Self-hosted runner with a `pull_request` trigger | A self-hosted runner must not run pull requests from forks of a public repository. Use it for a private repository without outside pull requests, with a read-only token, `persist-credentials: false`, and a check inside the runner image that compares repository, workflow file and event before the first step. A pull request brings its own workflow file, so only the repository settings protect the machine: fork pull request workflows off, approval for outside contributors, a runner group limited to the repository | `audit.mjs` rule `self-hosted-pr` (an error unless the configuration says `"private": true`), warning `persist-credentials` |
| KI-61 | A trusted build or release reads a cache that unreviewed code could write ([TanStack](https://tanstack.com/blog/npm-supply-chain-compromise-postmortem), [Ultralytics](https://blog.pypi.org/posts/2024-12-11-ultralytics-attack-analysis/)) | A cache shared across that border, a package cache included. `permissions: contents: read` does not stop a cache write | Share only what jobs cannot write: tools in the image, pinned images, read-only stores. No dependency cache for unreviewed code, no cache in a release workflow, no `pull_request_target` that runs code of a fork | rule, `reference/runners-and-caches.md`; `audit.mjs` warning `pull_request_target` |
| KI-63 | A dev environment file in the checkout replaces the database credentials of the job | The scripts load that file in override mode | Refuse to run when it is present; generate throwaway credentials per run and mask them | rule |
| KI-64 | A release script releases without being asked properly | It does not fail closed: no approval, no green gate for this commit, not the tip of the main branch, no named environment, or a selected service that depends on a migration that is not selected | All five are conditions, and the script refuses when one is missing | rule, `reference/cd.md`, `templates/deploy.yml` |
| KI-65 | An action referenced by a version tag runs malicious code and prints secrets into logs ([tj-actions/changed-files](https://github.com/advisories/GHSA-mrrh-fwg8-r2c3)) | The tag was moved to another commit | Pin every action to a full commit id; images by digest | `audit.mjs` rule `unpinned-action` |
| KI-66 | Text from a pull request (its title) is run as code by a workflow with a writing token ([Nx](https://nx.dev/blog/s1ngularity-postmortem)) | `pull_request_target`, a value expanded into a script, a token that can write | No `pull_request_target` for code or text of a fork; pass outside values through `env`, never by expansion into `run`; read-only token; a person approves each release | `audit.mjs` warning `pull_request_target`, rule `no-permissions`; rule |
| KI-67 | A script that CI downloads and runs was changed and sends the job's environment elsewhere ([Codecov](https://about.codecov.io/security-update/)) | Nothing compares the download with a known checksum | Compare a download with a published checksum before running it; prefer tools in a pinned image | rule |
| KI-68 | A test that stops a program with Ctrl+C (SIGINT) passes alone and always fails in the job; it looks flaky | A script starts it with `&`. A shell without job control sets SIGINT to "ignore" for background commands, and every program below inherits that | Run commands side by side with `tasks.mjs`, which starts them with the usual signals. Otherwise keep that group in the foreground | `tasks.mjs`, tests/tasks.test.mjs |

## Measuring and estimating

| ID | Symptom | Cause | Fix | Prevented by |
|---|---|---|---|---|
| KI-70 | A simulation is far too optimistic (40.6 min simulated, 53.4 min measured) | It assumes that a free runner takes a ready job at once. In the measured run ready jobs waited while runners were free; the reason was not recorded | Simulate the present state first; if it is far from the measured time, do not use the other numbers. Read the average number of jobs at once beside the peak. Never show a simulated value as a result | `ci_times.py` (measured beside simulated; average beside peak; with `--plan`, ready jobs beside free runners), rule in `reference/optimise.md` |
| KI-71 | Runs of the same pipeline differ widely (44.9 to 120.1 min) | Download time swings a lot: the longest checkout took 76 s in one run and 593 s in another. A run can also stand still with no job running | Give runs, date and conditions with every number; prefer several runs | rule |
| KI-72 | A long job starts late and is the last to end | GitHub has no job priority, only `needs`, and does not hand out waiting jobs in the order of the queue. In three runs long jobs waited 12 to 23 min while jobs queued later went first | Let short jobs wait for a quick job, so that the long ones are queued first: 34 to 36 min in three runs, against 39.5 in one run before. It decides the first wave only. In a simulation it cost 1 to 3 min for small changes, so simulate your own pipeline first | rule, `reference/optimise.md` |
| KI-73 | A reported duration is wrong | Start and end times were added by hand | A script computes durations from the API's timestamps; the time of the jobs and the time from trigger to end come from the same query; a stated sum is checked against its parts | `ci_times.py measure` |
| KI-74 | A cause is written down that the data rule out | The explanation sounds right and nobody checks it against the way the number was made | State a cause only when the data support it; otherwise say that the reason was not recorded | rule, `SKILL.md` |

## Considered and dropped, with the reason

- Diff-aware code scan: not needed without the bind mount (KI-30), and it weakens the scan.
- Merge queue: needs required checks, and for a private repository an enterprise plan. It also adds
  a run before each merge.
- Another browser engine to make page tests faster: starting the browser is a small part of the
  time, and the tests have to check what people see in the browser they use.
- Deriving the blocking verdict from the scanner's JSON report: KI-19.
- A HEAD-only secret scan, or no run on pushes to the main branch: both leave a pushed credential
  or a direct push without its check.
- Auto-deploy on green: the approval of a person stays.

## Still open

- The one-job form has been measured in one setup only (KI-43).
- Values marked as simulated or calculated in this file have not been confirmed by a run.
- A database in memory for tests has not been tried.
