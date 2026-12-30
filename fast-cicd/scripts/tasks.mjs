#!/usr/bin/env node
// Runs the tasks of one job side by side, in an order derived from what each task reads and writes.
//
//   node tasks.mjs [--config .github/fast-cicd.tasks.json] [--groups web,api] [--jobs N] [--list] [--verbose]
//
// Configuration: { "tasks": [ { "name": "api: build", "run": "npm run build -w api",
//                               "group": "api", "reads": ["packages/shared/dist/"], "writes": ["apps/api/dist/"],
//                               "after": ["packages: build"] } ] }
//   reads, writes   files or folders (a folder ends with "/"), relative to the repository root
//   group           with --groups only tasks of the named groups run, plus tasks without a group
//   after           an order that reads and writes cannot express
//
// The order is not written down, it follows from the declarations:
//   - a task waits for every earlier-listed task that writes what it reads, so no check reads output
//     that is missing or half written;
//   - two tasks that write the same place never run at the same time;
//   - a task whose input is written by a task that --groups left out is refused;
//   - when a task fails, the tasks that wait for it do not run and count as failed; all others still
//     finish, so one run reports every failure;
//   - after a task succeeds, each path it declared as written must exist, so a wrong declaration fails.
// Output: one line for a passed task, the last lines of the log for a failed one, a table in the job
// summary, and one FAST_CICD_TASKS line for programs. When a task fails, the full logs of the run stay in
// a temporary folder that the output names; --logs <folder> keeps them after every run.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { die, hidesFailure, machineLine, parseArgs, writeSummary } from "./lib.mjs";

const { options } = parseArgs(process.argv.slice(2), ["config", "groups", "jobs", "tail", "logs"], ["list", "verbose"]);
const configPath = options.config ?? ".github/fast-cicd.tasks.json";
const tail = Number(options.tail ?? 60);
const limit = Number(options.jobs ?? availableParallelism());
if (!Number.isInteger(limit) || limit < 1) die("--jobs must be a whole number of at least 1");

let all;
try {
  all = JSON.parse(readFileSync(configPath, "utf8").replace(/^\uFEFF/, "")).tasks;
  if (!Array.isArray(all) || all.length === 0) throw new Error(`"tasks" must be a list with at least one task`);
} catch (error) {
  die(`cannot read ${configPath}: ${error.message}`);
}

