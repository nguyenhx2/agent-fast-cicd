# Runners, workspaces and caches

## Which runners

- Public repository: GitHub's hosted runners. A self-hosted runner must not run pull requests
  from forks of a public repository, because their code would run on that machine. GitHub's own
  guidance is that self-hosted runners should almost never be used for public repositories.
- Private repository, own machine: acceptable while no pull request comes from outside. The
  code of every pull request runs there, so keep credentials off the runner, keep the token
  read-only, and check out with `persist-credentials: false` (KI-60).
- A runner should accept jobs of its repository only, and check workflow file and event before the
  first step. Put that check into the runner image, which a pull request cannot change, and rebuild
  the image after a workflow change (KI-60). Just-in-time runners take one job each.

## One job or several

Count jobs as well as steps. On a single self-hosted runner, each job that became ready only because
another one ended can wait up to about a minute for the runner. A job that is queued already starts
within seconds. This was observed in one setup and is no documented rule of GitHub (KI-43).

- One self-hosted runner: one job. Plan, secret scan, build and tests are steps, the tasks run
  side by side inside a step, and the last step is the gate. Start from
  `templates/ci-single-runner.yml` and `templates/fast-cicd.single-runner.json`.
- Hosted runners, or several runners: separate jobs, `templates/ci.yml`. They run at once, and
  that gains more than the edges cost.
- Unsure: `ci_times.py measure` prints the idle time between jobs of a run. If it is a large part
  of the wait and one runner did all the work, use the one-job form.

The one-job form has a price. A part that was not selected shows as a skipped step, not as a
skipped job. One time limit covers everything. A cancelled job may not reach its last step, so the
job itself must be the required status check. Its protection against a wrong green is the gate
step (KI-23): `if: always()`, `STEPS: ${{ toJSON(steps) }}`, and every part a step with an id, a
name that starts with the part's name, and exactly the condition
`${{ !cancelled() && contains(steps.plan.outputs.run, ',<name>,') }}`. `audit.mjs` checks all of
it. A script that switches the work tree cannot vouch for itself, so an inline step compares HEAD
with the commit of the run first (KI-24).

On a single self-hosted runner, one run each, the one-job form took 4 min 27 s from trigger to end
and the form with several jobs 8 min 57 s. The one-job run had a warm build cache, so do not expect
a fixed factor.

## How many

Count before adding. `ci_times.py measure` prints the most jobs that ran at once: that is the
number of runners that really work. Then simulate the count you think of, after checking the
simulation against the present state (`optimise.md`). Read the average beside the peak: a run
with a peak of 6 and an average of 4 did not use its runners. With `--plan` (the `needs` of the
workflow) and `--runners N`, `measure` reports when ready jobs waited while runners were free, and
how many runner-minutes stayed unused.

- Check that all runners really work before you count on them. In one run with more
  runners, ready jobs waited while runners were free, and the run was not faster (KI-42).
- Runners that take one job each need time to come back. In one measured setup it was 68 seconds after
  every job, about 24 runner-minutes for a run of 21 jobs, and no job time shows it. Measure it, and
  put tiny jobs together (KI-48).
- The same container can take the next job after a full clean-up instead of a restart. That cut the 68
  seconds to 8 to 14, but the whole run did not get visibly faster. The clean-up must remove the work
  and temp folders, the home folder except the runner's own files, every process the job left, and
  every database or server it started. Prove it: a first job leaves a file and a process on purpose,
  and a second one looks for them. It is weaker than a new container, so the owner decides, and it is
  never an option where code from outside can run.
- The longest job is the floor of any schedule.
- All runners of one computer share its network and disk, and every job adds a checkout, an install
  and artifact transfers. In one measured setup a pipeline rebuilt with more jobs was not faster in
  its first run: these steps took 74 of 250 runner-minutes, against 21 of 216 before. Whether the
  network was slower or more jobs downloaded at once was not separated (KI-44).
