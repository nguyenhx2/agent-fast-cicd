#!/usr/bin/env node
// Decides which jobs a run needs, from the files it changes and the lanes in the configuration.
//
//   node plan.mjs                      in CI: reads the GITHUB_* environment, writes outputs and summary
//   node plan.mjs check                the configuration is sound and every declared input reaches its job
//   node plan.mjs lanes [--json]       which tracked files fall into which lane
//   node plan.mjs why <path>...        the lane and jobs of each path
//   node plan.mjs diff --base <sha>    the jobs for the changes since a commit (for deploys: last release)
//   node plan.mjs last-passed [--workflow f.yml] [--branch b] [--event push] [--exact]
//                                      head commit of the last successful run, from the API;
//                                      --exact fails unless that commit is HEAD
// Every command takes --config <file> (default .github/fast-cicd.json).
//
// Rules that keep the plan from ending green wrongly:
//   - a path no lane knows runs everything; so does every state the plan cannot be sure about;
//   - on a push the changes are those since the last commit whose run PASSED, asked from the API,
//     so a red or cancelled run is not forgotten by the next push;
//   - a passed commit stops counting when the newest full run (scheduled or by hand) at or after it
//     is red: a push run passes with fewer jobs than a full run, so until a full run passes again
//     everything runs. The same when the API gives no list of full runs;
//   - a result is reused only for the identical tree, only on a push, only from a successful run of
//     this workflow in this repository whose head commit has exactly this tree, never when the range
//     changes .github/ or the kit, and each job is checked against the jobs of that run;
//   - a pull_request run counts only when every pull request that can have started it goes into the
//     branch of this push: for another base GitHub runs the workflow file of that other base.
import { dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG, EVIDENCE_PREFIX, Problem, classify, die, git, gitList, isAncestor, isCommit, laneOf, loadConfig, machineLine, parseArgs, shorten, tryGit, writeOutput, writeSummary } from "./lib.mjs";

const SKIP_WORDS = /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|^skip-checks:\s*true\s*$/im;


const { options, rest } = parseArgs(process.argv.slice(2), ["config", "base", "head", "workflow", "branch", "event"], ["all", "exact", "json"]);
const command = rest[0] ?? "plan";
const env = process.env;

let config;
try {
  config = loadConfig(options.config ?? DEFAULT_CONFIG);
} catch (error) {
  if (!(error instanceof Problem)) throw error;
  die(error.message);
}
const jobNames = Object.keys(config.jobs);

// ---------------------------------------------------------------- GitHub API (read only)

