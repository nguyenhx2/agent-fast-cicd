# Benchmarks

Recorded runs from two private repositories that use their own runners, measured on 26 and 27
December 2026. Every row is one run. **Wait** is the time from the trigger to the end of the last
job, taken from GitHub's timestamps. **Runner time** adds up the time of all jobs. Take the values as examples: another repository
has other tests and other machines.

## One runner, a monorepo with web app, API and database package

Before, every change ran every step, one after another: 36 min 18 s of runner time. The wait was not
recorded and cannot have been shorter.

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

## Six runners on one machine, a large test suite

Here the wait ends with the last test job.

| Pipeline | Wait | Runner time | All checkouts | All installs | Result |
|---|---|---|---|---|---|
| Before | 52.6 min | 216 min | 6.7 min | 5.1 min | red, one job stopped at its time limit |
| Plan and balanced test parts | 48.0 min | 250 min | 42.8 min | 22.2 min | red, real test failures |
| The same, with Git history and packages in the runner image | 39.5 min | 174 min | 0.8 min | 3.1 min | green |

With plan and test parts alone the run got a little shorter but used more runner time: checkouts and
installs together grew from 12 to 65 minutes. How much of the last step comes from fewer downloads,
and how much from better divided tests, was not measured separately.

## What did not help

- Splitting the work into more jobs on a single runner.
- More jobs on several runners while each of them downloads the history and all packages again.
- Trusting a simulation. One predicted 40.6 minutes from the first job to the last, and the
  run took 53.4.

## Not measured yet

- the nightly and the weekly run started by their schedule; so far they were started by hand
- a change in the database package alone
- several of the cases above more than once
- GitHub's hosted runners
- power
