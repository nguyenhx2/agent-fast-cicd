# Deploys

The same rules as for CI: nothing runs twice, nothing unneeded runs, and no speed-up removes a
safeguard. `templates/deploy.yml` is the starting point.

## What a deploy must have

1. Approval by a person. A manual trigger, or an environment with required reviewers. Never an
   automatic deploy because CI was green.
2. A commit that passed. The deploy refuses a commit whose CI gate did not pass:
   `node ci/plan.mjs last-passed --exact` succeeds only when the checked-out commit is the head of
   a successful push run of the CI workflow.
3. The tested artifact. Build the image once, push it with a tag that is never overwritten (the
   commit id), record its digest, and deploy that digest to every environment. Do not rebuild for
   production. Values that the build freezes into the image (public settings of a front end, for
   example) make it specific to one environment: promote an image only between environments where
   those values are the same, and say so where they differ.
4. An order that stops. Backup, then migration if it changed, then the services, each waiting
   for the one before to succeed.
5. A health check against the deployed version after each service, with a time limit. Check
   that the running version is the new one.
6. A way back. The previous digest is recorded before the deploy, and one command or one manual
   run puts it back. A migration that cannot be undone is said so before approval.

## A release or deploy script fails closed

A script that releases must refuse unless every one of these holds (KI-64).

- A person approved this run.
- The CI gate is green for exactly this commit.
- The commit is the tip of the main branch.
- The environment is named in every call. No default environment, no "current" context.
- No selected service depends on a migration that is not selected.

Anything unknown counts as a refusal: an API that does not answer, a missing value, an environment
the script does not know.

## Done means read back

A merge, a release or a deploy counts only after its state has been read back: the pull request is
merged, the commit is on the main branch, the service reports the new version as healthy. Write the
report after that check, never in the same step as the command (KI-26). On Windows give the GitHub
CLI a real file for `--body-file`; it cannot open a shell process substitution.

## Deploy only what changed

Use the plan with a second configuration whose "jobs" are the services:

```text
node ci/plan.mjs diff --base <commit of the last successful release> --config .github/deploy-lanes.json
```

- The base is the last successful release of each service, never the previous commit. Without a
  usable base everything is deployed.
- A service's lane lists every input of its image: its Dockerfile, the files the Dockerfile
  copies, the lock file and workspace manifests, shared packages, and the ignore file of the build
  context. Open the Dockerfile and list them (the same rule as KI-12).
- A path no lane knows deploys everything.
- Where the last release is recorded is yours to choose: the deploy platform, a git tag per
  service that the deploy moves, or the last successful run of the deploy workflow
  (`plan.mjs last-passed --workflow deploy.yml --event workflow_dispatch`; the API call was tested
  for `event=push` only).

## Speed

- Skipping unchanged services is the largest gain: one upload and build in place of all of them.
- Prepare while CI runs. Check the migration, and write down the expected commit and the expected
  list of migrations. A person approves exactly these. The release script waits for the green gate,
  then starts, and refuses if the commit or the list differs. The backup stays in the release itself,
  or data written in between is missing from it.
- Promoting an image removes the source upload and the second build.
- A registry cache for the image build (`--cache-from`, `--cache-to`) on a builder that survives.
- Large tracked assets make every source upload slow; an image that already holds them does not
  upload them again. Print the size of the archive in the release plan, and take fonts, models and
  other binaries from packages that the lock file pins. In one case that cut it from 38.1 to 4.8 MB.
- An upload that times out: check packet loss to the platform first. A longer limit does not repair a
  bad route. Ask the platform for its list of deployments before you send again, because the failed
  upload can have created one (KI-49).

Report a deploy change like any other: the wait and the runner-minutes, before and after, measured
or estimated. The skill has measured deploy times from one setup only (the next section), so for any
other change an expected gain is an estimate.

## Ship what the pull request built

A promotion pull request from an integration branch into the release branch, merged with a merge
commit, gives the release branch exactly the tree that the pull-request run tested, as long as the
release branch did not move. The push of that merge can then deploy the bundle the pull-request run
built, instead of building and testing it again. In one setup the deploy took 6.3 min instead of 9.8
and 8.1, and 3.9 runner-minutes instead of 19.7 and 14.9; the pull-request run paid about 19 s to pack
and upload the bundle. The secret scan of the new commits still runs (`lanes.md`).

The uploaded bundle is a claim. Take it only when every one of these holds. Anything else is a miss,
and a miss builds and tests as usual.

- **Name.** The record is named after the tree and after every value the build freezes into the
  bundle: a version made from the date and a deploy count, a public setting. The same tree is not
  the same build; with the tree alone the reused bundle carries the version of the day it was built
  (KI-77).
- **Run.** The run that uploaded it is a finished success of this workflow on `pull_request`, from
  this repository, and the tree it tested is the tree of the push.
- **Pull request.** The `pull_requests` field of the run cannot tie the run to its pull request: it
  was empty in 6 of 6 such runs (`github-facts.md`). Ask for the pull requests of the head commit
  instead, and require all of this:
  - every pull request listed is the merged one, and its base is the release branch;
  - the run is the only `pull_request` run of the workflow on that head commit;
  - no pull request from that head into another base was open at or after the run was created (one
    closed before that does not count);
  - the merged pull request has no `base_ref_changed` event;
  - a list that fills a whole page is a miss, because the rest was not read.

  The reason: a `pull_request` run uses the workflow of the pull request's merge commit. A pull
  request from the same head into another base, whose workflow file was edited, runs that file and
  can upload a bundle under the same predictable name (KI-76).
- **Time.** The artifact expires at least a margin after the lookup (3 h in one setup): the deploy
  can wait for a runner, and a short retention runs out in between. A missing or unreadable
  `expires_at` is a miss (KI-79).
- **Download.** By run id, with `actions: read` for that job only. Once CI was skipped because of a
  hit, a failed download fails the deploy; it does not build in its place. A re-run looks again.

Fail closed, and do not let a failed lookup block everything (KI-78):

- A job `if:` without a status function implies `success()`. When the lookup job fails, a CI job
  that needs it is skipped, and the deploy that needs CI is blocked, or ships untested if it only asks
  for "not failed". Write the CI job as `if: ${{ !cancelled() && <your conditions> &&
  needs.reuse.outputs.hit != 'true' }}`: a failed lookup then means a full build.
- The deploy judges `needs.ci.result`, the result of every other check it depends on, and the hit
  itself: it ships when CI succeeded, or when CI was skipped and the hit is `'true'`, and never
  otherwise.
- Every job of a called (reusable) workflow states `!cancelled()` too. In one setup a failed job of
  the caller skipped the jobs inside the called workflow.
- A job after CI that is not part of the deploy (release notes, a notice) needs the same:
  `!cancelled()` plus explicit results, or a hit skips it.

## Rights

The deploy workflow is the only place with deploy credentials. It does not run on `pull_request`.
It checks out the approved commit with `persist-credentials: false` and gives each job only the
secret it needs.