async function api(path) {
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (!token || !env.GITHUB_REPOSITORY) return null;
  try {
    const response = await fetch(`${env.GITHUB_API_URL || "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}/${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      signal: AbortSignal.timeout(15000),
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

/** A run counts only as a finished success of this workflow file, started from this repository. */
function trustedRun(run, workflow) {
  const repository = env.GITHUB_REPOSITORY;
  return (
    run &&
    run.status === "completed" &&
    run.conclusion === "success" &&
    String(run.path ?? "").split("@")[0] === `.github/workflows/${workflow}` &&
    run.repository?.full_name === repository &&
    run.head_repository?.full_name === repository &&
    String(run.id) !== String(env.GITHUB_RUN_ID ?? "")
  );
}

/** Head commit of the newest successful run that is an ancestor of HEAD, or a reason why there is none. */
async function lastPassed(workflow, branch, event, head) {
  const answer = await api(`actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(branch)}&event=${event}&status=success&per_page=10`);
  if (!answer || !Array.isArray(answer.workflow_runs)) return { reason: "the API gave no list of passed runs" };
  const runs = answer.workflow_runs.filter((run) => trustedRun(run, workflow) && run.event === event && run.head_branch === branch);
  if (runs.length === 0) return { reason: `no passed ${event} run of ${workflow} on ${branch} is on record` };
  for (const run of runs) {
    if (!isCommit(run.head_sha) || !isAncestor(run.head_sha, head)) continue;
    // A push run passes with fewer jobs than a full run. When the newest full run (scheduled or by
    // hand) at or after that commit did not pass, the commit does not count as passed.
    const full = await api(`actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(branch)}&status=completed&per_page=30`);
    if (!full || !Array.isArray(full.workflow_runs)) return { reason: "the API gave no list of full runs" };
    const newest = full.workflow_runs.find((other) => ["schedule", "workflow_dispatch"].includes(other.event) && other.head_branch === branch && String(other.path ?? "").split("@")[0] === `.github/workflows/${workflow}` && String(other.id) !== String(env.GITHUB_RUN_ID ?? "") && isCommit(other.head_sha) && isAncestor(run.head_sha, other.head_sha) && isAncestor(other.head_sha, head));
    if (newest && newest.conclusion !== "success") return { reason: `the newest full run (${newest.id}) ended as ${newest.conclusion}; until one passes, everything runs` };
    return { sha: run.head_sha, run: run.id };
  }
  return { reason: "no passed commit is an ancestor of this one (history rewritten, or the clone is shallow)" };
}

/**
 * Why a pull_request run proves nothing for this push, or "" if it does. The run object names no pull
 * request once that is merged, and the list by commit leaves out pull requests into other branches, so
 * the pull requests of the run's branch are read. One that was closed well before the run, or is newer,
 * cannot have started it; the margin covers the delay between a pull request and its run.
 */
async function doubtAbout(run) {
  const target = String(env.GITHUB_REF ?? "").replace(/^refs\/heads\//, "");
  const started = Date.parse(run.created_at);
  const margin = 10 * 60 * 1000;
  const pulls = await api(`pulls?state=all&per_page=100&head=${encodeURIComponent(`${env.GITHUB_REPOSITORY.split("/")[0]}:${run.head_branch}`)}`);
  if (!Array.isArray(pulls)) return "its pull request could not be read (the plan job needs `pull-requests: read`)";
  if (pulls.length >= 100) return "its branch has more pull requests than one page of the API holds";
  const possible = pulls.filter((pull) => !(Date.parse(pull.closed_at) < started - margin));
  if (possible.length === 0) return "no pull request of its branch was open at that time";
  for (const pull of possible) {
    if (pull.head?.ref !== run.head_branch || pull.base?.ref !== target) return `pull request ${pull.number} goes into another branch`;
    if (!(Date.parse(pull.created_at) <= started)) return `pull request ${pull.number} is newer than the run`;
    const events = await api(`issues/${pull.number}/events?per_page=100`);
    if (!Array.isArray(events) || events.length >= 100) return `the events of pull request ${pull.number} could not be read in full`;
    if (events.some((event) => String(event.event).includes("base"))) return `pull request ${pull.number} had another base`;
  }
  return "";
}

/** Jobs that a trusted earlier run passed on exactly this tree, or a note why its result is not used. */
async function passedOnTree(tree) {
  let note = "";
  const answer = await api(`actions/artifacts?name=${EVIDENCE_PREFIX}${tree}&per_page=20`);
  for (const artifact of answer?.artifacts ?? []) {
    const from = artifact.workflow_run;
    if (artifact.expired || artifact.name !== `${EVIDENCE_PREFIX}${tree}` || !from?.id) continue;
    // A pull request from a fork uploads into this repository, too: its head repository differs.
    if (!from.repository_id || from.repository_id !== from.head_repository_id) continue;
    const run = await api(`actions/runs/${from.id}`);
    if (!trustedRun(run, config.workflow) || !["pull_request", "push"].includes(run.event)) continue;
    // The name of the artifact is only a claim. The run itself must have been for this tree. For a
    // pull request that is the tree of its head commit: a branch behind its base gets no reuse.
    if (run.head_commit?.tree_id !== tree) continue;
    const doubt = run.event === "pull_request" ? await doubtAbout(run) : "";
    if (doubt) {
      note = `Run ${run.id} passed on this tree, but its result is not reused: ${doubt}.`;
      continue;
    }
    const list = await api(`actions/runs/${from.id}/jobs?filter=latest&per_page=100`);
    if (!list || !Array.isArray(list.jobs) || list.jobs.length < (list.total_count ?? Infinity)) continue;
    const done = (job) => job.status === "completed" && job.conclusion === "success";
    const passed = jobNames.filter((name) => {
      if (config.form === "steps") {
        // One job holds everything: the steps named "<name>" or "<name>: ..." must all have passed,
        // inside a job that passed as a whole (its last step is the gate).
        const own = list.jobs.flatMap((job) => (job.steps ?? []).filter((step) => step.name === name || String(step.name).startsWith(`${name}: `)).map((step) => ({ job, step })));
        return own.length > 0 && own.every(({ job, step }) => done(job) && step.conclusion === "success");
      }
      const own = list.jobs.filter((job) => job.name === name || String(job.name).startsWith(`${name} (`) || String(job.name).startsWith(`${name} / `));
      return own.length > 0 && own.every(done);
    });
    return { run: from.id, jobs: passed };
  }
  return { jobs: [], note };
}

// ---------------------------------------------------------------- the plan of a CI run

function changedFiles(base, head) {
  // -z: names arrive unquoted, whatever characters they hold. --no-renames: a moved file counts as a
  // deleted path and an added path, so both its old and its new lane run.
  return gitList(["diff", "--name-only", "-z", "--no-renames", base, head]);
}

async function planRun() {
  const started = Date.now();
  const event = env.GITHUB_EVENT_NAME ?? "";
  const head = git(["rev-parse", "HEAD"]).trim();
  const tree = git(["rev-parse", "HEAD^{tree}"]).trim();
  const asked = env.FAST_CICD_MODE || (event === "workflow_dispatch" ? "full" : "auto");
  let base = "";
  let baseNote = "";
  let everything = ""; // the reason when the plan must run all jobs
  let forced = false; // asked for or scheduled: nothing is reused

  if (asked === "full") [everything, forced] = ["a full run was asked for", true];
  else if (event === "schedule") [everything, forced] = ["scheduled full run", true];
  else if (event === "pull_request") {
    // GITHUB_SHA is the merge of the pull request into its base, so the first parent is the base.
    const parents = git(["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(" ").slice(1);
    if (parents.length === 2 && (!env.GITHUB_SHA || env.GITHUB_SHA === head)) [base, baseNote] = [parents[0], "base of the pull request"];
    else everything = "HEAD is not the merge commit of the pull request";
  } else if (event === "push") {
    const ref = env.GITHUB_REF ?? "";
    if (!ref.startsWith("refs/heads/")) everything = `push to ${ref || "an unknown ref"}`;
    else {
      const found = await lastPassed(config.workflow, ref.slice("refs/heads/".length), "push", head);
      if (found.sha) [base, baseNote] = [found.sha, `last commit of this branch that passed (run ${found.run})`];
      else everything = found.reason;
    }
  } else if (event === "workflow_dispatch") {
    const fork = tryGit(["merge-base", `origin/${config.defaultBranch}`, "HEAD"])?.trim();
    if (fork && fork !== head) [base, baseNote] = [fork, `merge base with origin/${config.defaultBranch}`];
    else everything = `started by hand on ${config.defaultBranch}, or the branch point is unknown`;
  } else everything = `no rule for event ${JSON.stringify(event)}`;

  let files = [];
  let sorted = { why: Object.fromEntries(jobNames.map((job) => [job, []])), unknown: [], full: "" };
  if (!everything) {
    try {
      files = changedFiles(base, head);
      sorted = classify(config, files);
      if (sorted.full) everything = sorted.full;
    } catch (error) {
      everything = `the changed files could not be listed (${String(error.message).split("\n")[0]})`;
    }
  }

  const jobs = {};
  for (const name of jobNames) {
    if (everything) jobs[name] = { run: true, reason: everything };
    else if (config.jobs[name].fullOnly) jobs[name] = { run: false, reason: "runs in full runs only" };
    else if (sorted.why[name].length > 0) jobs[name] = { run: true, reason: shorten(sorted.why[name]) };
    else jobs[name] = { run: false, reason: files.length === 0 ? "no file changed" : "no changed file needs it" };
  }

  // The same tree is not tested twice. Only where the base is known and nobody asked for a fresh run.
  let reused = null;
  // Not when the pipeline itself changed: the earlier run was judged by the pipeline of its own tree,
  // and a result for a changed judge is taken fresh.
  const kit = relative(git(["rev-parse", "--show-toplevel"]).trim(), dirname(fileURLToPath(import.meta.url))).replaceAll("\\", "/");
  const pipelineChanged = files.some((file) => file.startsWith(".github/") || (kit && !kit.startsWith("..") && file.startsWith(`${kit}/`)));
  if (event === "push" && base && !forced && !pipelineChanged && env.FAST_CICD_FRESH !== "true" && jobNames.some((name) => jobs[name].run)) {
    reused = await passedOnTree(tree);
    for (const name of reused?.jobs ?? []) {
      if (jobs[name].run) jobs[name] = { run: false, reused: true, reason: `this tree already passed it in run ${reused.run}` };
    }
  }

  // The secret scan reads history, and history differs even where the tree is the same: never reused.
  const range = base ? `${base}..${head}` : "--all";
  const notes = reused?.note ? [reused.note] : [];
  if (base) {
    const skipped = git(["log", "--format=%H%x00%B%x00", `${base}..${head}`]).split("\0");
    let count = 0;
    for (let i = 0; i + 1 < skipped.length; i += 2) if (SKIP_WORDS.test(skipped[i + 1])) count += 1;
    if (count > 0) notes.push(`${count} commit(s) in this range carry a skip instruction; this run checks their changes.`);
  }
  if (sorted.unknown.length > 0) notes.push(`No lane knows: ${shorten(sorted.unknown)}. Add a lane for it.`);

  const plan = { mode: everything ? "full" : "changes", event, head, tree, base, baseNote, range, files: files.length, jobs, notes, started, budgetMinutes: config.budgetMinutes };
  const selected = jobNames.filter((name) => jobs[name].run);
  const summary = [
    "### Plan",
    "",
    everything ? `Everything runs: ${everything}.` : `${files.length} changed file(s) since \`${base.slice(0, 10)}\` (${baseNote}).`,
    `Tree \`${tree.slice(0, 12)}\`. Secret scan: ${base ? `the commits of ${base.slice(0, 10)}..${head.slice(0, 10)}` : "the whole history"}.`,
    ...notes,
    "",
    "| Job | Plan | Why |",
    "|---|---|---|",
    ...jobNames.map((name) => `| ${name} | ${jobs[name].run ? "run" : jobs[name].reused ? "reuse" : "skip"} | ${jobs[name].reason.replaceAll("|", "\\|")} |`),
    "",
  ].join("\n");
  console.log(summary);
  writeSummary(summary);
  writeOutput({ run: `,${selected.join(",")},`, full: String(Boolean(everything)), tree, range, plan: JSON.stringify(plan) });
  machineLine("PLAN", plan);
}

