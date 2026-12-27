#!/usr/bin/env node
// Scans that prove they were complete, instead of trusting exit code 0.
//
//   node scan.mjs secrets --range <A..B | --all> --image <ref> [--engine docker|native] [--report file]
//       (without --range the range is read from FAST_CICD_RANGE)
//       gitleaks over the commits of the range. Fails when a secret is found (exit 1) and when the
//       scanner read fewer commits than the range holds, or reported an error (exit 2).
//   node scan.mjs tree --image <ref> [--proof <regex>] [--targets <glob>]... [--max-missing N]
//                      [--cpus N] [--memory 6g] [--copy <path in container>=<local file>] -- <command>...
//       runs a scanner over the tracked files of HEAD inside a container. Fails with the scanner's
//       exit code, and with exit 2 when files are missing in the container or the scanner's own
//       count of scanned files (first group of --proof) is short.
//   node scan.mjs cleanup
//       removes the containers this job started; call it in a step with `if: always()`.
//
// Nothing is bind-mounted: history goes in as a git bundle, the tree as a tar stream. A Windows
// checkout mounted into a Linux container made one scan twenty times slower, and git inside the
// container failed on a mounted worktree while the scanner still exited 0.
// Merge commits are diffed against their first parent. By default git shows no diff for a merge, so a
// secret that exists only in the resolution of a merge is not seen by the scanner at all.
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { die, git, gitList, globToRegExp, machineLine, parseArgs, tryGit } from "./lib.mjs";

// --text: a file that git takes for binary (an attribute, UTF-16) is read as text, too.
const MERGES = "--diff-merges=first-parent --text";
const env = process.env;
const { options, rest } = parseArgs(process.argv.slice(2), ["range", "image", "engine", "report", "proof", "targets", "max-missing", "cpus", "memory", "copy", "name"], []);
const command = rest[0];

/** The container engine as an argument list; FAST_CICD_DOCKER may hold another one as JSON or a path. */
function engineCommand(variable, fallback) {
  const value = env[variable];
  if (!value) return [fallback];
  return value.trim().startsWith("[") ? JSON.parse(value) : [value];
}
const docker = engineCommand("FAST_CICD_DOCKER", "docker");

// Every container carries a name made of run, attempt and job. A cancelled job can leave its
// container running, so a later step removes them by this prefix.
const prefix = `fast-cicd-${env.GITHUB_RUN_ID ?? "local"}-${env.GITHUB_RUN_ATTEMPT ?? process.ppid}-${(env.GITHUB_JOB ?? "job").replace(/[^A-Za-z0-9_.-]/g, "-")}-`;
const containerName = options.name ?? `${prefix}${command}-${process.pid}`;

function removeContainer(name) {
  spawnSync(docker[0], [...docker.slice(1), "rm", "-f", name], { stdio: "ignore" });
}

function finish(kind, result, code) {
  machineLine("SCAN", { scan: kind, ...result });
  process.exit(code);
}

/** Runs a command, feeds it the output of a git command, and returns its exit code and output. */
function pipeInto(gitArgs, argv, onLine) {
  return new Promise((resolve) => {
    const source = gitArgs ? spawn("git", gitArgs, { stdio: ["ignore", "pipe", "pipe"] }) : null;
    const target = spawn(argv[0], argv.slice(1), { stdio: [source ? "pipe" : "ignore", "pipe", "pipe"] });
    let sourceError = "";
    let sourceCode = 0;
    let pending = { out: "", err: "" };
    const feed = (stream, key) =>
      stream.on("data", (chunk) => {
        const lines = (pending[key] + chunk.toString("utf8")).split("\n");
        pending[key] = lines.pop();
        for (const line of lines) onLine(line.replace(/\r$/, ""), key);
      });
    feed(target.stdout, "out");
    feed(target.stderr, "err");
    if (source) {
      source.stderr.on("data", (chunk) => (sourceError += chunk));
      source.stdout.pipe(target.stdin);
      target.stdin.on("error", () => {});
      source.on("close", (code) => (sourceCode = code ?? 1));
    }
    target.on("error", (error) => resolve({ code: 127, startError: error.message, sourceCode, sourceError }));
    target.on("close", (code, signal) => {
      for (const key of ["out", "err"]) if (pending[key]) onLine(pending[key], key);
      resolve({ code: code ?? 1, signal, sourceCode, sourceError });
    });
  });
}

