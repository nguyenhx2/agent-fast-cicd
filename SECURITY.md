# Security policy

## Reporting a vulnerability

Please report a vulnerability in this repository privately, through GitHub's private vulnerability
reporting: the **Security** tab of https://github.com/nguyenhx2/agent-fast-cicd, then
**Report a vulnerability**. Do not open a public issue for it.

Include what you found, the file and version (or the commit), how to reproduce it, and what an
attacker gains. A proof of concept against a throwaway repository is ideal.

This is maintained by one person. Expect an acknowledgement within a week. A fix is released as a
patch version with an entry in `CHANGELOG.md` that names the failure mode.

## Scope

In scope:

- **A way to a wrong green.** Any input, repository state, API answer or workflow wiring with which
  `plan.mjs` selects too little, `gate.mjs` passes although a selected job did not succeed,
  `scan.mjs` passes although it found a secret or did not read everything, or `shards.mjs verify`
  passes although a test file did not run. These are treated as vulnerabilities, not as bugs.
- A hostile repository, pull request or API answer that makes a script run code, write outside its
  work folder or print a secret.
- Evidence of a passed tree that the plan accepts although it comes from a fork, another workflow
  or an unsuccessful run.
- The workflows and tools of this repository and the published zip.

Out of scope:

- Weaknesses in pipelines you built with the skill but changed afterwards. Run `audit.mjs` on them.
- The scanners the scripts run (Gitleaks and others) and GitHub Actions itself: report upstream.

## Known limits, stated openly

- A pull request can change the pipeline that judges it: workflow, lanes and scripts are files of
  the repository. The plan runs everything when such a file changes, and the change is visible in
  the diff. Protect these paths with required reviews (CODEOWNERS).
- Evidence that a tree passed is as trustworthy as write access to the repository. Whoever can push
  a branch can make a run of the workflow file upload it. Pull requests from forks cannot: their
  evidence never counts. Only a push run uses evidence, so a pull request is always tested itself.
- `audit.mjs` reads workflow files line by line. It is a check for the usual layout, not a YAML
  parser, and reports what it cannot read.

## Supported versions

Only the latest release receives fixes.
