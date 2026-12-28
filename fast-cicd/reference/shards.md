# Slow suites: parts by measured time

Split a suite only when it is "needed" time and longer than the wait you aim for. Parts cost
runner-minutes: each pays its own set-up.

## Split

```text
git ls-files ":(glob)tests/**/test_*.py" > test-files.txt
node ci/shards.mjs suggest --files test-files.txt --times ci/test-times.json
node ci/shards.mjs split   --files test-files.txt --times ci/test-times.json --shards 5 --index 2
```

- Whole files, by measured time, the longest first into the emptiest part.
- `ci/test-times.json` is `{ "path": seconds }`, kept in the repository and refreshed from the
  reports of recorded runs. A file without a time gets the median, so a new test is never dropped.
- Refresh the whole table at once, from the median of several full runs, never file by file: times
  of one week and of another do not mix. Look at `withoutTime` in the output of `split` (without
  `--index`): many files without a time mean the table is stale. When the new values are on another
  scale, set again whatever was derived from the old ones, such as a target time per part. In one
  setup a table of about six weeks lacked nearly a third of the files and its values were about 1.6 times too
  low; refreshed, the slowest part went from 10 to 27% above the average to 13%, in one run (KI-82).
- The longest file sets the limit. `suggest` prints the longest part for each count and where more
  parts stop helping. An example, calculated from recorded test times with one file of 9.2 minutes:
  three parts take 20.2 minutes at most, five 12.9, six 12.3. Five is enough there, and after that
  the file itself has to be split (KI-39).
- The calculation counts test time only. A real part also pays for its set-up and for the load of
  the jobs beside it, so measure the parts after the split.
- Write the number of parts in one place and feed the matrix, the test command and the final proof
  from it.
- A new test file can move other files to another part. A test that then fails for the first time
  mostly relies on data of its old neighbours (KI-22).
- An empty part prints no file. Make the test command run nothing then; many runners run
  everything when given no file.

## Prove that nothing fell out

Each part writes the list of test files it really ran, taken from the report of the test runner and
not from the list it was given, and uploads it. A final job that needs all parts runs:

```text
node ci/shards.mjs verify --files test-files.txt --ran part-1.txt --ran part-2.txt ...
```

It fails unless every test file ran in exactly one part. Without it, a file that no part picked up
is a green run (KI-17). The gate must wait for this job.

## Around the split

- Each part gets its own database, port and compose project, named from run id, attempt and part
  (KI-52). In a throwaway test database the waiting for the disk can be switched off (for
  PostgreSQL: `fsync=off`, `full_page_writes=off`). Never in a database that holds data.
- Sharing one build between the parts is a measured choice: share it only when loading it is
  faster than building it (KI-40). In one measured setup building again in each job took 3.8 minutes
  in total, and moving the build output between jobs 8.8.
- Check the runners first. More parts change nothing when all runners are busy (KI-38, simulated):
  `ci_times.py measure` prints the peak and the average of jobs that ran at once.
- A short job in place of a whole suite (only the tests that read the changed files) is a lane, see
  `lanes.md`. Generate its list from the sources and keep it true with a test. Tests that relied on
  others running before them can show it now (KI-22).
- Two groups of tests side by side in one job share its processors and its database. In one measured
  setup that brought nothing (KI-47), so check first what one group leaves unused. If you do it, use
  `tasks.mjs` and not `&` with `wait` (KI-68), give each group its own database, and first run each
  one alone against an empty database (KI-22).
- Browser tests that wait for a quiet network can hang until their time limit on a busy machine. Wait
  for something visible on the page instead.

## What may move to the scheduled run

Only a test whose result does not decide whether a change may be merged, for example tests on a
list of accepted failures. They still run in a pull request that touches them, their list, or the
code they are about. A test that must pass never moves.
