#!/usr/bin/env node
// The one result to read. Judges every job against the plan and is the only required status check.
//
//   node gate.mjs [--config file] [--plan-job plan] [--evidence file]
//
// Two forms, chosen by "form" in the configuration, judged by the same rules:
//   jobs   the gate is a job of its own with `if: always()` that needs every other job.
//          environment: NEEDS = ${{ toJSON(needs) }}
//   steps  one job holds everything (for a single self-hosted runner); the gate is its last step with
//          `if: always()`. environment: STEPS = ${{ toJSON(steps) }}
//          A name of the configuration is the step with that id, or several steps with the ids
//          <name>__<anything>. The gate reads `outcome`, the result before continue-on-error, and never
//          `conclusion`. A step without an id is invisible here, so give one to every step that counts.
//          A cancelled job may not reach its last step: the job itself must be the required check.
//
// Green means: the plan succeeded, everything the plan selected ended in success, and everything else
// was skipped by the plan. Red: a failure, a cancellation, a selected part that did not run, a part
// that ran although the plan skipped it, a part the gate cannot see, an unreadable plan.
// GitHub reports a skipped job as "Success" to a required check, and a job is green when a step was
// skipped by its `if`, so the judging has to happen here.
// With --evidence the gate writes, only when green, the file that the workflow uploads as the
// artifact named after the tree; a later push of the same tree may then skip what passed.
import { writeFileSync } from "node:fs";
import { DEFAULT_CONFIG, EVIDENCE_PREFIX, Problem, die, loadConfig, machineLine, parseArgs, writeOutput, writeSummary } from "./lib.mjs";

const { options } = parseArgs(process.argv.slice(2), ["config", "plan-job", "evidence"], []);
const planJob = options["plan-job"] ?? "plan";

let config;
try {
  config = loadConfig(options.config ?? DEFAULT_CONFIG);
} catch (error) {
  if (!(error instanceof Problem)) throw error;
  die(error.message);
}

const problems = [];
const rows = [];
const steps = config.form === "steps";
const source = steps ? "STEPS" : "NEEDS";
const word = steps ? "step" : "job";
let needs = {};
let plan = null;
try {
  needs = JSON.parse(process.env[source] ?? "");
  if (!needs || typeof needs !== "object" || Array.isArray(needs)) throw new Error("not an object");
} catch (error) {
  needs = {};
  problems.push(`${source} is not readable (${error.message}); pass \${{ toJSON(${source.toLowerCase()}) }}`);
}
// The result of one entry: `result` of a job, `outcome` of a step.
const resultOf = (entry) => (steps ? entry?.outcome : entry?.result) ?? "missing";
/** What belongs to a name: the job, or exactly the steps the configuration lists as its parts. */
const partsOf = (name) => (steps && config.jobs[name].parts.length > 0 ? config.jobs[name].parts.map((part) => `${name}__${part}`) : [name]);
/** One word for several results: "missing" first, then the first that is not the expected one. */
const together = (keys, expected) => (keys.some((key) => !needs[key]) ? "missing" : keys.map((key) => resultOf(needs[key])).find((result) => result !== expected) ?? expected);

const planResult = resultOf(needs[planJob]);
if (planResult !== "success") problems.push(`${planJob}: ${planResult}; without a plan nothing counts as passed`);
else {
  try {
    plan = JSON.parse(needs[planJob].outputs?.plan ?? "");
    if (!plan || typeof plan.jobs !== "object" || !/^[0-9a-f]{40}$/.test(plan.tree ?? "")) throw new Error("no jobs or tree in it");
  } catch (error) {
    plan = null;
    problems.push(`${planJob}: its plan output is not readable (${error.message})`);
  }
}
rows.push({ job: planJob, planned: "always", result: planResult, reason: steps ? "plan" : "plan and secret scan" });

const steered = new Set([planJob]);
for (const name of Object.keys(config.jobs)) {
  const parts = partsOf(name);
  for (const part of parts) steered.add(part);
  const entry = plan?.jobs?.[name];
  const result = together(parts, entry?.run === true ? "success" : "skipped");
  const absent = parts.filter((part) => !needs[part]);
  if (absent.length > 0) problems.push(steps ? `${name}: no step with the id ${absent.join(", ")}; the gate cannot see it` : `${name}: the gate does not wait for it; add it to the gate's needs`);
  else if (!entry) problems.push(`${name}: the plan says nothing about it`);
  else if (entry.run === true && result !== "success") problems.push(`${name}: selected, but ${result}`);
  else if (entry.run !== true && result !== "skipped") problems.push(`${name}: not selected, but ${result}; its if-condition does not follow the plan`);
  rows.push({ job: name, planned: !entry ? "unknown" : entry.run === true ? "run" : entry.reused ? "reuse" : "skip", result, reason: entry?.reason ?? "" });
}

// What every run must show: named in the configuration, so that deleting it or switching it off is seen.
for (const name of config.always) {
  steered.add(name);
  const result = resultOf(needs[name]);
  if (result !== "success") problems.push(`${name}: this ${word} always runs, but ${result}`);
  rows.push({ job: name, planned: "always", result, reason: "required in every run" });
}

// Anything else the gate sees must have succeeded as well; a step that looks like a part but is not
// listed is refused, because nobody could tell whether it was meant to count.
for (const name of Object.keys(needs)) {
  if (steered.has(name)) continue;
  const result = resultOf(needs[name]);
  const owner = Object.keys(config.jobs).find((job) => name.startsWith(`${job}__`));
  if (steps && owner) problems.push(`${name}: looks like a part of ${owner}, but the configuration does not list it under "parts"`);
  else if (result !== "success") problems.push(`${name}: this ${word} always runs, but ${result}`);
  rows.push({ job: name, planned: "always", result, reason: "not steered by the plan" });
}

const passed = problems.length === 0;
// The wait of the person or agent, from the start of the plan to this moment, beside the target.
let timing = "";
let minutes = null;
if (plan && Number.isFinite(plan.started)) {
  minutes = Math.round((Date.now() - plan.started) / 6000) / 10;
  const budget = plan.budgetMinutes;
  timing = `Time since the plan started: ${minutes} min` + (budget ? `; target for a pull request: ${budget} min${plan.event === "pull_request" && minutes > budget ? " (OVER the target: find the cause, see the optimise mode)" : ""}.` : ".");
}
const cell = (text) => String(text).replaceAll("|", "\\|");
const summary = [
  `### Gate: ${passed ? "passed" : "FAILED"}`,
  "",
  `| ${steps ? "Step" : "Job"} | Plan | Result | Why |`,
  "|---|---|---|---|",
  ...rows.map((row) => `| ${row.job} | ${row.planned} | ${row.result} | ${cell(row.reason)} |`),
  "",
  ...problems.map((problem) => `- ${problem}`),
  timing,
].join("\n");
console.log(summary);
writeSummary(summary);
machineLine("GATE", { gate: passed ? "passed" : "failed", form: config.form, tree: plan?.tree ?? null, mode: plan?.mode ?? null, minutes, budgetMinutes: plan?.budgetMinutes ?? null, jobs: rows, problems });

if (!passed) {
  for (const problem of problems) console.log(`::error::${problem}`);
  process.exit(1);
}
if (options.evidence) {
  const ran = rows.filter((row) => row.planned === "run" && row.result === "success").map((row) => row.job);
  writeFileSync(options.evidence, `${JSON.stringify({ tree: plan.tree, head: plan.head, run: process.env.GITHUB_RUN_ID ?? null, passed: ran })}\n`);
  writeOutput({ evidence: `${EVIDENCE_PREFIX}${plan.tree}` });
}
