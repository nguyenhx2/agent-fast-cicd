#!/usr/bin/env node
// Stands in for the container engine in the tests. It does what the two container scripts of
// scan.mjs do, with real git, so the ranges and merge handling of scan.mjs are tested for real;
// only the scanner is a stand-in: it reports every added line that holds the marker FAKESECRET_.
// FAKE_MODE changes its behaviour: reads-nothing, crash, drop:<file>, targets:<n>, exit:<n>.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const mode = process.env.FAKE_MODE ?? "";
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(argv)}\n`);

if (argv[0] === "rm") process.exit(0);
if (argv[0] === "ps") {
  console.log(process.env.FAKE_PS ?? "");
  process.exit(0);
}
if (argv[0] !== "run") process.exit(64);

const vars = {};
let image = "";
let inner = [];
for (let i = 1; i < argv.length; i += 1) {
  if (argv[i] === "-e") {
    const [key, value] = argv[(i += 1)].split(/=(.*)/s);
    vars[key] = value;
  } else if (["--name", "--network", "--entrypoint", "--cpus", "--memory"].includes(argv[i])) i += 1;
  else if (!argv[i].startsWith("-")) {
    image = argv[i];
    inner = argv.slice(i + 3); // after: image, "-c", script
    break;
  }
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = Buffer.concat(chunks);
if (mode === "crash") process.exit(125);

if (image.includes("gitleaks")) {
  const dir = mkdtempSync(join(tmpdir(), "fake-gitleaks-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
  let code = 0;
  const findings = [];
  try {
    writeFileSync(join(dir, "in.bundle"), input);
    git("init", "-q", "--bare", "repo");
    const repo = (...args) => git("-C", "repo", ...args);
    repo("bundle", "unbundle", "../in.bundle").split("\n").filter(Boolean).forEach((line, index) => repo("update-ref", `refs/scan/${index + 1}`, line.split(" ")[0]));
    let scanned = 0;
    if (mode !== "reads-nothing") {
      let log = "";
      try {
        log = repo("log", "-p", "--format=@@commit %H", ...vars.FC_LOG_OPTS.split(" "));
      } catch (error) {
        console.error(`ERR [git] ${String(error.stderr).split("\n")[0]}`);
      }
      let commit = "";
      let file = "";
      let counted = false;
      for (const line of log.split("\n")) {
        if (line.startsWith("@@commit ")) [commit, counted] = [line.slice(9), false];
        else if (line.startsWith("diff --git ")) {
          if (!counted) scanned += 1;
          counted = true;
        } else if (line.startsWith("+++ b/")) file = line.slice(6);
        else if (line.startsWith("+") && line.includes("FAKESECRET_")) findings.push({ RuleID: "fake-secret", File: file, StartLine: 1, Commit: commit, Secret: "REDACTED" });
      }
    }
    console.error(`INF ${scanned} commits scanned.`);
    if (findings.length > 0) {
      console.error(`WRN leaks found: ${findings.length}`);
      code = 1;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
  console.log("FAST_CICD_REPORT_BEGIN");
  console.log(JSON.stringify(findings));
  console.log("FAST_CICD_REPORT_END");
  process.exit(code);
}

// The tree scan: list the entries of the tar stream as `find` would, then "run" the scanner.
const names = [];
let longName = null;
for (let offset = 0; offset + 512 <= input.length; ) {
  const header = input.subarray(offset, offset + 512);
  if (header.every((byte) => byte === 0)) break;
  const text = (from, to) => header.subarray(from, to).toString("utf8").replace(/\0.*$/s, "");
  const size = parseInt(text(124, 136).trim() || "0", 8);
  const type = String.fromCharCode(header[156] || 48);
  const body = input.subarray(offset + 512, offset + 512 + size);
  if (type === "x") {
    const record = /\d+ path=([^\n]*)\n/.exec(body.toString("utf8"));
    if (record) longName = record[1];
  } else if (type !== "g") {
    const name = longName ?? (text(345, 500) ? `${text(345, 500)}/` : "") + text(0, 100);
    longName = null;
    if (type !== "5") names.push(name);
  }
  offset += 512 + Math.ceil(size / 512) * 512;
}
const dropped = mode.startsWith("drop:") ? mode.slice(5) : null;
console.log("FAST_CICD_FILES_BEGIN");
for (const name of names) if (name !== dropped) console.log(name);
console.log("FAST_CICD_FILES_END");
const scannerArgs = inner.slice(1);
if (scannerArgs[0] === "fake-scan") console.log(`Targets scanned: ${mode.startsWith("targets:") ? mode.slice(8) : names.length}`);
if (vars.FC_COPY) {
  console.log("FAST_CICD_COPY_BEGIN");
  console.log(Buffer.from(`report of ${names.length} files`).toString("base64"));
  console.log("FAST_CICD_COPY_END");
}
process.exit(mode.startsWith("exit:") ? Number(mode.slice(5)) : 0);