- On self-hosted runners put git history and packages into the runner image. Checkout and install
  then take a stable few seconds. In the same setup the pipeline went from 48.0 to 39.5 minutes
  (trigger to last test job) and from 250 to 174 runner-minutes, one run each. Test parts were
  divided better at the same time, so the gain is not from the image alone.
- Download time swings a lot: the longest checkout took 76 s in one run and 593 s in another.
  Compare several runs before you judge a change.
- A job that only reads results needs no checkout (KI-45).
- On your own machine a failed test can be seen before its job ends: a small loop that only reads the
  result folders of the running containers. Ignore folders older than the run, and jobs whose tests
  are expected to fail. In one setup it named failed tests 10 minutes early.
- On one shared computer jobs can slow each other down. Give each runner fixed CPU and memory, one
  job at a time and its own container engine.
- More runners shorten the wait and raise the load on the machine. Report both numbers.

## Concurrency

```yaml
concurrency:
  group: ci-${{ github.event_name == 'schedule' && 'schedule' || github.event_name == 'workflow_dispatch' && github.run_id || github.ref }}
  cancel-in-progress: true
```

- A new push cancels the older run of the same branch, on the main branch too. That is safe because
  the next run starts from the last commit that passed (KI-01).
- Scheduled and manual runs have groups of their own, or one cancels the other (KI-51).
- Do not use a concurrency group as a lock for a shared resource. One run may be pending per group;
  the next one evicts it (KI-52). Give each run its own resource names instead.
- `queue: max` cannot be combined with `cancel-in-progress: true`.

## A workspace that survives (self-hosted)

Keeping files between jobs saves the most time and is the easiest way to a wrong green. Rules:

- Keep only what is slow to rebuild and safe: the dependency folder (a frozen install brings it in
  line with the lock file) and a compile cache that is keyed by content.
- Delete together what belongs together: build output and incremental build information (KI-16).
- Delete caches that do not follow changes across files, such as a lint cache inside a build cache
  (KI-15).
- `actions/checkout` with `clean: true` deletes the dependency folder (KI-32). Use `clean: false`
  and clean yourself, or `checkout.mjs`. `clean: false` without a clean step lets old output stand
  in for a build that wrote nothing (KI-28): remove everything git does not track except the
  dependency folder (`git clean -ffdx -e /node_modules`), then install from the lock file:

```yaml
      - id: fast
        run: node ci/checkout.mjs --keep node_modules
      - if: steps.fast.outputs.done != 'true'
        uses: actions/checkout@<commit id>
        with:
          clean: false
          persist-credentials: false
```

`checkout.mjs` switches to a commit an earlier job of the run already fetched. In one measured setup
that was about 20 s faster per job than the action. It falls back when the commit is missing, when
tracked files have changes or when the tree is not clean afterwards; it removes stale lock files; it
refuses to run outside CI (KI-58, KI-59). The first job of a run still needs the action to fetch the
commit.

## Caches

- Safe to share: tools baked into the image, images pinned by digest, stores that jobs can only
  read.
- Not safe: any cache a job can write and a later run reads, a package cache included. The code of
  one pull request could leave something for the next (KI-61). No dependency cache for code nobody
  has reviewed.
- Self-hosted: keep the package store on a disk of the runner. Saving it to the hosted cache can
  cost 5 to 8 minutes per job (KI-31).
- Hosted: the cache holds 10 GB per repository by default and evicts by last access and after 7
  days without use. A run restores caches of its own branch, the default branch and the base of its
  pull request, so a pull request cannot poison the cache the main branch reads, but a cache the
  main branch wrote is read by pull requests.
- Measure before caching. A cache that saves less than its save and restore time is a cost.

## Windows runners

- Started from a logon task, the runner can find the WSL launcher before Git Bash, and every bash
  step fails. Put Git Bash first on `GITHUB_PATH` in the first step (KI-54). The kit needs no shell.
- No bind mount of the checkout into Linux containers (KI-30).