// A place is a file or a folder; the slash at the end of a folder is optional.
const norm = (path) => String(path).replaceAll("\\", "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "").replace(/^\.$/, "");
/** Two declared places touch when they are the same, or one lies inside the other. */
// The empty place is the whole repository ("." or "./") and touches everything.
const touches = (a, b) => a === "" || b === "" || a === b || b.startsWith(`${a}/`) || a.startsWith(`${b}/`);
const overlap = (listA, listB) => listA.some((a) => listB.some((b) => touches(a, b)));

const problems = [];
const names = new Set();
for (const task of all) {
  if (typeof task.name !== "string" || task.name === "") problems.push("a task has no name");
  if (names.has(task.name)) problems.push(`task name ${task.name} is used twice`);
  names.add(task.name);
  if (typeof task.run !== "string" || task.run.trim() === "") problems.push(`${task.name}: "run" must be a command line`);
  // One command per task: a failure before a line break, ";", "|" or "||" would be lost.
  else if (hidesFailure(task.run)) problems.push(`${task.name}: "run" must be one command (chain with && only, quote with double quotes only); this one ${hidesFailure(task.run)}. Put the commands into a script of their own, or make two tasks`);
  // A misspelled key ("write" for "writes") would lose the order without a word.
  for (const key of Object.keys(task)) if (!["name", "run", "group", "reads", "writes", "after"].includes(key)) problems.push(`${task.name}: unknown key ${JSON.stringify(key)}`);
  task.reads = (task.reads ?? []).map(norm);
  task.writes = (task.writes ?? []).map(norm);
  task.after = task.after ?? [];
}
for (const task of all) for (const other of task.after) if (!names.has(other)) problems.push(`${task.name}: waits for unknown task ${other}`);
if (problems.length > 0) die(`${configPath}:\n- ${problems.join("\n- ")}`);

const groups = options.groups !== undefined ? [].concat(options.groups).join(",").split(",").map((group) => group.trim()).filter(Boolean) : null;
for (const group of groups ?? []) if (!all.some((task) => task.group === group)) die(`${configPath}: no task has the group ${group}; a job that runs nothing would pass`);
if (groups && groups.length === 0) die("--groups names no group");
const tasks = all.filter((task) => !groups || !task.group || groups.includes(task.group));

// waits: must have passed first. apart: must not run at the same time (same place written).
for (const [index, task] of tasks.entries()) {
  const earlier = tasks.slice(0, index);
  task.waits = new Set(task.after.filter((name) => tasks.some((other) => other.name === name)));
  for (const other of earlier) if (overlap(task.reads, other.writes)) task.waits.add(other.name);
  // A reader listed before its writer is a mistake in the file: it would read stale or missing output.
  for (const other of tasks.slice(index + 1)) {
    if (overlap(task.reads, other.writes) && !other.after.includes(task.name)) problems.push(`${task.name} reads what ${other.name} writes, but is listed before it; list the writer first`);
  }
  for (const name of task.after) if (!tasks.some((other) => other.name === name)) problems.push(`${task.name} runs after ${name}, but ${name} is not selected`);
  // Output of a task that --groups left out would be missing, or left over from an earlier run.
  for (const other of all) {
    if (!tasks.includes(other) && overlap(task.reads, other.writes)) problems.push(`${task.name} reads what ${other.name} writes, but ${other.name} is not selected (group ${other.group})`);
  }
  task.apart = new Set(tasks.filter((other) => other !== task && overlap(task.writes, other.writes)).map((other) => other.name));
}
if (problems.length > 0) die(`${configPath}:\n- ${problems.join("\n- ")}`);

// A cycle can only come from "after".
const state = new Map(tasks.map((task) => [task.name, { status: "waiting", seconds: 0 }]));
{
  const done = new Set();
  for (let progress = true; progress; ) {
    progress = false;
    for (const task of tasks) {
      if (!done.has(task.name) && [...task.waits].every((name) => done.has(name))) {
        done.add(task.name);
        progress = true;
      }
    }
  }
  const stuck = tasks.filter((task) => !done.has(task.name)).map((task) => task.name);
  if (stuck.length > 0) die(`${configPath}: these tasks wait for each other: ${stuck.join(", ")}`);
}

if (options.list) {
  // A list that ends with exit code 0 would look like tasks that passed.
  if (process.env.GITHUB_ACTIONS === "true") die("--list only prints the tasks and runs none of them; it is refused in a run of GitHub Actions");
  for (const task of tasks) console.log(`${task.name}${task.waits.size ? `  after: ${[...task.waits].join(", ")}` : ""}${task.apart.size ? `  never together with: ${[...task.apart].join(", ")}` : ""}`);
  process.exit(0);
}
if (tasks.length === 0) {
  console.log("No task is selected.");
  machineLine("TASKS", { ok: true, tasks: [] });
  process.exit(0);
}

// Made with the first log, so a run that is refused leaves no folder behind.
let logDir = null;
function logFile(name) {
  if (!logDir && options.logs) mkdirSync((logDir = options.logs), { recursive: true });
  logDir ??= mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "fast-cicd-tasks-"));
  return join(logDir, name);
}
const started = Date.now();
// Old output must not stand in for a build that wrote nothing: inside CI the declared outputs of the
// selected tasks are deleted first. Deleting is the dangerous part, so every path is checked before
// the first one goes, and a path is deleted only when all of this holds: it is relative and inside
// the repository, also after links are followed; no part of it is a git folder; git tracks nothing
// in it; and git ignores it and shows no file inside, which is what marks a path as build output.
if (process.env.GITHUB_ACTIONS === "true") {
  const stop = (path, why) => die(`${configPath}: output ${JSON.stringify(path)} ${why}; nothing is deleted and the run stops`);
  const same = (text) => (process.platform === "win32" || process.platform === "darwin" ? text.toLowerCase() : text);
  const within = (child, parent) => same(child) === same(parent) || same(child).startsWith(same(parent) + sep);
  const isLink = (path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true; // junctions too
  const root = realpathSync(".");
  const asked = spawnSync("git", ["rev-parse", "--absolute-git-dir"], { encoding: "utf8" });
  if (asked.status !== 0) die("cannot delete old output: this is not a git repository, so nothing says what is build output");
  const gitDir = realpathSync(asked.stdout.trim());
  const doomed = [];
  for (const path of new Set(tasks.flatMap((task) => task.writes))) {
    const target = resolve(path);
    if (path === "" || isAbsolute(path) || target === resolve(".") || !within(target, resolve("."))) stop(path, "is not a path inside the repository");
    if (path.split(/[\\/]+/).some((part) => part.toLowerCase() === ".git")) stop(path, "belongs to git");
    // On Windows GIT~1 and .git::$INDEX_ALLOCATION are other names of the same folder.
    if (/[~:]/.test(path)) stop(path, 'holds "~" or ":", which can be another name for a different place');
    // Links are followed for everything above the last part; the last part itself is only unlinked.
    let parent = dirname(target);
    while (!existsSync(parent)) parent = dirname(parent);
    const real = join(realpathSync(parent), relative(parent, target));
    if (!within(real, root) || same(real) === same(root)) stop(path, `(${path} leads through a link to a place outside the repository)`);
    // Inside the repository too: git was asked about the name with the link and knows nothing of the
    // tracked file behind it.
    if (same(real) !== same(join(root, relative(resolve("."), target)))) stop(path, `(${path} leads through a link; name the place itself)`);
    if (within(real, gitDir) || within(gitDir, real)) stop(path, "belongs to git");
    // Without regard to letter case: on Windows and macOS "SRC" is the folder src.
    const tracked = spawnSync("git", ["ls-files", "--", `:(icase,literal)${path.replace(/[\\/]+$/, "")}`], { encoding: "utf8" });
    if (tracked.status !== 0 || tracked.stdout.trim() !== "") stop(path, "holds files that git tracks (or git could not say)");
    const link = isLink(target);
    if (!link && !existsSync(target)) continue;
    const bare = path.replace(/[\\/]+$/, "");
    const ignored = [bare, `${bare}/`].some((form) => spawnSync("git", ["check-ignore", "-q", "--", form]).status === 0);
    if (!ignored) stop(path, `(${path} is neither tracked nor ignored by git, so it may be somebody's work: add it to .gitignore if it is build output, or take it out of "writes")`);
    // A folder can be ignored and still hold files that are not (`dist/*` with `!dist/keep.js`).
    const visible = spawnSync("git", ["ls-files", "--others", "--exclude-standard", "--", `:(icase,literal)${bare}`], { encoding: "utf8" });
    if (!link && (visible.status !== 0 || visible.stdout.trim() !== "")) stop(path, `(${path} holds files that git neither tracks nor ignores, so they may be somebody's work)`);
    // A linked work tree or a clone inside an ignored folder is somebody's work, and git does not list it.
    const repository = link ? null : gitEntryIn(target);
    if (repository) stop(path, `holds a git repository (${relative(resolve("."), repository)})`);
    doomed.push([path, target, link]);
  }
  for (const [path, target, link] of doomed) {
    if (link) {
      // Never recursive: what the link points to stays.
      try {
        unlinkSync(target);
      } catch {
        rmdirSync(target);
      }
      console.log(`removed old output ${path} (a link; what it points to stays)`);
    } else {
      rmSync(target, { recursive: true, force: true });
      console.log(`removed old output ${path}`);
    }
  }
}

/** The first ".git" at or below a folder, whatever its letter case, or null. Links are not followed. */
function gitEntryIn(folder) {
  if (!lstatSync(folder).isDirectory()) return null;
  for (const open = [folder]; open.length > 0; ) {
    const current = open.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name.toLowerCase() === ".git") return join(current, entry.name);
      if (entry.isDirectory()) open.push(join(current, entry.name));
    }
  }
  return null;
}