// ---------------------------------------------------------------- commands for people and agents

function trackedFiles() {
  return gitList(["ls-files", "-z"]);
}

function check() {
  const problems = [];
  const files = trackedFiles();
  const used = new Set();
  for (const file of files) {
    const lane = laneOf(config, file);
    if (lane) used.add(lane.name);
    for (const [name, job] of Object.entries(config.jobs)) {
      const input = job.inputs.find((entry) => entry.test.test(file));
      // No lane at all is fine: an unknown path runs everything.
      if (input && lane && !lane.jobs.includes(name)) {
        problems.push(`${file} is an input of ${name} (${input.pattern}) but falls into lane ${lane.name}, which does not run ${name}`);
      }
    }
  }
  const unused = config.lanes.filter((lane) => !used.has(lane.name)).map((lane) => lane.name);
  if (problems.length > 0) {
    console.log(problems.slice(0, 50).join("\n"));
    if (problems.length > 50) console.log(`... and ${problems.length - 50} more`);
  }
  if (unused.length > 0) console.log(`note: no tracked file is in lane ${unused.join(", ")} (shadowed by an earlier lane, or nothing matches)`);
  machineLine("CHECK", { ok: problems.length === 0, files: files.length, problems: problems.length, unusedLanes: unused });
  process.exit(problems.length === 0 ? 0 : 1);
}

