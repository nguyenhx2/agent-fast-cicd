# Scans that prove they were complete

A scanner that exits 0 has found nothing in what it read. Whether it read everything is a second
question, and `scan.mjs` answers it each time.

## Secrets: every new commit, every run

```text
node ci/scan.mjs secrets --image ghcr.io/gitleaks/gitleaks@sha256:<digest>
```

The range comes from the plan (`FAST_CICD_RANGE`): the commits since the last passed commit, or
`--all`. The step runs in the plan job with `if: ${{ !cancelled() }}`, so it also runs when the plan
failed, and then over the whole history.

What the script guarantees, each with a test:

- Every commit of the range is scanned, so a secret that was added and removed again is found.
- Merge commits are diffed against their first parent. Without that, a secret that exists only in
  the resolution of a merge is invisible (KI-07).
- The count of commits scanned is compared with the commits of the range that add text. Fewer, an
  error line of the scanner, a range git cannot read, a shallow clone, an engine that does not
  start: all end with exit code 2 ("incomplete"), never green.
- The history goes in as a git bundle on standard input. Nothing is mounted, so git inside the
  container cannot fail on a worktree or on file ownership (KI-06), and no path needs converting
  on Windows.
- The value is never printed. The report is redacted; the log names rule, file, line and commit.
- The container has no network and a name made of run, attempt and job.

Exit codes: 0 clean, 1 secret found, 2 incomplete. A finding means: rotate the credential. Deleting
the line does not take it back.

Cost: the whole history is bundled for every run, also when the range is short. The diffs of merge
commits add little: in one measured setup a scan of the whole history took 174 s with them and
165 s without. With a gitleaks binary on the runner, `--engine native` skips the container and the
bundle.

The repository's `.gitleaks.toml` and `.gitleaksignore` are honoured. They are part of the pipeline:
put them in the lane that runs everything and under required review, because an allow-list entry
can hide a real secret. They come from the change that is scanned, so when the range changes one of
them, `scan.mjs` prints a warning that names the file. The history is read as text, so a file git
takes for binary is scanned too; a file in UTF-16 is not read as text and is a known limit.

What stays out of the path of a change: a rule update that newly detects a secret in an old commit
is seen at the next scheduled full run, which scans the whole history. With a weekly schedule that
is up to seven days later; schedule it nightly if that is too long.

## Code and other tree scans

```text
node ci/scan.mjs tree --image <image@sha256:digest> --cpus 6 --memory 6g \
  --proof "<regex with one group: the scanner's count of files>" --targets "src/**" -- <scanner command>
```

- The tracked files of HEAD go in as a tar stream and are unpacked inside the container. A bind
  mount from Windows can make the same scan twenty times slower (KI-30).
- The files that arrived are compared with the tracked files by name. More than `--max-missing`
  missing (default 0) fails and names them. `export-ignore` attributes are the usual cause (KI-09).
- `--proof` reads the scanner's own count from its output and compares it with the tracked files
  that match `--targets`. No match, or a count that is short, fails. Set `--max-missing` to a small
  fixed number, from a run you checked by hand. A percentage is too wide: five per cent of a few
  thousand files is a whole folder (KI-10).
- The scanner's exit code decides. Do not derive the verdict from its JSON report (KI-19). For a
  report with every severity run a second pass in a `fullOnly` job and copy it out with
  `--copy <path in container>=<local file>`.
- Limit CPU and memory on a shared machine, and check that the limit did not shrink the scan.
- Pin the image by digest and the rules by version. Switch telemetry off where the scanner has it.
- Accept an exclusion only after comparing the list of scanned files before and after.

Example for Semgrep, blocking pass (the count line is printed by the scanner itself; check the
pattern against the output of your version):

```text
node ci/scan.mjs tree --image semgrep/semgrep@sha256:<digest> --cpus 6 --memory 6g \
  --proof "Targets scanned:\s*(\d+)" --max-missing 5 -- \
  semgrep scan --config p/default --metrics=off --severity ERROR --error .
```

## Containers that outlive their job

A cancelled or killed job can leave its container running (KI-56). `scan.mjs` names each container
`fast-cicd-<run>-<attempt>-<job>-...` and removes it when it ends. Add as the last step of every
job that scans:

```yaml
      - if: always()
        run: node ci/scan.mjs cleanup
```

Give containers you start yourself a name from run id, attempt and job as well, and remove them in
the same way. Never prune the whole engine on a shared machine.
