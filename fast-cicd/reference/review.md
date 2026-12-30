# Review: can this pipeline end green wrongly?

A review answers one question for each way the pipeline can say yes: what would have to be true
for that yes to be wrong? Report findings as file, line, the wrong green it allows, and the fix.
Do not report style.

## 1. Run the audit

```text
node ci/audit.mjs .github/workflows/ci.yml
node ci/audit.mjs --gate none .github/workflows/deploy.yml
node ci/plan.mjs check
node ci/plan.mjs lanes
```

`audit.mjs` finds: trigger filters that skip the whole workflow, a missing or weak gate, jobs the
gate does not wait for, jobs that do not follow the plan, job-level `continue-on-error`, missing
time limits and permissions, unpinned actions. In the workflow the configuration names it also
refuses every step whose command can hide a failure: a step is one line, programs joined with `&&`,
and longer logic goes into a script file or a task. It reads line by line and reports what it cannot
read. Without the kit in the repository, run the scripts from the skill folder against the files.

## 2. Read what no script can see

- Lanes against reality. For every check, open the script it runs and list the files it reads.
  Each must fall into a lane that runs the job (KI-12). Enter them as `inputs` so `plan.mjs check`
  keeps it true. Paths built while the program runs cannot be found by reading; the weekly full run
  is the net for those.
- Every lane that runs nothing. Is each file type in it really read by no job? Documents that
  are built into a site or parsed by a test are inputs.
- Scans. Does each prove what it read (`scans.md`)? Is the history scan over every commit of
  the range, merges included? Is anything bind-mounted?
- Steps that only report. The audit sees the workflow, not the scripts it calls. Look there, in
  `package.json` and in workflows without a configuration for `continue-on-error`, `|| true`, a pipe
  without `pipefail`, an exit code read from the wrong command. Each can turn a failure into a pass.
- Caches and kept workspaces. Can a kept file make a check pass on stale input (KI-15, KI-16)?
  Can a pull request write something a later run reads (KI-61)?
- Reuse of an earlier result, in a script of the repository's own too. Does it check the base branch
  of the pull request behind the run? Workflow path, success, repository and tree are not enough: a
  pull request into another base runs the workflow file of that base (KI-76). `doubtAbout` in
  `plan.mjs` is the check to port. A stored record may only name the run; the API confirms the rest.
  Each job or step counts only if it succeeded in that run, under a name that no other one has.
- Tests that cannot fail. A suite that guards a protection needs a negative control: switch
  the protection off, the suite must go red, restore, run again (KI-20).
- Shards. Is there a final proof that every test file ran once (KI-17)?
- Deploy. Is it the tested image, after approval, with a health check and a way back (`cd.md`)?
- Rights. Which job holds a token that can write, and which runs code of a pull request? They
  must not be the same job.

## 3. Denied cases

A guard is proven when the failure was planted and the pipeline said no. Run the ones that apply,
on a branch, and record each as: case, expected, result, where (local or runner), date.

| Case | Expected |
|---|---|
| A red or cancelled run on the main branch, then a push that only changes documents | The second run selects the jobs of the first |
| A selected job is cancelled | Gate red |
| A selected job is skipped (break its `if`) | Gate red |
| A file in a path no lane knows | Everything runs |
| A force push | Everything runs, whole history scanned |
| A passed-tree record from a fork, another workflow or a failed run | Not reused |
| A passed run of a pull request from the same commit into another branch | Not reused |
| A job or step that was skipped in the earlier run, although that run passed | Runs now |
| A made-up secret added in one commit and removed in the next | Secret scan red, value not printed |
| A made-up secret only in the resolution of a merge commit | Secret scan red |
| A scan pointed at a range or tree it cannot read | Red, with the count that is missing |
| A file moved from one lane to another | Both lanes run |
| A file with a non-ASCII name | Classified by its real name |
| A test file left out of every shard | The final proof is red |
| A check that reads build output, with the build removed | Red, and not on stale output |
| The protection a suite guards, switched off | The suite is red |

A planted secret stays a local proof on purpose: pushed, it keeps the branch and every later
history scan red. Use a value that is made up and matches a rule.

## 4. The independent reader

After a change of your own, let a reader who wrote none of it answer the question "can this end
green wrongly, and does each script do what its description says?" on the diff. Such a review has
found serious gaps in a version its author held for finished. One round, then fix what is real and
stop.
