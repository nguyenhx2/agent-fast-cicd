# Case log

Cases met while pipelines were built and made faster: what happened, why, what fixed it, and how
sure we are. Look for your symptom under its topic. The rules that came out of these cases are in
the [known issues](../fast-cicd/reference/known-issues.md) of the skill, named here as KI numbers.
This page is written by `tools/history.py` from [history.json](history.json); do not edit it by hand.

| Topic | Cases |
| --- | --- |
| [A pipeline that ends green wrongly](#a-pipeline-that-ends-green-wrongly) | 33 |
| [Slow pipelines](#slow-pipelines) | 28 |
| [Runners and caches](#runners-and-caches) | 22 |
| [Tests](#tests) | 14 |
| [Deploy and release](#deploy-and-release) | 12 |
| [Measuring](#measuring) | 8 |
| Total | 117 |

## A pipeline that ends green wrongly

<a id="h-007"></a>
### A secret scan is green after scanning 0 commits

- What happened: The log said that 0 commits were scanned, and the job passed.
- Why: git failed inside the container because of a linked worktree or file ownership, and the scanner still ended with exit code 0.
- What fixed it: Compare the number of scanned commits with the number of commits in the range.
- How sure: Seen in a real pipeline. The fix was tried on a local machine (H-024). (H-007, one-runner setup; rules: KI-06)

<a id="h-008"></a>
### A code scan reads fewer files and says nothing

- What happened: Fewer files were scanned than the repository holds, without a message.
- Why: Possible causes are export-ignore in .gitattributes, a memory limit, and ignore rules that differ outside a git repository.
- What fixed it: Compare the number of scan targets with the number of tracked files.
- How sure: Seen in a real pipeline. With the check in place, two runs scanned every tracked file. (H-008, one-runner setup; rules: KI-09)

<a id="h-009"></a>
### A completeness limit in per cent is too wide

- What happened: A scan was allowed to miss 5% of the files. In a tree with thousands of files that is a whole folder.
- Why: The limit was a share of the tree.
- What fixed it: Allow a small fixed number of missing files, and print their names.
- How sure: Found in review, before anything was missed. (H-009, one-runner setup; rules: KI-10)

<a id="h-010"></a>
### A check reads build output that does not exist yet

- What happened: A check failed at once after steps had been changed to run side by side. With a looser order it could have read half-written output and passed.
- Why: Nobody had written down which check reads the output of which task.
- What fixed it: Let each task name what it reads and writes, and derive the order from that.
- How sure: Seen in a real pipeline. The case without build output was tried on a runner and ended red (H-022). (H-010, one-runner setup; rules: KI-13)

<a id="h-011"></a>
### Two parallel tasks write the same generated files

- What happened: Type check and build of a web application disturbed each other when they ran together.
- Why: Both write the same generated module.
- What fixed it: Never run tasks together that write to the same place.
- How sure: Seen in a real pipeline, not measured. (H-011, one-runner setup; rules: KI-14)

<a id="h-012"></a>
### A check is skipped although a file it reads has changed

- What happened: A check was planned for API changes only. A web change could break it without anybody seeing it.
- Why: The check also scans the web source.
- What fixed it: Add a check to every lane whose files it reads.
- How sure: Seen in a real pipeline, not measured. (H-012, one-runner setup; rules: KI-12)

<a id="h-013"></a>
### A documents-only push hides a red run

- What happened: The main branch looked green although the code change before it had failed.
- Why: The push was compared with the commit before it. A force push had the same effect.
- What fixed it: Start the comparison at the last commit that passed. Without a usable record, run everything.
- How sure: Seen in a real pipeline. The fix was tried on a runner: a documents-only push after a red run was red, and after a cancelled run the unfinished checks ran. (H-013, one-runner setup; rules: KI-01, KI-02)

<a id="h-014"></a>
### Lint stays green after a rule became stricter

- What happened: Files that broke the new rule were not reported.
- Why: The kept build cache contained the lint cache.
- What fixed it: Delete the lint cache in the clean step.
- How sure: Seen in a real pipeline, not measured. (H-014, one-runner setup; rules: KI-15)

<a id="h-015"></a>
### A type build writes nothing

- What happened: The output folder was gone, and the compiler did not fill it again.
- Why: The incremental build information had been kept.
- What fixed it: Delete build output and incremental information together.
- How sure: Seen in a real pipeline, not measured. (H-015, one-runner setup; rules: KI-16)

<a id="h-016"></a>
### Skipping the whole workflow also skips the secret scan

- What happened: A change of documents ran without any check for credentials.
- Why: The workflow used paths-ignore. A skip instruction in a commit message has the same effect.
- What fixed it: Always start the workflow and decide for each job. A scheduled scan of the history is the net behind it.
- How sure: Seen in a real pipeline, not measured. (H-016, one-runner setup; rules: KI-11)

<a id="h-017"></a>
### The scanner's report cannot stand in for its verdict

- What happened: One scan pass was meant to give both the report and the blocking result.
- Why: The severity names in the JSON report do not match the command-line filter one to one.
- What fixed it: Run two passes and let the scanner's own exit code decide.
- How sure: Seen in a real pipeline, not measured. (H-017, one-runner setup; rules: KI-19)

<a id="h-022"></a>
### Red case: build output is missing

- What happened: A check reads output that has not been built.
- What fixed it: The build job and the gate must end red.
- How sure: Tried on a runner: both were red. (H-022, one-runner setup; rules: KI-13)

<a id="h-023"></a>
### Red case: a selected job is cancelled

- What happened: A job that the plan had selected is cancelled while the run is going on.
- What fixed it: The gate must fail.
- How sure: Tried on a runner: the gate failed and the run ended as cancelled. (H-023, one-runner setup; rules: KI-04)

<a id="h-024"></a>
### Red case: git cannot read the commit range

- What happened: A secret scan is given a commit range that does not exist.
- What fixed it: The scan must end red when it cannot read the range.
- How sure: Tried on a local machine: exit code 1. A clean range ended with exit code 0 and the right number of commits. (H-024, one-runner setup; rules: KI-06)

<a id="h-025"></a>
### Red case: a secret is added and removed again

- What happened: One commit adds a secret and the next removes it. The final difference no longer shows it.
- What fixed it: Scan every commit of the range and end red, with the value redacted.
- How sure: Tried on a local machine: found, exit code 1. It was not tried on a runner on purpose, because a pushed secret would keep the branch and the scheduled scan red. (H-025, one-runner setup; rules: KI-08)

<a id="h-026"></a>
### Red case: a planted flaw in the code

- What happened: A request value is evaluated as code.
- What fixed it: The code scan must block it.
- How sure: Tried on a local machine: one blocking finding, exit code 1. (H-026, one-runner setup)

<a id="h-034"></a>
### A checkout script cannot vouch for itself

- What happened: The script that switches to the commit of the run can itself be wrong, and then the wrong code is tested.
- Why: The script comes from whatever the workspace held before.
- What fixed it: Add a step written in the workflow itself that compares HEAD with the commit of the run after the switch.
- How sure: Found in review. (H-034, one-runner setup; rules: KI-24)

<a id="h-036"></a>
### A reviewer who wrote nothing finds the gaps

- What happened: The author held a pipeline for finished. A reviewer who had written none of it found three serious gaps.
- What fixed it: Let one agent build, a second model answer the same question on its own, and a third review with one question: can this end green wrongly?
- How sure: Seen once. The gaps were closed, and a second review passed. (H-036, one-runner setup)

<a id="h-042"></a>
### A hand-written list of unread folders is wrong

- What happened: A list named the folders that a part of the pipeline does not read. The tests opened files in several of them.
- Why: The list had been written after a manual search.
- What fixed it: Add a test that searches the test sources for paths they open and fails when one lies in a folder listed as unread.
- How sure: Seen in a real pipeline. Later the test found two more readers that a manual search had missed. The test cannot see paths that are put together while the program runs. (H-042, multi-runner setup; rules: KI-12)

<a id="h-056"></a>
### A secret in a merge commit is missed

- What happened: A secret scanner run with --all ended with exit code 0 and reported no leaks, although a merge commit held a secret.
- Why: git log shows no difference for a merge by default, so the scanner gets nothing to read. The option --cc does not help either.
- What fixed it: Compare every merge with its first parent, with --diff-merges=first-parent or -m. A scan of a whole history then took 174 s instead of 165 s.
- How sure: Reproduced on a local machine: missed without the option, found with it. (H-056, tests of this repository; rules: KI-07)

<a id="h-058"></a>
### Does the artifact API accept a similar name?

- What happened: A pipeline that reuses a result by its artifact name must not accept a similar name.
- What fixed it: The API of GitHub matches the full name exactly. A part of the name finds nothing.
- How sure: Tried against a public repository. (H-058, tests of this repository)

<a id="h-059"></a>
### A wrapper reports success for a failed tool

- What happened: A wrapper script ended with exit code 0 although the tool inside had stopped with an error.
- Why: A later echo replaced the exit code.
- What fixed it: Check for the files that the tool should have written.
- How sure: Found by reading the log. (H-059, tests of this repository; rules: KI-25)

<a id="h-067"></a>
### A last job that only lists the others is skipped when one fails

- What happened: The required check is satisfied although a job failed.
- Why: GitHub reports a skipped job as a success.
- What fixed it: Let the last job always run and check each result.
- How sure: Documented by the linked article. (H-067, public report; rules: KI-03; <https://jakewharton.com/fan-in-to-a-single-required-github-action/>)

<a id="h-073"></a>
### Red case: a selected step did not run

- What happened: A step skipped by its condition leaves a job green, and so does a failure under continue-on-error.
- What fixed it: Let the last step read the outcome of every step and compare it with the plan. A step that is skipped, missing, failed or run although it was left out must end red.
- How sure: Tried on a runner: one step switched off and one failure under continue-on-error. The run was red and named both. (H-073, one-runner setup; rules: KI-18)

<a id="h-077"></a>
### A failed check suppresses the secret scan

- What happened: The secret scan did not run when an earlier check in the same job failed.
- Why: A step does not run after a failed one unless it says so.
- What fixed it: Give independent steps the condition if: ${{ !cancelled() }}.
- How sure: Seen in a real pipeline, not measured. (H-077, one-runner setup; rules: KI-21)

<a id="h-084"></a>
### A result is reused for a tree that was never tested

- What happened: A record named a tree as passed, and nobody checked which tree the run behind it had tested.
- Why: Only the result of the run was confirmed.
- What fixed it: Read the tree of the run's head commit from the API and require that it equals the tree of the push. After the merge of a pull request that was behind its base, everything then runs again.
- How sure: Found in review. (H-084, one-runner setup; rules: KI-36)

<a id="h-085"></a>
### The last step trusts the workflow that it judges

- What happened: A scan step had been removed from the workflow. The last step did not miss it, and the run would have been green.
- Why: The list to compare with came from the same file as the steps.
- What fixed it: Give the script its own list. A step that is unknown, unnamed or missing makes the run red.
- How sure: Found in review. Later tried on a runner: with required steps taken out of the workflow file the run was red and named each of them. (H-085, one-runner setup; rules: KI-23)

<a id="h-086"></a>
### A red scheduled run is forgotten

- What happened: A scheduled run failed on the newest commit, and the next documents-only push would still have been green.
- Why: Two records described the same fact: the passed tree and the last passed commit. Only the first was withdrawn.
- What fixed it: Withdraw both records when a run fails.
- How sure: Found in review. (H-086, one-runner setup; rules: KI-01)

<a id="h-088"></a>
### The check for a tested tree says no after a red run

- What happened: After a merge the pipeline asked whether this tree had already been tested. The answer was no, and the full pipeline started by itself.
- Why: The run of the pull request had been red.
- What fixed it: Reuse a result only from a run that succeeded. The decision took 20 s.
- How sure: Measured, one run. (H-088, multi-runner setup; rules: KI-36)

<a id="h-091"></a>
### A CI kit passes its own tests and still allows a wrong green

- What happened: All tests of this skill's draft passed. Reviewers still found pipelines built from it that end green wrongly.
- Why: A required step could be removed unseen, a gate ending in || true was accepted, a task hid a failed first command, and a scan of zero files counted as clean. The fix for old build output then deleted whatever a task declared, files outside the repository included.
- What fixed it: Take the list of what must be present from the configuration, and write a case that must end red for each gap. Delete output only after every declared path was checked.
- How sure: Reproduced by tests of this repository on a local machine. H-073 and H-085 have red cases of the one-job form on a runner. (H-091, tests of this repository; rules: KI-23, KI-27, KI-28, KI-29, KI-36, KI-64)

<a id="h-098"></a>
### A flaky test was a real fault

- What happened: A browser test failed once on a slow machine. Repeating the job until it was green would have hidden a fault of the product.
- Why: The fault showed only when the page was slow.
- What fixed it: Find the cause before the job is repeated. With the processor slowed down in the browser three of four attempts failed, instead of one in many.
- How sure: Seen in a real pipeline. Later two more browser tests that failed only under load were real faults as well. (H-098, multi-runner setup; rules: KI-69)

<a id="h-107"></a>
### Another base branch could have supplied the result

- What happened: The design for reusing a bundle from a pull-request run accepted any successful pull_request run of the workflow on the head commit. The record of passed trees in this kit had the same gap up to version 0.1.1: a push could skip its tests on the word of a workflow file that nobody had reviewed.
- Why: A pull_request run uses the workflow of its merge commit. A pull request from the same head into another base, whose workflow file was edited, could upload the record under the same predictable name. The pull_requests field of the run was empty in 6 of 6 runs after the merge. The first design for the fix asked for the pull requests of the commit, but that list can leave out the one into the other base.
- What fixed it: plan.mjs reads the pull requests of the run's branch. Each one that can have started the run must go into the branch of the push, be older than the run and never have had another base. If that cannot be read in full, the jobs run and the plan says why.
- How sure: Found in review, no known use of the gap. The denied cases are tests against a fake API; the attack was not tried on the live service. The gap in the list of a commit is taken from GitHub's documentation. (H-107, multi-runner setup; rules: KI-76)

<a id="h-108"></a>
### The same tree is not the same build

- What happened: A bundle reused for an identical tree would have carried the version of the day it was built.
- Why: The build freezes a version made from the date and a deploy count into the bundle, and the record was named after the tree only.
- What fixed it: Name the record after the tree and every value the build freezes in.
- How sure: Found in one setup while the reuse was built; not measured. (H-108, multi-runner setup; rules: KI-77)

## Slow pipelines

<a id="h-001"></a>
### A change of one document runs the whole pipeline

- What happened: A corrected document took 36 min 18 s, because every job ran one after another.
- Why: Nothing looked at which files had changed.
- What fixed it: Let one plan job choose the other jobs from the changed files. An unknown path runs everything.
- How sure: Measured. After the fix a push that changed documents only took 37 s, one run. (H-001, one-runner setup; rules: KI-37)

<a id="h-002"></a>
### A code scan is slow because of a bind mount

- What happened: A code scan in a container took 614 s.
- Why: The checkout was mounted from Windows into a Linux container, and every file access crossed that border.
- What fixed it: Stream the tree into the container with git archive. The scan then took 24 s and 19 s, with nothing left out.
- How sure: Measured, two runs on a runner. A local run with the same image, rules, files and findings took 30 s. (H-002, one-runner setup; rules: KI-30)

<a id="h-003"></a>
### Every change waits for a report that decides nothing

- What happened: A second scan pass took 845 s, 39% of the run, and never blocked a merge.
- Why: Report-only work sat in the path of every change.
- What fixed it: Move it to the nightly run and to runs of everything. Lower findings are then seen up to 24 hours later.
- How sure: Measured. After the fix for slow file access (H-002) the same pass takes 34 to 55 s on a runner. (H-003, one-runner setup; rules: KI-35)

<a id="h-004"></a>
### The same tree is tested again after the merge

- What happened: A squash merge produced the tree that had just passed, and the whole pipeline ran again.
- Why: The run on the main branch did not know the result of the pull request.
- What fixed it: Reuse the result when the tree hash is identical and the API confirms that the recorded run succeeded. The secret scan still runs, because the history differs.
- How sure: Measured, see H-020 and H-083. (H-004, one-runner setup; rules: KI-36)

<a id="h-018"></a>
### Running tasks side by side shortens a full run

- What happened: A full run took 36 min 18 s with all jobs in a row.
- What fixed it: Use a plan, scans that read from a stream, tasks side by side and one gate. The jobs then added up to 8 min 28 s, and trigger to end took 12 min 15 s because a second run shared the only runner.
- How sure: Measured, one run. (H-018, one-runner setup; rules: KI-41)

<a id="h-019"></a>
### A full run on one runner in 9 minutes

- What happened: The rebuilt pipeline of H-018 was measured a second time with every job. The jobs added up to 6 min 9 s, and trigger to end took 8 min 57 s.
- Why: Part of the difference is a runner that stood idle between dependent jobs (H-021).
- How sure: Measured, one run, with less load than the first. (H-019, one-runner setup)

<a id="h-020"></a>
### A push after a merge reuses the result

- What happened: The push after a merge repeated the full 36 min 18 s, although the same tree had just passed.
- What fixed it: Skip build, tests and code scan with the reason that this tree has passed. The push then took 2 min 47 s, and a part of that was a secret scan of the whole history, because no passed commit was on record.
- How sure: Measured, one run. H-083 has the time with a record. (H-020, one-runner setup; rules: KI-36, KI-41)

<a id="h-037"></a>
### Scanning only the difference to save time

- What happened: Scanning only the changed code was proposed for a slow code scan.
- Why: The scan was slow because of a bind mount (H-002).
- What fixed it: Dropped: after that fix the full scan takes about half a minute, so nothing had to be weakened.
- How sure: The time of the full scan is measured. Scanning only the difference was not tried. (H-037, one-runner setup; rules: KI-30)

<a id="h-040"></a>
### Every merge repeats the whole run

- What happened: After each merge the same jobs ran again on the main branch and took as long as before.
- Why: The merge commit had exactly the files of the tested branch.
- What fixed it: Let a small workflow compare the two trees and ask the API for a successful run; if both agree, nothing runs again. When anything is unclear, everything runs.
- How sure: The identical trees were confirmed on recorded merges. The time after the fix is not measured yet. (H-040, multi-runner setup; rules: KI-36)

<a id="h-041"></a>
### A corrected sentence costs 45 minutes

- What happened: Any kind of change took 44.9 and 51.1 minutes from trigger to end, a corrected sentence included.
- Why: Nothing selected the jobs by changed files.
- What fixed it: Let a first job choose the long parts. It lists the folders that a part does not read, and any other change runs the part.
- How sure: The old time is measured, two runs. The time after the fix is not measured yet. (H-041, multi-runner setup; rules: KI-37)

<a id="h-045"></a>
### Checkout takes minutes in every job

- What happened: Checkout took 23 to 119 s in each job of a normal run, and up to 762 s in a slow run.
- Why: Every job loaded the full history.
- What fixed it: Load the history only in the job that reads it.
- How sure: The checkout times are measured. The gain from the fix is not recorded. (H-045, multi-runner setup; rules: KI-33)

<a id="h-049"></a>
### Holding short jobs back so that long ones start first

- What happened: Short jobs were to wait so that the long jobs get a runner first.
- Why: GitHub has no order of its own, only needs.
- What fixed it: Dropped: 3 to 4 minutes better for API changes, 1 to 2 worse for web changes and 2 to 3 worse for documents.
- How sure: Simulated from recorded job times, not run. H-093 has a measured full run. (H-049, multi-runner setup; rules: KI-72)

<a id="h-053"></a>
### More runners do not make the run faster

- What happened: A run with 6 runners took 53.5 minutes from trigger to end, against 44.9 and 51.1 with 4.
- Why: All six worked at the same time only late in the run, and the last job to end was one that had waited.
- What fixed it: Check that all runners really work before you count on them.
- How sure: Measured, one run on a slightly different version of the pipeline. No rule about the number of runners follows from it. (H-053, multi-runner setup; rules: KI-42)

<a id="h-055"></a>
### A pipeline with more jobs is not faster

- What happened: A pipeline rebuilt with more jobs took 49.9 minutes in its first run, against 44.9 and 51.1 before. It used more runner-minutes: 250 against 159.2 and 176.7.
- Why: Checkouts, package installs and artifact transfers took 74 of 250 runner-minutes, against 21 of 216 in a run of the old pipeline. Whether the network was slower at that hour or more jobs downloaded at once was not separated; certain is only that download time swings a lot (longest checkout 76 s in one run, 593 s in another).
- What fixed it: Put the git history and the packages into the runner image, see H-092.
- How sure: Measured, one run each. (H-055, multi-runner setup; rules: KI-44)

<a id="h-068"></a>
### Shopify: from 45 to 18 minutes

- What happened: A pipeline with more than 170,000 tests took 45 minutes at the 95th percentile.
- Why: Starting containers was slow because of the disk, and preparation took about two thirds of the time.
- What fixed it: Find the cause first, skip steps whose inputs did not change, and choose tests more precisely. The time fell to 18 minutes at the 95th percentile.
- How sure: Documented by the linked article. It calls switching off tests that hung a last resort. (H-068, public report; <https://shopify.engineering/faster-shopify-ci>)

<a id="h-071"></a>
### Docker: files belong in the Linux file system

- What happened: Containers read files from the Windows file system slowly.
- What fixed it: Keep the source in the Linux file system.
- How sure: Documented by the linked page, without numbers. H-002 has a measurement. (H-071, public report; rules: KI-30; <https://docs.docker.com/desktop/features/wsl/best-practices/>)

<a id="h-072"></a>
### A change of web, API and database in about 7 minutes

- What happened: A pull request with web, API and a database migration needs every job. Before the rebuild (H-018) such a run took 36 min 18 s of work.
- Why: The gaps between jobs were short because another run kept the runner busy, which fits the cause in H-021.
- What fixed it: In the rebuilt pipeline the jobs added up to 5 min 45 s, and trigger to end took 6 min 53 s.
- How sure: Measured, one run. (H-072, one-runner setup; rules: KI-43)

<a id="h-078"></a>
### More test parts change nothing when all runners are busy

- What happened: With 4 runners a division into more parts gave 44.8 and 49.5 minutes, against 43.9 and 48.4 for the old one.
- Why: All runners were busy anyway.
- What fixed it: Count the runners that really work before you add parts.
- How sure: Simulated from recorded job times, not run. (H-078, multi-runner setup; rules: KI-38)

<a id="h-079"></a>
### A shared build costs more time than it saves

- What happened: All browser jobs waited for one shared build and then needed 60 to 94 s each to load it.
- Why: Loading took longer than building, which takes about half a minute.
- What fixed it: Let each job build for itself, and share a build only when loading it is faster. Building again in each job took 3.8 minutes in total, and moving the build output between jobs took 8.8.
- How sure: Measured, one run each. (H-079, multi-runner setup; rules: KI-40)

<a id="h-082"></a>
### One job is faster than several on a single runner

- What happened: On one runner a full run with several jobs took 8 min 57 s from trigger to end, with 6 min 9 s of work.
- Why: The runner stood idle between dependent jobs (H-021).
- What fixed it: Put plan, scans, build and tests into one job as steps, with tasks side by side and a last step that compares every result with the plan. The run then took 4 min 27 s from trigger to end.
- How sure: Measured, one run each. The build cache was warm in the faster run, so no fixed factor follows from it. (H-082, one-runner setup; rules: KI-43)

<a id="h-083"></a>
### A push after a merge in 45 seconds

- What happened: A push after a merge took 2 min 47 s although its tree had already passed (H-020).
- Why: No passed commit was on record, so the secret scan read the whole history.
- What fixed it: With a passed commit on record, only the new commits are scanned for secrets and everything else is skipped with a reason. The push then took 45 s from trigger to end.
- How sure: Measured, one run each. (H-083, one-runner setup; rules: KI-36, KI-43)

<a id="h-087"></a>
### The one-job form stays under 5 minutes

- What happened: A full run in one job was measured again after the fixes of H-084, H-085 and H-086. It took 4 min 52 s from trigger to end, against 4 min 27 s before (H-082).
- How sure: Measured, one run each, with a warm build cache. (H-087, one-runner setup; rules: KI-43)

<a id="h-089"></a>
### A job that only reads results loads the whole repository

- What happened: The checkout of a summary job took 74 s.
- Why: The step had been copied from the other jobs.
- What fixed it: Use no checkout in a job that only reads results, or fetch only the one file it needs.
- How sure: Measured, one run. (H-089, multi-runner setup; rules: KI-45)

<a id="h-093"></a>
### Starting the longest jobs first

- What happened: Long test jobs waited in the queue behind short ones. A simulation gave 32.5 minutes for the longest jobs first, instead of a median of 37.8.
- Why: GitHub has no job priority, and it does not hand out waiting jobs in the order of the queue.
- What fixed it: Let the short jobs wait for a quick job, so that the long ones are queued first. Three runs then took 34.3, 36.0 and 34.6 minutes from the start of the first job to the end of the last test job, against 39.5 before, with 175, 167 and 168 runner-minutes against 174. In each of them one or two long jobs still waited 12 to 23 minutes.
- How sure: Measured, three runs after the change and one before. The first of the three was red because of one wrong test, whose job ran to its end; the others were green. (H-093, multi-runner setup; rules: KI-72)

<a id="h-094"></a>
### A waiting script would never have ended

- What happened: A script that waited for the jobs of a run could not read their state. It would have waited without end and missed a failed job as well.
- Why: It used grep -P. In the background the locale was different, so grep only printed an error.
- What fixed it: Read the state as JSON with jq, stop on an answer that cannot be read, and try the script on a finished red run and on a running one.
- How sure: Seen once. (H-094, multi-runner setup; rules: KI-46)

<a id="h-097"></a>
### Two test groups in one job bring no gain

- What happened: Two test groups of a job ran side by side instead of one after the other. Locally that had taken 8.6 instead of 12.6 minutes. On the runners the whole run took 36.5 minutes before and after.
- Why: Both groups share the processors and the database service of the job. The larger one needed 42% longer beside the other, the smaller one 43%.
- What fixed it: Measure first whether one group leaves enough processors and database unused.
- How sure: Measured, one run each. The machine had more other work in the second run, so a small gain may be hidden. (H-097, multi-runner setup; rules: KI-47)

<a id="h-103"></a>
### Five green branches, one red join

- What happened: Five branches were green alone. The branch that joined them had eight starts of the pipeline. Three of them were caused by faults that a check of the joined tree would have found, the others by pushing more work.
- Why: The faults existed only in the joined tree. Tests over all pages, all languages and all lists found them.
- What fixed it: Join locally before the first push. Run the one-line checks of the workflow file there, which take under a minute, and then the tests over everything. The next release did that in about 12 minutes, found two faults and was green at the first start.
- How sure: Counted in the list of runs, one release each. The second release was smaller, so this is no clean comparison. (H-103, multi-runner setup; rules: KI-75)

<a id="h-104"></a>
### A failed test is known before its job ends

- What happened: A failed browser test was reported only when its job had ended.
- Why: The results are uploaded at the end of the job.
- What fixed it: On self-hosted runners a small loop looks every 30 seconds for error reports in the running containers. It named failed tests while the jobs still had 10 minutes or more to go. It must ignore older results and jobs whose tests are expected to fail.
- How sure: Seen in a real pipeline. (H-104, multi-runner setup)

## Runners and caches

<a id="h-005"></a>
### Package install is slow because the cache is uploaded

- What happened: Install took 5 to 8 minutes, and the time went into saving the package store to the hosted cache.
- Why: A self-hosted runner uploaded a store that was already on its own disk.
- What fixed it: Keep the store on the disk of the runner and use no remote cache. Install then took 6 s.
- How sure: Measured, one run. (H-005, one-runner setup; rules: KI-31)

<a id="h-006"></a>
### Dependencies are gone after each checkout

- What happened: On a self-hosted runner each job installed its dependencies from nothing.
- Why: The checkout action with clean: true deletes untracked files, the dependency folder included.
- What fixed it: Set clean: false and add a clean step that keeps only what is safe. Dependencies and the build cache then survive between jobs.
- How sure: Seen in a real pipeline, not measured. (H-006, one-runner setup; rules: KI-32)

<a id="h-021"></a>
### A single runner stands idle between dependent jobs

- What happened: The only runner had no work for about a minute between two jobs, with nothing else in the queue.
- Why: A job that became ready only because the previous one ended (a needs edge) was accepted after 66 s, both times. A job that was already queued was accepted after 1 s.
- What fixed it: With one runner, put the work into one job with steps, and let a last step compare every result with the plan (H-082). With several runners, separate jobs may still win.
- How sure: Observed twice for each kind, and a later run had no such wait (H-083). A search found no public report of the same behaviour. (H-021, one-runner setup; rules: KI-43)

<a id="h-028"></a>
### A job without a time limit blocks the only runner

- What happened: One job held the only runner for a day, and nothing else could run.
- Why: timeout-minutes was missing. The default is 360 minutes for a job, and a self-hosted runner can wait longer.
- What fixed it: Give every job a time limit.
- How sure: Seen in a real pipeline, not measured. (H-028, one-runner setup; rules: KI-50)

<a id="h-029"></a>
### A nightly run started by hand cancels the main branch run

- What happened: The run of the main branch was cancelled when somebody started the nightly run by hand.
- Why: Both were in the same concurrency group.
- What fixed it: Give scheduled and manual runs groups of their own.
- How sure: Seen in a real pipeline, not measured. (H-029, one-runner setup; rules: KI-51)

<a id="h-030"></a>
### A third run evicts the second

- What happened: The second run ended as cancelled without a fault of its own.
- Why: A shared database name was protected with a concurrency group, and GitHub keeps one pending run for each group by default.
- What fixed it: Give each run its own container project, database and port, so that no lock is needed.
- How sure: Seen in a real pipeline, not measured. (H-030, one-runner setup; rules: KI-52)

<a id="h-031"></a>
### Every bash step fails on a Windows runner

- What happened: All bash steps failed after the runner had been started from a logon task.
- Why: The WSL launcher came before Git Bash on PATH.
- What fixed it: Put Git Bash first on PATH.
- How sure: Seen in a real pipeline, not measured. (H-031, one-runner setup; rules: KI-54)

<a id="h-032"></a>
### A verbose secret scan crashes the runner

- What happened: The runner crashed during a secret scan with the verbose flag.
- Why: The output covered the whole history.
- What fixed it: Leave the verbose flag out and write a redacted report to a file.
- How sure: Seen in a real pipeline, not measured. (H-032, one-runner setup; rules: KI-55)

<a id="h-033"></a>
### A fast checkout script deletes uncommitted edits

- What happened: A checkout script made for CI was run by hand in a working copy, and uncommitted edits were lost.
- Why: The script switches to the fetched commit by force.
- What fixed it: Let the script refuse to run outside CI and on a tree with changes.
- How sure: Seen in a real pipeline, not measured. (H-033, one-runner setup; rules: KI-58)

<a id="h-046"></a>
### Two runs at once push a job over its time limit

- What happened: A browser job was stopped at its limit of 20 minutes.
- Why: Two runs shared one computer.
- What fixed it: Let a new push cancel the older run of the same pull request.
- How sure: Seen in a real pipeline, not measured. (H-046, multi-runner setup; rules: KI-53)

<a id="h-057"></a>
### A container survives the end of its client

- What happened: A container still ran after its docker run client had been killed.
- Why: Ending the client does not end the container.
- What fixed it: Give containers names and remove them with docker rm -f in a step with if: always().
- How sure: Reproduced on a local Windows machine. Not tested with a cancelled job on GitHub or on Linux. (H-057, tests of this repository; rules: KI-56)

<a id="h-065"></a>
### PyTorch: a fork could run code on self-hosted runners

- What happened: Researchers showed that they could reach secrets of the project, and reported it responsibly.
- Why: Pull requests of earlier contributors ran without approval on runners that keep their state.
- What fixed it: Use GitHub's runners for pull requests from forks, and require approval for all outside contributors. GitHub's own guide says that self-hosted runners should almost never be used for public repositories.
- How sure: Documented by the linked reports. (H-065, public report; rules: KI-60; <https://johnstawinski.com/2024/01/11/playing-with-fire-how-we-executed-a-critical-supply-chain-attack-on-pytorch/>; <https://docs.github.com/en/actions/reference/security/secure-use>)

<a id="h-074"></a>
### A failed teardown leaves a container behind

- What happened: A container stayed after the job, and nobody saw that the teardown had failed.
- Why: The teardown ended with || true, which hides every error.
- What fixed it: Let a failed teardown make the job red. Before the next run, remove what an earlier run left, but only when the API says that this run is over and the workspace is the same.
- How sure: Seen in a real pipeline, not measured. (H-074, one-runner setup; rules: KI-57)

<a id="h-075"></a>
### A local environment file replaces the credentials of the job

- What happened: An environment file from development was able to reach the checkout of a job.
- Why: The database scripts load such a file with priority.
- What fixed it: Let the job refuse to start when the file is present, and create throwaway credentials for each run.
- How sure: Seen in a real pipeline, not measured. (H-075, one-runner setup; rules: KI-63)

<a id="h-076"></a>
### A kept workspace has stale files or a leftover lock

- What happened: A workspace that survives between jobs can hold old files or a leftover index.lock, or it can lack the commit.
- What fixed it: Check each case in the fast checkout, and fall back to the checkout action. The fast checkout saves about 20 s for each job.
- How sure: Seen in a real pipeline. The saving is a rough value. (H-076, one-runner setup; rules: KI-59)

<a id="h-090"></a>
### Every job loads the history and the packages again

- What happened: Checkouts and package installs took 65 of 250 runner-minutes in one run (H-055).
- What fixed it: Put the history and the packages into the runner image. A full run with this image has been measured, see H-092.
- How sure: Tried in a container without network: checkout 0.4 s, packages 9 s. (H-090, multi-runner setup; rules: KI-44)

<a id="h-092"></a>
### Git history and packages in the runner image

- What happened: Each job spends time on checkout and package install, and that time swings a lot between runs (H-055).
- What fixed it: With the git history and the packages in the runner image, both take a stable few seconds. The same pipeline went from 48.0 to 39.5 minutes (trigger to last test job) and from 250 to 174 runner-minutes. The old pipeline, before plan and test parts, had taken 52.6 minutes and 216 runner-minutes.
- How sure: Measured, one run each. The two earlier runs were red. Test parts were divided better at the same time, so the gain is not from the image alone. (H-092, multi-runner setup; rules: KI-44)

<a id="h-099"></a>
### A runner needs a minute between two jobs

- What happened: Runners that take one job each and then start fresh needed 68 seconds from the end of a job until they were ready again. For a run of 21 jobs that is about 24 runner-minutes, beside 170 minutes of work.
- Why: About 60 of the 68 seconds were the container runtime waiting before the restart, 3 were the connection to GitHub. Why the runtime waits that long is not proven.
- What fixed it: Measure the time between two jobs before tuning tests. Put tiny jobs together, or let the container take the next job after a full clean-up. The clean-up cut the time to 8 to 14 seconds, but the whole run did not get visibly faster.
- How sure: Measured, median of 158 restarts, between 66 and 78 seconds, and one run with the clean-up. That run had more tests and the machine had other heavy work, so the effect on the whole run cannot be separated. The 24 minutes are calculated. (H-099, multi-runner setup; rules: KI-48)

<a id="h-102"></a>
### A time limit too close to the normal duration

- What happened: Three browser test jobs normally took 13 to 19 minutes and had a limit of 20. On a busy machine one was stopped at 20.4 minutes, although every test so far had passed.
- Why: The limit left no room for load.
- What fixed it: The limit is now 30 minutes. A good start is 1.5 times the slowest recent duration, checked again when the suite grows.
- How sure: Seen in a real pipeline, one run. The factor of 1.5 is a suggestion, not a measurement. (H-102, multi-runner setup; rules: KI-53)

<a id="h-113"></a>
### Commands that fail in Git Bash on Windows

- What happened: In Git Bash, git show origin/<branch>:<path> stopped with an unknown revision, and a script that filtered JSON with jq did not run.
- Why: MSYS path conversion rewrote the argument to origin\<branch>;<path>; it does that for a path that starts with a dot, such as .github/. jq was not installed.
- What fixed it: MSYS_NO_PATHCONV=1 for that command, or PowerShell or Node. Filter JSON with gh --jq.
- How sure: Seen in one setup; the path conversion was reproduced with Git for Windows on 28 December 2026. (H-113, multi-runner setup; rules: KI-80, KI-46)

<a id="h-115"></a>
### Logs of two runs in one folder

- What happened: tasks.mjs left a log folder in the temporary folder after every run. After two days of work there were about 1,300, and one of them held the logs of two different runs.
- Why: The folder was made before the first task and never removed. Its name was the process id, which the system uses again.
- What fixed it: Each run gets a folder with a new name, made with the first log. It is removed when every task has passed, and stays after a failure. --logs keeps it always.
- How sure: Counted on one machine. A test covers a passed, a refused and two failed runs. (H-115, tests of this repository)

<a id="h-117"></a>
### The tests had passed, the upload hung for 71 minutes

- What happened: A test job passed all its tests in 18 minutes. The upload of its results then hung for 71 minutes, until the job limit of 90 minutes stopped it.
- Why: The file had been sent. The action was waiting for the service to close the artifact, and its first of five attempts ended with a request timeout. Why the service did not answer is not known.
- What fixed it: Running only the failed job again was enough. The templates now limit the upload step to 3 minutes, and a failed upload of the passed-tree record no longer makes the run red.
- How sure: Seen once in a real pipeline. Public reports show the same message. The time limit has not yet been seen to end such a hang. (H-117, multi-runner setup; rules: KI-84; <https://github.com/actions/upload-artifact/issues/531>; <https://github.com/actions/upload-artifact/issues/839>)

## Tests

<a id="h-027"></a>
### A data isolation suite must fail when the protection is off

- What happened: A suite that tests data isolation has to fail when the protection it tests is off. Otherwise its green result says nothing.
- What fixed it: Let the job switch the protection off and expect a failure. Then restore the protection and run the suite again.
- How sure: Tried on a runner, two runs: the step worked as expected. (H-027, one-runner setup; rules: KI-20)

<a id="h-043"></a>
### Tests that are known to fail slow down every pull request

- What happened: Four jobs of 7 to 11 minutes each ran tests with accepted failures.
- Why: Each accepted failure waited for its time limit: 315 to 519 s, while the tests that must pass needed 5 to 20 s.
- What fixed it: Run the required tests in every pull request in one job. Run the known failures at night and whenever a change touches them.
- How sure: The old times are measured. The saving of 35 to 60 runner-minutes for each pull request is calculated from them, not run. (H-043, multi-runner setup; rules: KI-34)

<a id="h-044"></a>
### A small change runs an hour of unrelated tests

- What happened: A change of the web application ran about an hour of API tests.
- What fixed it: Run only the API tests that open web files, 3.5 minutes in total. Generate the list from the sources and keep it true with a test.
- How sure: Calculated from recorded test times, not run. Tests that depend on others running before them can show up here first. (H-044, multi-runner setup; rules: KI-22)

<a id="h-047"></a>
### Test parts of very different length

- What happened: Slow tests were divided into three parts, and the longest had 20.2 minutes of tests.
- What fixed it: Divide whole files by recorded time, longest first, always into the emptiest part; five parts give 12.9 minutes. Let a last job prove that every test ran in exactly one part.
- How sure: Both times are calculated from recorded test times. In one real run the five parts took 22 to 27 minutes. (H-047, multi-runner setup; rules: KI-17, KI-39)

<a id="h-048"></a>
### One more test part brings almost nothing

- What happened: A sixth part for the API tests was considered.
- Why: The longest test file takes 9.2 minutes and sets the limit.
- What fixed it: Dropped: 12.3 minutes instead of 12.9.
- How sure: Calculated from recorded test times, not run. (H-048, multi-runner setup; rules: KI-39)

<a id="h-050"></a>
### Another browser engine for page tests

- What happened: Another browser engine was considered for page tests.
- Why: Starting the browser is a small part of the time, and the tests check what people see in Chrome.
- What fixed it: Dropped for these reasons.
- How sure: Read about, not tried. (H-050, multi-runner setup)

<a id="h-069"></a>
### Meta: a model chooses the tests

- What happened: Every test that depended on a change ran.
- What fixed it: A trained model predicts which tests can find a fault. It runs a third of the dependent tests and catches more than 99.9% of the regressions before other engineers see them.
- How sure: Documented by the linked article. A small part is missed, so a full run is still needed. (H-069, public report; <https://engineering.fb.com/2018/11/21/developer-tools/predictive-test-selection/>)

<a id="h-070"></a>
### CircleCI: a division by time can still be uneven

- What happened: One test part takes much longer than the others, although the tests were divided by recorded time.
- Why: New files have no recorded time, times change between runs, and one long file cannot be divided.
- What fixed it: Refresh the times, and split the longest file.
- How sure: Documented by the linked article. In its example a file of 5 minutes sets the limit for two parts and for three. (H-070, public report; rules: KI-39; <https://support.circleci.com/en/articles/15090953-i-have-split-my-tests-by-timing-but-why-is-the-split-not-even>)

<a id="h-095"></a>
### Ctrl+C does nothing in a background test

- What happened: Two test groups ran side by side in one job, one of them started with &. A test that sends SIGINT to a program and expects it to stop always failed there and passed in the foreground.
- Why: A shell without job control ignores SIGINT for background commands, and every program below inherits that.
- What fixed it: Restore the signal where the test starts the program, or keep that group in the foreground. Tasks started by tasks.mjs get the usual signals.
- How sure: Seen in a real pipeline and reproduced in a Linux container, with and without tasks.mjs. (H-095, multi-runner setup; rules: KI-68)

<a id="h-096"></a>
### A test needs what another group left in the database

- What happened: A test counted the entries of a shared list. When two groups started together, the list was shorter and the test failed.
- Why: It had passed only because the other group always ran before it in the same database service.
- What fixed it: Let the test set up what it counts. Run the second group alone against an empty database before you run both side by side.
- How sure: Seen in a real pipeline. (H-096, multi-runner setup; rules: KI-22)

<a id="h-100"></a>
### A new test file breaks tests in another file

- What happened: A new test file made all access tokens in the shared test database look older. It passed alone. After it had moved the parts, 13 tests of another file in the same part failed.
- Why: The parts are divided by duration, so a new file can give other files new neighbours. The new test changed rows that it had not made.
- What fixed it: Let a test change only its own rows and clean up after itself. Running just the two files in the order of the red part on a fresh database showed the cause in one minute.
- How sure: Seen in a real pipeline and reproduced. (H-100, multi-runner setup; rules: KI-22)

<a id="h-105"></a>
### Real failures taken for a broken environment

- What happened: A local test run ended with 20 failures and errors. All of them were put down to the environment. Three were real, and CI found them 25 minutes later.
- Why: Most of them were false: two test processes shared one database. A local database that is never reset gives false failures as well.
- What fixed it: List the names of all failed tests and run them alone on a fresh database. Only what passes there may be called a fault of the environment.
- How sure: Seen in a real pipeline. (H-105, multi-runner setup; rules: KI-69)

<a id="h-112"></a>
### Test parts drift apart after weeks

- What happened: The slowest test part was 10 to 27% above the average part.
- Why: The table of times was about six weeks old and lacked nearly a third of the test files, which all got the median. Refreshed from the median of 4 full runs, the values were about 1.6 times the old ones, so the target per part that decided the number of parts had to go from 200 to 340.
- What fixed it: Refresh the whole table from several full runs, count the files without a time, and set the target per part again when the scale changes. The slowest part was then 13% above the average.
- How sure: Measured, one run after the refresh. The number of runs behind the range before was not recorded. (H-112, multi-runner setup; rules: KI-82)

<a id="h-116"></a>
### One red test on macOS that no change explained

- What happened: A test of the gate failed once on a hosted macOS runner with write EPIPE. The change had not touched the gate.
- Why: The test helper wrote to the input of the script and did not handle the error that follows when the script has already closed it.
- What fixed it: The job was not simply repeated. The error was reproduced with a script that ends without reading its input, and the helper now handles it. Exit code and output decide the test as before.
- How sure: Reproduced on Windows. Why the input was closed so early in that run is not known. (H-116, tests of this repository; rules: KI-69)

## Deploy and release

<a id="h-035"></a>
### A release script does not fail closed

- What happened: A draft of a release script asked for no approval and for no green gate of the commit.
- Why: It also did not check for the tip of the main branch, for a named environment, or for a service that depends on a migration that was not selected.
- What fixed it: Make all five a condition, and let the script refuse when one is missing.
- How sure: Found in review, before a release. (H-035, one-runner setup; rules: KI-64)

<a id="h-038"></a>
### A merge queue has a price

- What happened: A merge queue was considered for the main branch.
- Why: It needs required checks and, for a private repository, an enterprise plan. It also adds a run before each merge.
- What fixed it: Dropped for these reasons.
- How sure: Documented by the linked page, not tried. (H-038, one-runner setup; <https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue>)

<a id="h-061"></a>
### tj-actions/changed-files: version tags pointed to malicious code

- What happened: CI secrets could be printed into the logs of workflows that used the action.
- Why: Existing version tags were moved to a malicious commit.
- What fixed it: Pin actions to a full commit hash, and replace secrets that may have been exposed.
- How sure: Documented by the linked reports (CVE-2025-30066). (H-061, public report; rules: KI-65; <https://github.com/advisories/GHSA-mrrh-fwg8-r2c3>; <https://docs.github.com/en/actions/reference/security/secure-use>)

<a id="h-062"></a>
### Ultralytics: a poisoned build cache reached a release

- What happened: Malicious versions of a Python package were published through the project's own workflow.
- Why: The attack used the GitHub Actions cache of the build. A second wave used an API token that had not been revoked.
- What fixed it: Use no shared cache and no pull_request_target in build and release workflows. Use trusted publishing in place of stored tokens.
- How sure: Documented by the linked report. (H-062, public report; rules: KI-61; <https://blog.pypi.org/posts/2024-12-11-ultralytics-attack-analysis/>)

<a id="h-063"></a>
### TanStack: a fork wrote into the cache that the release read

- What happened: 84 malicious versions of 42 npm packages were published within about six minutes.
- Why: A pull_request_target workflow ran code from a fork, a cache was shared across that border, and a token was read from the runner's memory. The setting permissions: contents: read does not stop a cache write.
- What fixed it: Run no code from forks in trusted workflows, pin actions by commit, and purge the caches.
- How sure: Documented by the linked report. No npm token was stolen, and the release workflow itself had not been changed. (H-063, public report; rules: KI-61; <https://tanstack.com/blog/npm-supply-chain-compromise-postmortem>)

<a id="h-064"></a>
### Nx: a pull request title was run as code

- What happened: Malicious versions of the packages were on npm for about four hours.
- Why: A pull_request_target workflow printed the title without protection, and the token could write.
- What fixed it: Use a read-only token, trusted publishing, and approval by a person for each release.
- How sure: Documented by the linked report. (H-064, public report; rules: KI-66; <https://nx.dev/blog/s1ngularity-postmortem>)

<a id="h-066"></a>
### Codecov: a script that CI downloaded had been changed

- What happened: A line added to the uploader script sent the environment variables of CI jobs to another server.
- Why: A fault in the creation of a Docker image exposed the credential that was needed to change the script.
- What fixed it: Compare downloads with a published checksum before running them.
- How sure: Documented by the linked report. (H-066, public report; rules: KI-67; <https://about.codecov.io/security-update/>)

<a id="h-080"></a>
### A merge is reported before it has happened

- What happened: A merge was reported as done, and the merge command had failed.
- Why: The report went out in the same step as the command. The message file came from a shell process substitution, a path that the GitHub CLI on Windows cannot open.
- What fixed it: Count a merge only after the state of the pull request has been read and the commit is on the main branch. Report after that check, and hand the message over as a real file.
- How sure: Seen once. The merge worked with a real file. (H-080, one-runner setup; rules: KI-26)

<a id="h-101"></a>
### A source upload fails on a bad route

- What happened: A release that uploads the source archive failed every time with 38.1 MB, also with a limit of 15 minutes. With 4.8 MB it failed once more on the same route. Over another route the 4.8 MB took 4 s.
- Why: The route to the platform lost 13% of the packets, and a large archive made it worse. The archive held 36 MB of font files that a package could supply.
- What fixed it: Take the binaries from packages pinned by the lock file, and check packet loss before raising a limit. After an error ask the platform for its deployments: most failed uploads had created one, all marked as failed while the old version stayed live.
- How sure: Measured on one machine on one day. The large archive was not tried over the other route. (H-101, one-runner setup; rules: KI-49)

<a id="h-106"></a>
### A deploy builds again what the pull request built

- What happened: A promotion pull request from an integration branch into the release branch was merged with a merge commit. Its tree was the tree the pull-request run had tested, and the deploy after the merge built and tested it again: 9.8 and 8.1 min, 19.7 and 14.9 runner-minutes.
- Why: Nothing carried the result and the bundle of the pull-request run to the deploy.
- What fixed it: The pull-request run packs and uploads the bundle under a name made from the tree and the version, which costs about 19 s. The deploy looks it up, checks it and ships it: 6.3 min and 3.9 runner-minutes. Without the wait for a runner it would have been 3.6 min (simulated).
- How sure: Measured, two runs before and one after. The value without the runner wait is simulated. (H-106, multi-runner setup; rules: KI-76, KI-77, KI-78, KI-79)

<a id="h-109"></a>
### A failed lookup blocked the deploy

- What happened: The job that looks for an earlier result failed. The CI job was skipped, and the deploy that needed it was blocked.
- Why: A job if: without a status function implies success(), so a job that needs a failed job is skipped. Jobs inside a called workflow were skipped as well, and a later job for release notes was skipped when CI was skipped after a hit.
- What fixed it: The CI job runs on !cancelled() and no hit, so a failed lookup means a full build. The deploy judges the results of CI, of every check and the hit explicitly. Every job of the called workflow and every later job states !cancelled() and judges results itself.
- How sure: Seen in a real pipeline. (H-109, multi-runner setup; rules: KI-78)

<a id="h-110"></a>
### A found artifact can be gone at the download

- What happened: An artifact that the lookup found could expire before the deploy downloaded it.
- Why: Its retention is short, and the deploy can wait for a runner in between.
- What fixed it: Require that it expires at least 3 h after the lookup, and treat a missing or unreadable expiry as a miss. Once CI was skipped for the hit, a failed download fails the deploy; a re-run looks again.
- How sure: Found in review. The margin is a choice, not measured. (H-110, multi-runner setup; rules: KI-79)

## Measuring

<a id="h-039"></a>
### Small changes and red cases of the one-job form

- What happened: For the form with a single job two things had no measurement at first: changes to documents or web only, and the cases that must end red.
- What fixed it: Run them on the runner and plant each fault on purpose. Documents only took 37 s, a small web change 3 min 12 s, and every planted fault ended red without a record.
- How sure: Measured, one run each. The list is in benchmarks.md. (H-039, one-runner setup)

<a id="h-051"></a>
### A simulation from recorded job times can match

- What happened: A script put recorded job times into another schedule. It gave 43.9 and 48.4 minutes, and the real runs took 44.9 and 50.3 from the first job to the last.
- What fixed it: Check a simulation against runs that you have measured before you use it. H-052 shows a case where it was wrong.
- How sure: Measured, two runs. (H-051, multi-runner setup)

<a id="h-052"></a>
### A simulation can be wrong by 13 minutes

- What happened: The simulation gave 40.6 minutes, and the real run took 53.4 from the first job to the last.
- Why: Runners took jobs late or were not all available at the start; the reason was not recorded. Slow jobs are ruled out, because the simulation used the job times of the same run.
- What fixed it: Never show a simulated value as a result. Read the average number of jobs at once beside the peak.
- How sure: Measured, one run. The run was red, with one job stopped at its time limit. (H-052, multi-runner setup; rules: KI-70)

<a id="h-054"></a>
### The same pipeline takes 45 minutes or 120

- What happened: Four runs of one pipeline took 44.9, 51.1, 81.9 and 120.1 minutes.
- Why: In one slow run the time went into checkouts of up to 762 s and artifact downloads of up to 254 s. In the other no job ran at all for a long time, and the reason is not established.
- What fixed it: Write the date, the number of runs and the conditions beside each number.
- How sure: Measured, one run for each number. (H-054, multi-runner setup; rules: KI-71)

<a id="h-060"></a>
### A cause is written down that the data rule out

- What happened: A slow run was explained by jobs that slow each other down. The recorded data ruled that out (H-052).
- Why: The explanation sounded right, and nobody checked it against the way the simulation works.
- What fixed it: State a cause only when the data support it. Otherwise write that the reason was not recorded.
- How sure: Found in review of a draft. (H-060, tests of this repository; rules: KI-74)

<a id="h-081"></a>
### Job times added by hand are wrong

- What happened: A sum of 6 min 25 s was reported, and the listed jobs add up to 5 min 45 s.
- Why: Start and end times had been added by hand.
- What fixed it: Let a script compute durations from the timestamps of the API. Take the time of the jobs and the time from trigger to end from the same query.
- How sure: Found by adding the parts before the number was published. (H-081, one-runner setup; rules: KI-73)

<a id="h-111"></a>
### A faster checkout that the change did not cause

- What happened: A sparse checkout dropped a third of the compressed tree, and checkout went from 27 to 56 s down to 11 s.
- Why: An unchanged job in the same run also took 11 s, and a control run of the same day without the change took 12 and 28 s. The saving could not be credited to the change.
- What fixed it: Compare a step saving with an unchanged job of the same run, or with a control run of the same day, before crediting it.
- How sure: Measured, one run with the change and one control run. (H-111, multi-runner setup; rules: KI-81)

<a id="h-114"></a>
### Slower after a change, with fewer runners

- What happened: A promotion run after a change took 16.1 min against 11.2 and 12.2 before, although every job got shorter: runner-minutes 43.2 against 58.8 and 62.3, slowest test part 413 s against 626 and 597.
- Why: 6 runners took the jobs, with at most 4 at once, against 9 with at most 7 before. Test parts waited 86 to 559 s for a runner.
- What fixed it: Report the number of runners and the waited time beside every before and after. ci_times.py measure now prints both from a file of the REST API, and says unknown when a job lacks the value.
- How sure: Measured, two runs before and one after. Why fewer runners were free was not recorded. (H-114, multi-runner setup; rules: KI-83)