function guardContainer() {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      removeContainer(containerName);
      process.exit(130);
    });
  }
}

const clean = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");

// ---------------------------------------------------------------- secrets

// Runs inside the gitleaks image. It is constant: everything that varies arrives in FC_* variables.
const SECRETS_SCRIPT = [
  "set -u",
  "cat > /tmp/in.bundle || exit 97",
  "git init -q --bare /tmp/repo || exit 97",
  "cd /tmp/repo || exit 97",
  "n=0",
  'for sha in $(git bundle unbundle /tmp/in.bundle | cut -d" " -f1); do n=$((n+1)); git update-ref "refs/scan/$n" "$sha" || exit 97; done',
  '[ "$n" -gt 0 ] || { echo "fast-cicd: the bundle held no refs" >&2; exit 97; }',
  'set --; if git cat-file -e "$FC_HEAD:.gitleaks.toml" 2>/dev/null; then git show "$FC_HEAD:.gitleaks.toml" > /tmp/gitleaks.toml; set -- --config /tmp/gitleaks.toml; fi',
  'if git cat-file -e "$FC_HEAD:.gitleaksignore" 2>/dev/null; then git show "$FC_HEAD:.gitleaksignore" > /tmp/.gitleaksignore; set -- "$@" --gitleaks-ignore-path /tmp/.gitleaksignore; fi',
  'gitleaks git /tmp/repo --log-opts="$FC_LOG_OPTS" --redact --no-banner --report-format json --report-path /tmp/report.json "$@" 1>&2',
  "code=$?",
  "echo FAST_CICD_REPORT_BEGIN; cat /tmp/report.json 2>/dev/null; echo; echo FAST_CICD_REPORT_END",
  "exit $code",
].join("\n");

