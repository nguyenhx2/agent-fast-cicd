# Optimise: measure, name the cause, change one thing, prove it

## 1. Measure

```text
gh api "repos/OWNER/REPO/actions/runs/RUN_ID/jobs?per_page=100" > run1.json   # once per run; two or more runs
python scripts/ci_times.py measure run1.json run2.json
gh run view RUN_ID --json jobs,createdAt > run1.json   # shorter, but without runner names and waiting times
```

It prints, per run: wall time (the wait), runner-minutes (the compute), the queue time before the
first job, the most jobs that ran at once and the average (a peak of 6 with an average of 4 means
the runners were not all used), and per job its three slowest steps. With `--plan plan.json` (the
`needs` of the workflow) and `--runners N` it also reports when ready jobs waited while runners
were free, and how many runner-minutes stayed unused. Timestamps do not tell the reason (KI-70); one
possible reason is a runner that needs a minute to come back after each job (KI-48).
Take green runs of the same kind of change. Note date, number of runs and what else the machines
were doing. From a file of the REST API `measure` also prints how many different runners took the
jobs and how long all jobs waited from creation to start; it says "unknown" when a job lacks the
value, and never guesses.

Two numbers describe every state and every change: the wait from trigger to gate, and the
runner-minutes. Runner-minutes stand in for compute. Power is not measured, so make no claim in
kWh, money or CO2.

## 2. Give every minute a cause

Go through the jobs and their slow steps, largest first, and sort each into one cause. Only
"needed" stays in the path of a change.

| Cause | How to recognise it | What to do | Where |
|---|---|---|---|
| Repeated | This exact tree has already passed (push after a merge), or the same build runs in several jobs | Reuse the result for the identical tree; share a build only when loading it is faster than building it | `plan.mjs`, `lanes.md`; KI-36, KI-40 |
| Shared limit | Many jobs each spend a long time in checkout, install or artifact steps, and the sum over all jobs is a large share of the runner-minutes | Add these steps up over all jobs before adding jobs or runners: more jobs mean more checkouts and more downloads. Then look for the limit all runners share (network, disk, processor), and name one only when a measurement separates it from the others. Fewer jobs, no checkout where none is needed, git history and packages in the runner image | KI-44, KI-45 |
| Irrelevant | The job reads no file of the change (a document, another package) | Lanes: select jobs from changed files | `lanes.md`; KI-37 |
| Misplaced | The result does not decide whether the change may be merged: report-only passes, tests on a list of accepted failures | Move it to the scheduled full run and state what is seen later and how much later | job option `fullOnly`; KI-34, KI-35 |
| Slow, cause unknown | A step is long and nobody can say why | Find the cause before touching the check: time the step by parts, compare with a run outside CI | KI-30, KI-31, KI-32, KI-33 |
| Queueing or idle | Jobs wait for a runner, for a job they do not need, or run one after another on purpose | Cancel superseded runs, run tasks side by side, balance shards, then count runners | `tasks.mjs`, `shards.md`, `runners-and-caches.md`; KI-38, KI-53 |
| Needed | The result decides the merge and reads the change | Keep it, and make it as fast as it can be: shards, shallow checkout, no reinstall | `shards.md` |

A check in "misplaced" is moved, never dropped. A test that must pass never moves. If you cannot
say which cause a minute has, it is "slow, cause unknown": look before you cut.

## 3. Change one thing, the largest first

Suggested order. Measure after each step, because a rebuilt pipeline can bring no gain (KI-44).

1. Slow for an unknown reason (largest single gains, and nothing is weakened).
2. Repeated: no second run of a tree that passed.
3. Irrelevant: lanes.
4. Misplaced: report-only work to the scheduled run.
5. Queueing: tasks side by side, shards by measured time, superseded runs cancelled. On one
   self-hosted runner, look at the idle time between jobs that `measure` prints: each job that
   waits for another one can cost up to about a minute (KI-43), and the fix is fewer jobs
   (`runners-and-caches.md`, "One job or several").
6. More runners, last. They cost runner capacity and help only until the longest job or the
   machine is the limit. Check first that the runners you have all work (KI-38, KI-42).

Before buying runners or parts, simulate:

```text
python scripts/ci_times.py simulate run.json --plan plan.json --runners 4 6 8
```

The recorded run does not know which job waits for which, so copy the workflow's `needs` into the
plan file. Simulate the present state first. If it is not close to the measured wall time, do not
use its other numbers. The simulation leaves out the wait for a runner, offline runners and jobs
slowing each other down on one machine; in one measured setup it was 13 minutes too optimistic
(KI-70). A simulated value is a reason to try something. It is never reported as a result.

Starting the longest jobs first: GitHub has no job priority, only `needs`. In one setup the short
jobs waited for a quick job, so the long ones were queued first. Three full runs then took 34.3, 34.6
and 36.0 minutes, against 39.5 in one run before, with about the same runner-minutes. This decides the
first wave only: GitHub did not hand out waiting jobs in the order of the queue, and in each run long
jobs still waited 12 to 23 minutes. For small changes holding short jobs back was slower in a
simulation (KI-72). Simulate your own pipeline before you try it.

## 4. Prove it

- Compare runs only with the number of runners beside them. In one setup a run after a change took
  16.1 min against 11.2 and 12.2 before, although every job got shorter (runner-minutes 43.2 against
  58.8 and 62.3): it had 6 runners with at most 4 jobs at once, against 9 with at most 7, and test
  parts waited 86 to 559 s for a runner (KI-83). Repeat the run when the runners differ.
- Run the changed pipeline and measure it the same way. Report before and after, wait and
  runner-minutes, with kind (measured, simulated, estimated), date, runs and conditions. A slower
  result is reported like any other.
- Credit a saving in one step only against a control: the same step in a job the change did not
  touch, in the same run, or a run of the same day without the change. In one setup a checkout fell
  from 27-56 s to 11 s after a change, and the untouched job of the same run fell to 11 s as well
  (KI-81).
- Prove that it still says no: `review.md` lists the denied cases. At least the ones your change
  touches.
- Run `audit.mjs` and `plan.mjs check`.

## 5. Stop

Stop when the remaining time is "needed", or the next step saves less than about a tenth of the
current wait, or costs more to build and keep than it saves. Say what is left, with its cause, and
leave it. A merge of a tiny correction without a full run is the owner's decision and never the
pipeline's: run the affected test locally and write down what did not run.