const running = new Map();

function execute(task) {
  const entry = state.get(task.name);
  entry.status = "running";
  const begun = Date.now();
  const chunks = [];
  return new Promise((resolve) => {
    const child = spawn(task.run, { shell: true, env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" } });
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    child.on("error", (error) => chunks.push(Buffer.from(`could not start: ${error.message}\n`)));
    child.on("close", (code) => {
      entry.seconds = Math.round((Date.now() - begun) / 100) / 10;
      const text = Buffer.concat(chunks).toString("utf8").trimEnd();
      entry.log = logFile(`${String(tasks.indexOf(task) + 1).padStart(2, "0")}-${task.name.replace(/[^A-Za-z0-9_.-]+/g, "_")}.log`);
      writeFileSync(entry.log, `${text}\n`);
      const missing = code === 0 ? task.writes.filter((path) => !existsSync(path)) : [];
      entry.status = code === 0 && missing.length === 0 ? "passed" : "failed";
      if (entry.status === "passed") entry.why = "";
      if (entry.status === "passed" && !options.verbose) console.log(`passed  ${task.name}  ${entry.seconds}s`);
      else {
        const lines = text.split("\n");
        console.log(`::group::${entry.status}  ${task.name}  ${entry.seconds}s`);
        if (lines.length > tail && !options.verbose) console.log(`... ${lines.length - tail} earlier line(s) in ${entry.log}`);
        console.log((options.verbose ? lines : lines.slice(-tail)).join("\n"));
        console.log("::endgroup::");
        if (entry.status === "failed") entry.why = code !== 0 ? `exit code ${code}` : `declared output missing: ${missing.join(", ")}`;
        if (entry.status === "failed") console.log(`::error title=${task.name}::${entry.why}`);
      }
      resolve();
    });
  });
}

function schedule() {
  for (const task of tasks) {
    const entry = state.get(task.name);
    if (entry.status !== "waiting") continue;
    const before = [...task.waits].map((name) => state.get(name).status);
    if (before.some((status) => status === "failed" || status === "not run")) {
      entry.status = "not run";
      entry.why = `waits for a task that failed`;
      console.log(`not run ${task.name}  (${entry.why})`);
      continue;
    }
    if (running.size >= limit || !before.every((status) => status === "passed")) continue;
    if ([...task.apart].some((name) => running.has(name))) continue;
    const work = execute(task).then(() => {
      running.delete(task.name);
      schedule();
    });
    running.set(task.name, work);
  }
}
schedule();
while (running.size > 0) await Promise.race(running.values());
// Nothing may be left undecided: a task that never started did not run.
for (let changed = true; changed; ) {
  changed = false;
  for (const task of tasks) {
    const entry = state.get(task.name);
    if (entry.status !== "waiting") continue;
    entry.status = "not run";
    entry.why = "waits for a task that failed";
    console.log(`not run ${task.name}  (${entry.why})`);
    changed = true;
  }
}

const wall = Math.round((Date.now() - started) / 100) / 10;
const results = tasks.map((task) => ({ name: task.name, ...state.get(task.name) }));
const ok = results.every((result) => result.status === "passed");
if (ok && !options.logs && logDir) {
  rmSync(logDir, { recursive: true, force: true, maxRetries: 5 });
  logDir = null;
}
const table = ["### Tasks", "", "| Task | Result | Seconds |", "|---|---|---|", ...results.map((result) => `| ${result.name} | ${result.status}${result.why ? ` (${result.why})` : ""} | ${result.seconds} |`), "", `Wall clock ${wall}s, sum of the tasks ${Math.round(results.reduce((sum, result) => sum + result.seconds, 0) * 10) / 10}s.${logDir ? ` Logs: ${logDir}` : ""}`].join("\n");
writeSummary(table);
if (!ok || options.verbose) console.log(table);
machineLine("TASKS", { ok, wallSeconds: wall, tasks: results.map(({ name, status, seconds, why }) => ({ name, status, seconds, why })) });
process.exit(ok ? 0 : 1);
