# Benchmarks

What private repositories gained with fast-cicd, measured between 21 and 28 December 2026 on their own
runners. The comparison comes first, the runs behind it follow. Take the values as examples: another
repository has other tests and other machines.

**Wait** is the time from the trigger to the end of the last job, taken from GitHub's timestamps.
**Runner time** adds up the time of all jobs.

## Before and after

### One runner, a monorepo with web app, API and database package

Before, every change ran every step, one after another. That took 36 min 18 s of runner time, one run.
The wait was not recorded and cannot have been shorter, so the savings are at least the ones shown.

| Change | Before | With fast-cicd | Time saved | What made the difference |
|---|---|---|---|---|
| Everything | 36 min 18 s | 4 min 52 s | 31 min (86%) | commands side by side, faster code scan, report moved to the nightly run |
| Small change in the web app | 36 min 18 s | 3 min 12 s | 33 min (91%) | only the checks that read the changed files |
| Push to the main branch after merging a tested pull request | 36 min 18 s | 45 s | 35 min (97%) | the result for the same files is reused |
| Documents only | 36 min 18 s | 37 s | 35 min (98%) | no build and no tests |

The value for everything is the median of nine runs between 4 min 00 s and 7 min 38 s. The others are
one run each. After a merge the wait was longer twice, for the reasons given
[below](#push-to-the-main-branch-after-merging-a-tested-pull-request).

Two steps of the full run explain a large part of the gain:

| Step | Before | With fast-cicd | Time saved |
|---|---|---|---|
| Code scan that blocks the merge | 614 s | 24 s | 590 s (96%) |
| Second scan for a report that blocks nothing | 845 s in every run | only in the nightly run, 34 to 55 s | 845 s for every change |

The price of the second row: lower findings are seen up to 24 hours later.

### Six runners on one machine, a large test suite

| | Before | With fast-cicd | Saved |
|---|---|---|---|
| Wait until the last test job ended | 52.6 min | 36.0 min | 16.6 min (31%) |
| Runner time | 216 min | 167 min | 49 min (22%) |
| Result | red, one job stopped at its time limit | green | |

Each column is one run. With fast-cicd it is the slower of two green runs; the other took 34.6 minutes
and 168 minutes of runner time. All checkouts together fell from 6.7 to 0.8 minutes and all installs
from 5.1 to 3.1, measured in the green run before the long jobs were queued first.

Against the best earlier runs the gain is smaller. With four runners the old pipeline took 44.9 and
51.1 minutes from the trigger to the end, with 159 and 177 minutes of runner time. The new run is 19%
shorter than the faster of the two and saves no runner time against it.

### Wrong green

| Situation | An earlier version of the same pipeline | With fast-cicd |
|---|---|---|
| Documents-only push after a failed push | the branch looked green | red, tried on the runner |
| Secret scan that reads 0 commits | green | red, tried on a local machine |
| Code scan that reads fewer files than the repository holds | no message | the files are counted, and a missing one is red |

## The runs behind it: one runner

Every row is one run.

### Full run

| Pipeline | Wait | Note |
|---|---|---|
| One job, commands side by side | 4 min 00 s | |
| One job, commands side by side | 4 min 13 s | |
| One job, commands side by side | 4 min 27 s | |
| One job, commands side by side | 4 min 34 s | the nightly run, started by hand: scans the whole history and writes the full report as well |
| One job, commands side by side | 4 min 52 s | |
| One job, commands side by side | 5 min 26 s | empty build cache |
| One job, commands side by side | 5 min 52 s | |
| One job, commands side by side | 6 min 16 s | forced by hand on files that had already passed: the record was ignored |
| One job, commands side by side | 7 min 38 s | 2 min 17 s of it behind another run |
| Separate jobs | 5 min 49 s | |
| Separate jobs | 6 min 53 s | |
| Separate jobs | 8 min 57 s | the runner stood idle between jobs for 2 min 48 s |
| Separate jobs | 12 min 15 s | another run used the same runner |

In these runs the one-job form was faster and steadier on a single runner: no job has to wait until
another one hands over the runner.

With an empty build cache the web build took 99 s, with a warm one 66 to 83 s. The load of the machine
differed between these runs.

### Smaller changes, one job

| Change | Wait | Note |
|---|---|---|
| Documents only | 37 s | |
| Small change in the web app | 3 min 12 s | |
| The same change taken back | 2 min 58 s | |
| Files that had already passed, pushed again | 42 s | |
| Documents only, in a pull request that also changes the web app | 2 min 57 s | a pull request is compared with its base branch, so the web checks run again |

### Planted faults

Each fault was tried once on the runner. A run that did not pass must also leave no record that a
later run could reuse.

| What was planted | Result |
|---|---|
| A type error | red, no record |
| A documents-only push after that red run | red, no record: the broken file is still part of the comparison |
| A cancelled run | not green, no record |
| A documents-only push after the cancelled run | ran the checks that the cancelled run had not finished |
| One step switched off, and one failure hidden with `continue-on-error` | red, both steps named, no record |
| Required steps taken out of the workflow file | red, every missing step named, no record |

### Push to the main branch after merging a tested pull request

| Wait | Note |
|---|---|
| 43 s | |
| 45 s | |
| 2 min 47 s | first push with the new pipeline: no earlier result was on record, so the whole history was scanned |
| 5 min 14 s | waited behind another run |

### Code scan that blocks the merge

| How the files reach the scanner | Time |
|---|---|
| Checkout mounted into the container | 614 s |
| Files streamed into the container | 24 s |
| Files streamed into the container | 19 s |

The rules, the files and the findings were the same.

## The runs behind it: six runners

Here the wait ends with the last test job. In the three runs with the long jobs queued first it counts
from the start of the first job, in the others from the trigger.

| Pipeline | Wait | Runner time | All checkouts | All installs | Result |
|---|---|---|---|---|---|
| Before | 52.6 min | 216 min | 6.7 min | 5.1 min | red, one job stopped at its time limit |
| Plan and balanced test parts | 48.0 min | 250 min | 42.8 min | 22.2 min | red, real test failures |
| The same, with Git history and packages in the runner image | 39.5 min | 174 min | 0.8 min | 3.1 min | green |
| The same, with the long jobs queued first | 34.3 min | 175 min | not noted | not noted | red, one wrong test |
| The same, with the long jobs queued first | 36.0 min | 167 min | not noted | not noted | green |
| The same, with the long jobs queued first | 34.6 min | 168 min | not noted | not noted | green |

With plan and test parts alone the run got a little shorter but used more runner time: checkouts and
installs together grew from 12 to 65 minutes. How much of the last step comes from fewer downloads,
and how much from better divided tests, was not measured separately.

Queueing the long jobs first saved 3 to 5 minutes against the single run before it. In each of the
three runs one or two long jobs still waited 12 to 23 minutes, because GitHub does not hand out waiting
jobs in the order of the queue.

Runner time counts jobs only. After each job a runner needed another 68 seconds until it was ready
again (median of 158 restarts), because it takes one job and then starts fresh. For a run of 21 jobs
that adds about 24 minutes. With a full clean-up in place of the restart it was 8 to 14 seconds. Two
green runs after that change took 38.3 and 35.8 minutes until the last job ended, with 188 and 180
minutes of runner time. They had more tests than before and other work on the machine, so a gain for
the whole run is not proven.

### Testing the joined branch before the first push

| | Before | After |
|---|---|---|
| Starts of the pipeline caused by faults that exist only in the join | 3 | 0 |
| Local checks before the push | not recorded | about 12 min |

One release each. The first one had eight starts in all; the other five came from pushing more work or
were the first start. The second release was green at its first start. It was smaller and had no database migration, so this is no clean
comparison. The local round found two faults that CI would have reported, both with the one-line
checks of the workflow file, which take under a minute.

### Deploy after a promotion, reusing what the pull request built

A promotion pull request from an integration branch into the release branch, merged with a merge
commit. After the change the deploy ships the bundle that the pull-request run built for the same
tree, instead of building and testing it again (`fast-cicd/reference/cd.md`).

| | Before: builds and tests again | After: ships the tested bundle | Saved |
|---|---|---|---|
| Wait | 8.1 and 9.8 min | 6.3 min | 22 to 36% |
| Runner time | 14.9 and 19.7 min | 3.9 min | 74 to 80% |

Two deploys before and one after. Part of the 6.3 minutes was a wait for a free runner; without it the
deploy would take 3.6 minutes (simulated). The pull-request run takes about 19 s longer, to pack and
upload the bundle.

### A step saving without a control

A sparse checkout left out about a third of the compressed tree. One run with the change, one control
run of the same day without it.

| Run | Checkout of the changed job | Checkout of a job the change did not touch |
|---|---|---|
| Earlier runs, number not recorded | 27 to 56 s | |
| With the change | 11 s | 11 s |
| Control run of the same day, without the change | 12 s and 28 s | |

The untouched job got as fast as the changed one, so the saving is not credited to the change.

### Test parts after refreshing the table of times

| Table of times | Slowest part above the average part | Runs |
|---|---|---|
| About six weeks old, nearly a third of the files without a time | 10 to 27% | number not recorded |
| Median of 4 full runs, every file with a time | 13% | 1 |

The refreshed values were about 1.6 times the old ones, so the target time per part had to go from 200
to 340 to keep the same number of parts.

### A promotion run with fewer runners

The same pipeline for a promotion pull request, before and after a change that made every job shorter.

| Run | Wait | Runner time | Slowest test part |
|---|---|---|---|
| Before | 11.2 min | 58.8 min | 626 s |
| Before | 12.2 min | 62.3 min | 597 s |
| After | 16.1 min | 43.2 min | 413 s |

Before, 9 different runners took the jobs, with at most 7 at once. After, 6 runners, with at most 4 at
once, and test parts waited 86 to 559 s for a runner. Every job got shorter and the wait still grew;
without the runner count beside it, the comparison would blame the change. Why fewer runners were free
was not recorded.

## What did not help

- Splitting the work into more jobs on a single runner.
- More jobs on several runners while each of them downloads the history and all packages again.
- Two test groups side by side in the same job. The run on six runners took 36.5 minutes before and
  after, one run each. The five jobs concerned used 78.9 instead of 82.3 minutes of runner time, and
  each group needed over 40% longer beside the other. The machine was busier in the second run, so a
  small gain may be hidden.
- Trusting a simulation. One predicted 40.6 minutes from the first job to the last, and the
  run took 53.4.

## Not measured yet

- the nightly and the weekly run started by their schedule; so far they were started by hand
- a change in the database package alone
- several of the cases above more than once
- GitHub's hosted runners
- power