function lanes() {
  const table = new Map(config.lanes.map((lane) => [lane.name, []]));
  table.set("(no lane: runs everything)", []);
  for (const file of trackedFiles()) table.get(laneOf(config, file)?.name ?? "(no lane: runs everything)").push(file);
  if (options.json) return console.log(JSON.stringify(Object.fromEntries(table), null, 1));
  for (const [name, files] of table) {
    const lane = config.lanes.find((entry) => entry.name === name);
    const runs = !lane || lane.all ? "everything" : lane.jobs.length === 0 ? "nothing" : lane.jobs.join(", ");
    console.log(`${name}: ${files.length} file(s), runs ${runs}`);
    const shown = options.all ? files : files.slice(0, 5);
    for (const file of shown) console.log(`  ${file}`);
    if (shown.length < files.length) console.log(`  ... ${files.length - shown.length} more (--all lists them)`);
  }
}

function describe(files, extra = {}) {
  const sorted = classify(config, files);
  const jobs = Object.fromEntries(jobNames.map((name) => [name, sorted.full ? true : !config.jobs[name].fullOnly && sorted.why[name].length > 0]));
  return { ...extra, full: Boolean(sorted.full), reason: sorted.full || undefined, run: jobNames.filter((name) => jobs[name]), files: Object.fromEntries(files.map((file) => [file, laneOf(config, file)?.name ?? null])) };
}

switch (command) {
  case "plan":
    await planRun();
    break;
  case "check":
    check();
    break;
  case "lanes":
    lanes();
    break;
  case "why":
    if (rest.length < 2) die("why needs at least one path");
    console.log(JSON.stringify(describe(rest.slice(1)), null, 1));
    break;
  case "diff": {
    const head = options.head ?? "HEAD";
    // No usable base means: everything, exactly as in a CI run.
    const base = tryGit(["rev-parse", "--verify", "--quiet", `${options.base ?? ""}^{commit}`])?.trim();
    if (!base || !isAncestor(base, head)) {
      console.log(JSON.stringify({ base: options.base ?? null, full: true, reason: "the base is missing or not an ancestor", run: jobNames }, null, 1));
      break;
    }
    console.log(JSON.stringify(describe(changedFiles(base, head), { base }), null, 1));
    break;
  }
  case "last-passed": {
    const head = git(["rev-parse", "HEAD"]).trim();
    const found = await lastPassed(options.workflow ?? config.workflow, options.branch ?? config.defaultBranch, options.event ?? "push", head);
    // --exact: only the head commit itself counts, for a deploy that must ship a commit that passed.
    const ok = options.exact ? found.sha === head : Boolean(found.sha);
    console.log(JSON.stringify({ ...found, head, ok }));
    process.exit(ok ? 0 : 1);
    break;
  }
  default:
    die(`unknown command ${command}; see the first lines of plan.mjs`);
}