async function secrets() {
  // The workflow passes the range of the plan in FAST_CICD_RANGE, so no step depends on shell syntax.
  const range = typeof options.range === "string" ? options.range : env.FAST_CICD_RANGE;
  const whole = range === "--all";
  const engine = options.engine ?? "docker";
  if (!whole && typeof range !== "string") die("secrets needs --range <A..B | --all>, or the same in FAST_CICD_RANGE");
  if (engine === "docker" && !options.image) die("secrets needs --image <gitleaks image, pinned by digest>");
  if (tryGit(["rev-parse", "--is-shallow-repository"])?.trim() !== "false") {
    finish("secrets", { result: "incomplete", reason: "the clone is shallow or not a git repository; check out with fetch-depth: 0" }, 2);
  }
  const head = git(["rev-parse", "HEAD"]).trim();
  let revisions;
  if (whole) revisions = ["--all", "HEAD"];
  else {
    const match = /^([^-\s][^\s]*?)\.\.([^-.\s][^\s]*)$/.exec(range);
    const from = match && tryGit(["rev-parse", "--verify", "--quiet", `${match[1]}^{commit}`])?.trim();
    const to = match && tryGit(["rev-parse", "--verify", "--quiet", `${match[2]}^{commit}`])?.trim();
    // A range git cannot read is a failure. The scanner itself would report 0 commits and exit 0.
    if (!from || !to) finish("secrets", { result: "incomplete", reason: `git cannot read the range ${range}` }, 2);
    revisions = [`${from}..${to}`];
  }
  // The scanner's own configuration comes from the commit that is scanned. A change that edits it
  // can hide its own secret, so say it loudly: a person has to look at that change.
  const ownRules = whole ? [] : tryGit(["diff", "--name-only", revisions[0], "--", ".gitleaks.toml", ".gitleaksignore"])?.split("\n").filter(Boolean) ?? [];
  if (ownRules.length > 0) console.log(`::warning title=Secret scan rules changed::${ownRules.join(", ")} changed in the scanned range. The scan used the new rules: read that change before trusting this result.`);
  const total = Number(git(["rev-list", "--count", ...revisions]).trim());
  // The scanner counts a commit when it has a patch. Commits that add at least one line of text are
  // the ones it must have read; merges count through their first-parent diff.
  let expected = 0;
  let adds = 0;
  for (const line of git(["log", ...MERGES.split(" "), "--format=@%H", "--numstat", "--diff-filter=AMRC", ...revisions]).split("\n")) {
    if (line.startsWith("@")) {
      if (adds > 0) expected += 1;
      adds = 0;
    } else if (/^([1-9]\d*|-)\t/.test(line)) adds += 1; // "-" is a file git takes for binary; the scanner reads it as text
  }
  if (adds > 0) expected += 1;
  const commits = { inRange: total, withAddedText: expected, scanned: 0 };
  if (total === 0) {
    console.log("Secret scan: the range holds no commit; nothing to scan.");
    finish("secrets", { result: "clean", commits, findings: [] }, 0);
  }

  const logOptions = `${MERGES} ${whole ? "--all" : revisions[0]}`;
  const log = [];
  const report = [];
  let inReport = false;
  const onLine = (line, key) => {
    if (line === "FAST_CICD_REPORT_BEGIN") inReport = true;
    else if (line === "FAST_CICD_REPORT_END") inReport = false;
    else if (inReport && key === "out") report.push(line);
    else log.push(clean(line));
  };
  let outcome;
  if (engine === "docker") {
    guardContainer();
    const argv = [...docker, "run", "--rm", "-i", "--name", containerName, "--network", "none", "-e", `FC_HEAD=${head}`, "-e", `FC_LOG_OPTS=${logOptions}`, "--entrypoint", "sh", options.image, "-c", SECRETS_SCRIPT];
    outcome = await pipeInto(["bundle", "create", "-", "--all", "HEAD"], argv, onLine);
    removeContainer(containerName);
  } else if (engine === "native") {
    const reportFile = `${env.RUNNER_TEMP ?? env.TMPDIR ?? env.TEMP ?? "."}/fast-cicd-gitleaks-${process.pid}.json`;
    const argv = [...engineCommand("FAST_CICD_GITLEAKS", "gitleaks"), "git", ".", `--log-opts=${logOptions}`, "--redact", "--no-banner", "--report-format", "json", "--report-path", reportFile];
    outcome = await pipeInto(null, argv, onLine);
    const { readFileSync, rmSync } = await import("node:fs");
    try {
      report.push(readFileSync(reportFile, "utf8"));
      rmSync(reportFile, { force: true });
    } catch {
      /* no report: handled below */
    }
  } else die(`unknown engine ${engine}`);

  let findings = null;
  try {
    const parsed = JSON.parse(report.join("\n").trim() || "null");
    if (Array.isArray(parsed)) findings = parsed;
  } catch {
    /* unreadable report: handled below */
  }
  if (options.report && findings) writeFileSync(options.report, `${JSON.stringify(findings, null, 1)}\n`);
  const counts = log.map((line) => /(\d+) commits scanned/.exec(line)).filter(Boolean);
  commits.scanned = counts.length > 0 ? Number(counts.at(-1)[1]) : 0;
  const errors = log.filter((line) => /\b(ERR|FTL)\b|fatal:/.test(line));

  // Never the value: the report is redacted, and only the place is printed.
  const places = (findings ?? []).map((finding) => ({ rule: finding.RuleID, file: finding.File, line: finding.StartLine, commit: String(finding.Commit ?? "").slice(0, 12) }));
  if (places.length > 0) {
    for (const place of places) console.log(`::error file=${place.file},line=${place.line}::secret (${place.rule}) in commit ${place.commit}. Rotate it; deleting the line does not take it back.`);
    finish("secrets", { result: "leak", commits, findings: places }, 1);
  }
  const reasons = [];
  if (outcome.startError) reasons.push(`the scanner did not start: ${outcome.startError}`);
  if (outcome.sourceCode !== 0) reasons.push(`git bundle failed: ${String(outcome.sourceError).trim().split("\n").pop()}`);
  if (outcome.code !== 0) reasons.push(`the scanner ended with exit code ${outcome.code} and no finding`);
  if (findings === null) reasons.push("the scanner wrote no readable report");
  if (errors.length > 0) reasons.push(`the scanner reported an error: ${errors[0].slice(0, 200)}`);
  if (commits.scanned < expected) reasons.push(`${commits.scanned} commits scanned, but ${expected} of the ${total} in the range add text`);
  if (reasons.length > 0) {
    console.log(log.slice(-15).join("\n"));
    for (const reason of reasons) console.log(`::error::secret scan incomplete: ${reason}`);
    finish("secrets", { result: "incomplete", commits, reasons }, 2);
  }
  console.log(`Secret scan: ${commits.scanned} commits scanned (${expected} of ${total} in the range add text), no finding.`);
  finish("secrets", { result: "clean", commits, findings: [] }, 0);
}

// ---------------------------------------------------------------- tree

const TREE_SCRIPT = [
  "mkdir -p /scan && tar -x -C /scan || exit 97",
  "cd /scan || exit 97",
  "echo FAST_CICD_FILES_BEGIN; find . ! -type d | sed 's|^\\./||'; echo FAST_CICD_FILES_END",
  '"$@"',
  "code=$?",
  'if [ -n "${FC_COPY:-}" ] && [ -f "$FC_COPY" ]; then echo FAST_CICD_COPY_BEGIN; base64 < "$FC_COPY"; echo FAST_CICD_COPY_END; fi',
  "exit $code",
].join("\n");

async function tree() {
  const scanner = rest.slice(1);
  if (!options.image || scanner.length === 0) die("tree needs --image <ref> and, after --, the scanner command");
  const maxMissing = Number(options["max-missing"] ?? 0);
  if (!Number.isInteger(maxMissing) || maxMissing < 0) die("--max-missing must be a whole number");
  // Blobs and links of HEAD; a submodule is a commit entry and holds no files of this repository.
  const tracked = gitList(["ls-tree", "-r", "-z", "HEAD"]).filter((entry) => !entry.startsWith("160000 ")).map((entry) => entry.slice(entry.indexOf("\t") + 1));
  const [copyFrom, copyTo] = typeof options.copy === "string" ? options.copy.split(/=(.*)/s) : [];
  const limits = [...(options.cpus ? ["--cpus", String(options.cpus)] : []), ...(options.memory ? ["--memory", String(options.memory)] : [])];
  const seen = new Set();
  const copied = [];
  const output = [];
  let block = "";
  const onLine = (line, key) => {
    if (key === "out" && /^FAST_CICD_(FILES|COPY)_BEGIN$/.test(line)) block = line.includes("FILES") ? "files" : "copy";
    else if (key === "out" && /^FAST_CICD_(FILES|COPY)_END$/.test(line)) block = "";
    else if (key === "out" && block === "files") seen.add(line);
    else if (key === "out" && block === "copy") copied.push(line);
    else {
      output.push(clean(line));
      console.log(line);
    }
  };
  guardContainer();
  const argv = [...docker, "run", "--rm", "-i", "--name", containerName, ...limits, ...(copyFrom ? ["-e", `FC_COPY=${copyFrom}`] : []), "--entrypoint", "sh", options.image, "-c", TREE_SCRIPT, "sh", ...scanner];
  const outcome = await pipeInto(["archive", "--format=tar", "HEAD"], argv, onLine);
  removeContainer(containerName);
  if (copyTo && copied.length > 0) writeFileSync(copyTo, Buffer.from(copied.join(""), "base64"));

  const missing = tracked.filter((file) => !seen.has(file));
  const files = { tracked: tracked.length, inContainer: tracked.length - missing.length };
  const reasons = [];
  if (outcome.startError) reasons.push(`the container did not start: ${outcome.startError}`);
  if (outcome.sourceCode !== 0) reasons.push(`git archive failed: ${String(outcome.sourceError).trim().split("\n").pop()}`);
  if (outcome.code === 97) reasons.push("the tree could not be unpacked in the container");
  // A fixed, small number and the names. A share would let a whole folder vanish in a large tree.
  if (missing.length > maxMissing) {
    reasons.push(`${missing.length} tracked file(s) did not reach the scanner (allowed: ${maxMissing}): ${missing.slice(0, 20).join(", ")}${missing.length > 20 ? ", ..." : ""}. An export-ignore attribute removes files from the archive.`);
  }
  if (options.proof) {
    const pattern = new RegExp(options.proof);
    const hit = output.map((line) => pattern.exec(line)).filter((match) => match?.[1] !== undefined).at(-1);
    const wanted = [].concat(options.targets ?? []).map((glob) => globToRegExp(glob));
    const targets = wanted.length === 0 ? tracked.length : tracked.filter((file) => wanted.some((test) => test.test(file))).length;
    files.targets = targets;
    for (const glob of [].concat(options.targets ?? [])) if (!tracked.some((file) => globToRegExp(glob).test(file))) reasons.push(`--targets ${glob} matches no tracked file`);
    files.scanned = hit ? Number(hit[1]) : null;
    if (!hit) reasons.push(`the scanner printed no count of scanned files (nothing matches ${options.proof})`);
    else if (!(files.scanned >= targets - maxMissing)) reasons.push(`the scanner read ${files.scanned} files, but ${targets} are tracked${wanted.length ? " and match --targets" : ""} (allowed to miss: ${maxMissing})`);
    else if (files.scanned === 0 && targets > 0) reasons.push(`the scanner read 0 files, but ${targets} are there to read; --max-missing cannot allow a scan of nothing`);
  }
  if (outcome.code !== 0 && outcome.code !== 97 && !outcome.startError) {
    console.log(`::error::the scanner ended with exit code ${outcome.code}`);
    finish("tree", { result: "finding", exitCode: outcome.code, files, incomplete: reasons }, outcome.code === 2 ? 1 : outcome.code);
  }
  if (reasons.length > 0) {
    for (const reason of reasons) console.log(`::error::scan incomplete: ${reason}`);
    finish("tree", { result: "incomplete", files, reasons }, 2);
  }
  console.log(`Scan: ${files.inContainer} of ${files.tracked} tracked files reached the scanner${files.scanned != null ? `, it read ${files.scanned}` : ""}; exit code 0.`);
  finish("tree", { result: "clean", files }, 0);
}

// ---------------------------------------------------------------- cleanup

function cleanup() {
  const listed = spawnSync(docker[0], [...docker.slice(1), "ps", "-a", "--filter", `name=^${prefix}`, "--format", "{{.Names}}"], { encoding: "utf8" });
  if (listed.status !== 0) {
    console.log("::warning::could not list containers; none removed");
    return;
  }
  const names = listed.stdout.split("\n").map((name) => name.trim()).filter((name) => name.startsWith(prefix));
  for (const name of names) removeContainer(name);
  console.log(names.length > 0 ? `Removed ${names.length} container(s) left by this job: ${names.join(", ")}` : "No container was left by this job.");
}

if (command === "secrets") await secrets();
else if (command === "tree") await tree();
else if (command === "cleanup") cleanup();
else die("usage: scan.mjs secrets|tree|cleanup; see the first lines of the file");
