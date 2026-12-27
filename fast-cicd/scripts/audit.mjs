#!/usr/bin/env node
// Reads a workflow file and reports where it can end green wrongly, or lacks what a pipeline must have.
//
//   node audit.mjs <workflow.yml>... [--config .github/fast-cicd.json] [--gate gate] [--plan-job plan] [--json]
//   --gate none   for a release or deploy workflow, which is no status check: the gate rules are left out
//
// It reads the file line by line and knows the usual block layout of a workflow; it is no YAML
// parser. What it cannot read it reports as a finding instead of passing it. Exit code 1 when an
// error is found, 0 otherwise; warnings never change the exit code.
//
// Errors (each one is a way to a wrong green, or a missing must-have):
//   paths-filter       `paths` / `paths-ignore` on push or pull_request: the whole workflow is skipped,
//                      secret scan included, and a required check stays pending
//   no-permissions     no top-level `permissions`, or a write-all token
//   no-timeout         a job without `timeout-minutes` (the default is 360 minutes)
//   unpinned-action    `uses:` without a full commit id
//   no-gate            no gate job, or it lacks `if: always()`
//   gate-needs         a job the gate does not wait for
//   job-not-planned    a job of the configuration without an `if` that follows the plan
//   continue-on-error  at job level: the job fails and its result reads success
//   no-secret-scan     no step runs `scan.mjs secrets`, or something can skip it or soften its result
//   hidden-failure     in the workflow the configuration names: a step whose command can fail while the
//                      step passes (a pipe, `||`, `;`, several lines, another shell in between)
//   self-hosted-pr     pull-request code on a self-hosted runner, unless the configuration says the
//                      repository is private and, in a run, GitHub's event does not say otherwise
//   concurrency        `queue: max` together with `cancel-in-progress: true` (a validation error)
// Warnings: no-schedule (no full run on a timer), no-concurrency, pull_request_target,
//   persist-credentials (checkout leaves the token in the work tree), bind-mount.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_CONFIG, Problem, die, hidesFailure, loadConfig, machineLine, parseArgs } from "./lib.mjs";

const { options, rest } = parseArgs(process.argv.slice(2), ["config", "gate", "plan-job"], ["json"]);
if (rest.length === 0) die("usage: audit.mjs <workflow.yml>... ; see the first lines of the file");
const gateName = options.gate ?? "gate";
const planName = options["plan-job"] ?? "plan";

let config = null;
const configPath = options.config ?? DEFAULT_CONFIG;
if (options.config || existsSync(configPath)) {
  try {
    config = loadConfig(configPath);
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    die(error.message);
  }
}

// "private": true is a claim. In a run, GitHub's own event says whether it still holds.
let isPublic = false;
if (process.env.GITHUB_EVENT_PATH) {
  try {
    isPublic = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")).repository?.private === false;
  } catch (error) {
    die(`cannot read the event of this run: ${error.message}`);
  }
}

/** Lines as { indent, text, number }, without comments and blank lines. */
function readLines(path) {
  const lines = [];
  for (const [index, raw] of readFileSync(path, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).entries()) {
    if (/^\s*#/.test(raw) || raw.trim() === "") continue;
    if (raw.includes("\t")) lines.push({ indent: -1, text: raw.trim(), number: index + 1 });
    else lines.push({ indent: raw.length - raw.trimStart().length, text: withoutComment(raw.trim()), number: index + 1 });
  }
  // A list in brackets may go on over several lines: join them.
  for (let i = 0; i < lines.length; i += 1) {
    while (/:\s*\[[^\]]*$/.test(lines[i].text) && i + 1 < lines.length) lines[i].text += ` ${lines.splice(i + 1, 1)[0].text}`;
  }
  // Lines of a block scalar (`run: |`, `script: >-`) are text, not YAML.
  let scalar = null;
  for (const line of lines) {
    if (scalar !== null && line.indent > scalar) line.scalar = true;
    else scalar = /:\s*[|>][-+0-9]*$/.test(line.text) ? line.indent : null;
  }
  return lines;
}

/** Cuts a trailing comment: a "#" after white space that is not inside quotes. */
function withoutComment(text) {
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || (char === "'" && !/[A-Za-z0-9]/.test(text[i - 1] ?? ""))) quote = char;
    else if (char === "#" && (i === 0 || /\s/.test(text[i - 1]))) return text.slice(0, i).trimEnd();
  }
  return text;
}

const unquote = (value) => String(value).trim().replace(/^(['"])(.*)\1$/, "$2");
/** A condition without the expression braces and without white space. */
const bare = (text) => unquote(text).replace(/^\$\{\{([\s\S]*)\}\}$/, "$1").replace(/\s+/g, "");

/** The lines below `lines[start]` that are indented deeper. */
function blockOf(lines, start) {
  const block = [];
  for (let i = start + 1; i < lines.length && lines[i].indent > lines[start].indent; i += 1) block.push(lines[i]);
  return block;
}

const keyOf = (line) => /^(?:"([^"]+)"|'([^']+)'|([^\s:'"][^:]*?))\s*:(?:\s+(.*)|$)/.exec(line.text);

/** Direct children of a block as { key, value, line, block }. */
function childrenOf(block) {
  if (block.length === 0) return [];
  const indent = Math.min(...block.map((line) => line.indent));
  const children = [];
  for (let index = 0; index < block.length; index += 1) {
    const line = block[index];
    const match = line.indent === indent && !line.text.startsWith("- ") ? keyOf(line) : null;
    if (!match) continue;
    // YAML also allows the items of a list at the indentation of their key.
    const own = [];
    for (let next = index + 1; next < block.length && (block[next].indent > indent || (block[next].indent === indent && block[next].text.startsWith("- "))); next += 1) own.push(block[next]);
    children.push({ key: match[1] ?? match[2] ?? match[3], value: (match[4] ?? "").trim(), line, block: own });
  }
  return children;
}

function listValue(entry) {
  if (!entry) return [];
  if (entry.value.startsWith("[")) return entry.value.replace(/[[\]]/g, "").split(",").map((item) => item.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
  if (entry.value) return [unquote(entry.value)];
  return entry.block.filter((line) => line.text.startsWith("- ")).map((line) => unquote(line.text.slice(2)));
}

function audit(path) {
  const findings = [];
  const add = (level, rule, line, message) => findings.push({ level, rule, file: path, line, message });
  let lines;
  try {
    lines = readLines(path);
  } catch (error) {
    add("error", "unreadable", 0, `cannot read the file: ${error.message}`);
    return findings;
  }
  if (lines.some((line) => line.indent < 0)) add("error", "unreadable", lines.find((line) => line.indent < 0).number, "tab characters in the indentation; the audit cannot read this file");
  // A mapping written in braces on one line hides its keys from a reader that goes line by line.
  for (const line of lines) {
    if (line.scalar) continue;
    const plain = line.text.replace(/\$\{\{[\s\S]*?\}\}/g, "").replace(/"[^"]*"|'[^']*'/g, "");
    if (/(^|:\s|-\s|\[\s*)\{/.test(plain) && !/^(?:-\s+)?run\s*:/.test(line.text)) add("error", "unreadable", line.number, "a mapping in braces on one line; the audit cannot read it. Write it as a block.");
  }
  const top = childrenOf(lines.filter((line) => line.indent >= 0));
  const get = (list, key) => list.find((entry) => entry.key === key);

  // --- triggers
  const on = get(top, "on") ?? get(top, "true");
  const events = on ? (on.value || on.block[0]?.text.startsWith("- ") ? listValue(on) : childrenOf(on.block).map((entry) => entry.key)) : [];
  if (!on) add("error", "unreadable", 0, "no `on:` found");
  for (const event of on ? childrenOf(on.block) : []) {
    if (!["push", "pull_request", "pull_request_target"].includes(event.key)) continue;
    for (const filter of childrenOf(event.block)) {
      if (["paths", "paths-ignore"].includes(filter.key)) add("error", "paths-filter", filter.line.number, `\`${filter.key}\` on ${event.key} skips the whole workflow, the secret scan with it, and leaves a required check pending. Let the workflow start and let the plan decide per job.`);
    }
  }
  if (events.includes("pull_request_target")) add("warning", "pull_request_target", on.line.number, "pull_request_target runs with the rights of the base repository; never check out or run the code of the pull request in it");
  if (!events.includes("schedule")) add("warning", "no-schedule", on?.line.number ?? 0, "no `schedule`: without a full run on a timer (at least weekly) a gap in the lanes stays invisible");

  // --- token
  const permissions = get(top, "permissions");
  if (!permissions) add("error", "no-permissions", 0, "no top-level `permissions`: the token gets the repository default. Start from `contents: read` and add per job.");
  else if (unquote(permissions.value) === "write-all") add("error", "no-permissions", permissions.line.number, "`permissions: write-all` gives every job a token that can write everything");

  // --- concurrency
  const groups = lines.filter((line) => /^concurrency\s*:/.test(line.text));
  if (groups.length === 0) add("warning", "no-concurrency", 0, "no `concurrency`: superseded runs of one branch keep running and hold the runners");
  for (const group of groups) {
    const block = blockOf(lines, lines.indexOf(group)).map((line) => line.text);
    if (block.some((text) => /^['"]?queue['"]?\s*:\s*['"]?max/.test(text)) && block.some((text) => /^['"]?cancel-in-progress['"]?\s*:\s*['"]?true/.test(text))) {
      add("error", "concurrency", group.number, "`queue: max` together with `cancel-in-progress: true` is a validation error");
    }
  }

  // --- actions and steps
  for (const line of lines) {
    const uses = line.scalar ? null : /^(?:-\s+)?['"]?uses['"]?\s*:\s*['"]?([^'"\s]+)/.exec(line.text);
    if (uses) {
      const ref = uses[1];
      const pinned = ref.startsWith("./") || /@[0-9a-f]{40}$/.test(ref) || /^docker:\/\/.+@sha256:[0-9a-f]{64}$/.test(ref);
      if (!pinned) add("error", "unpinned-action", line.number, `${ref} is not pinned to a full commit id; a tag can be moved to other code`);
    }
    if (/\bdocker\s+(run|compose)\b.*\s(-v|--volume|--mount)[\s=]/.test(line.text)) add("warning", "bind-mount", line.number, "a bind mount into a container: on Windows and macOS this is slow, and tools that find nothing through it still exit 0. Stream the files in (scan.mjs).");
  }

  // --- jobs
  const jobsEntry = get(top, "jobs");
  const jobs = jobsEntry ? childrenOf(jobsEntry.block) : [];
  if (jobs.length === 0) {
    add("error", "unreadable", jobsEntry?.line.number ?? 0, "no jobs found");
    return findings;
  }
  const names = jobs.map((job) => job.key);
  for (const job of jobs) {
    const keys = childrenOf(job.block);
    const reusable = Boolean(get(keys, "uses"));
    const own = get(keys, "permissions");
    if (own && unquote(own.value) === "write-all") add("error", "no-permissions", own.line.number, `job ${job.key}: \`permissions: write-all\` gives it a token that can write everything`);
    if (!reusable && !get(keys, "timeout-minutes")) add("error", "no-timeout", job.line.number, `job ${job.key} has no \`timeout-minutes\`; a hanging job holds its runner for up to 360 minutes`);
    const soft = get(keys, "continue-on-error");
    if (soft && !/^['"]?false['"]?$/.test(soft.value)) add("error", "continue-on-error", soft.line.number, `job ${job.key}: with \`continue-on-error\` a failed job lets the run pass and reads as success for the jobs that need it. Use it on a step that only reports, or move the job out of the gate.`);
    const runsOn = get(keys, "runs-on");
    const selfHosted = runsOn && /self-hosted/.test(runsOn.value + runsOn.block.map((line) => line.text).join(" "));
    // A pull request brings its own workflow file, so nothing written in a workflow protects the
    // machine. Only the settings of the repository do.
    if (selfHosted && events.some((event) => event.startsWith("pull_request")) && (!config?.private || isPublic)) add("error", "self-hosted-pr", runsOn.line.number, `job ${job.key} runs pull-request code on a self-hosted runner. Never for a public repository: code from a fork would run on that machine. For a private repository state "private": true in the configuration, and protect the runner in the settings: Actions > General > "Fork pull request workflows" off, "Require approval for all external contributors", and a runner group limited to this repository.`);
    for (const [index, line] of job.block.entries()) {
      if (!/^(?:-\s+)?['"]?uses['"]?\s*:\s*['"]?actions\/checkout@/.test(line.text)) continue;
      // The step: from its "- " line to the next line that is not indented deeper than that.
      let first = index;
      while (first > 0 && !(job.block[first].text.startsWith("- ") && job.block[first].indent <= line.indent)) first -= 1;
      let last = first + 1;
      while (last < job.block.length && job.block[last].indent > job.block[first].indent) last += 1;
      const step = job.block.slice(first, last).map((other) => other.text);
      if (!step.some((text) => /^persist-credentials\s*:\s*['"]?false/.test(text))) add("warning", "persist-credentials", line.number, `job ${job.key}: checkout without \`persist-credentials: false\` leaves the token in the work tree for every later step`);
    }
  }

  // --- the secret scan and the gate command, in the workflow the configuration names
  const own = config && gateName !== "none" && (options.config || config.workflow === path.replaceAll("\\", "/").split("/").pop());
  if (own) {
    const all = jobs.flatMap((job) => stepsOf(job));
    const scans = all.filter((step) => mentions(step, /\bscan\.mjs['"]?\s+secrets\b/));
    if (scans.length === 0) add("error", "no-secret-scan", jobsEntry.line.number, "no step runs `scan.mjs secrets`: every run must scan every new commit for secrets");
    for (const job of jobs) {
      const condition = childrenOf(job.block).find((child) => child.key === "if");
      if (condition && job.key !== gateName && stepsOf(job).some((step) => scans.includes(step))) add("error", "no-secret-scan", condition.line.number, `job ${job.key} holds the secret scan and has an \`if\`: the scan must run on every run`);
    }
    for (const name of config.form === "steps" ? [] : config.always) {
      const job = jobs.find((entry) => entry.key === name);
      if (!job) add("error", "gate-needs", jobsEntry.line.number, `the configuration requires job ${name} in every run; the workflow has none`);
      else if (childrenOf(job.block).some((child) => child.key === "if")) add("error", "gate-needs", job.line.number, `job ${name} is required in every run and must have no \`if\``);
    }
    for (const step of scans) {
      if (!runsKit(step, "scan", " secrets", "range") || reportsOnly(step)) add("error", "no-secret-scan", step.line.number, "the secret scan must decide: its `run` is exactly `node <folder>/scan.mjs secrets` with its options (not --range), on one line, without `continue-on-error`");
      const from = /^(steps|needs)\.([\w-]+)\.outputs\.range\|\|'--all'$/.exec(bare(step.env.FAST_CICD_RANGE ?? ""));
      const plans = (job, id) => job !== undefined && stepsOf(job).some((other) => other.id === id && runsKit(other, "plan", "", "config"));
      const planJob = jobs.find((job) => job.key === planName);
      const handedOn = /^steps\.([\w-]+)\.outputs\.range$/.exec(bare(childrenOf(planJob ? get(childrenOf(planJob.block), "outputs")?.block ?? [] : []).find((child) => child.key === "range")?.value ?? ""));
      const planned = from?.[1] === "needs" ? from[2] === planName && plans(planJob, handedOn?.[1]) : plans(jobs.find((job) => stepsOf(job).includes(step)), from?.[2]);
      if (!planned) add("error", "no-secret-scan", step.line.number, "the secret scan must get its range from the step that runs `plan.mjs`: `FAST_CICD_RANGE: ${{ steps.plan.outputs.range || '--all' }}` in the env of the step. Any other range can be empty and still end clean.");
      if (step.condition !== null && bare(step.condition) !== "!cancelled()" && bare(step.condition) !== "always()") add("error", "no-secret-scan", step.line.number, "the secret scan runs on every run: its only condition may be `!cancelled()`");
    }
    const gates = all.filter((step) => mentions(step, /\bgate\.mjs\b/));
    if (config.form !== "steps") {
      const inGate = jobs.find((job) => job.key === gateName);
      const step = inGate ? stepsOf(inGate).find((entry) => gates.includes(entry)) : null;
      if (inGate && !step) add("error", "no-gate", inGate.line.number, `job ${gateName} runs no gate.mjs: nothing judges the results`);
      else if (step && !/NEEDS\s*:\s*\$\{\{\s*toJSON\(needs\)\s*\}\}/.test(step.text)) add("error", "no-gate", step.line.number, "the gate step must get `NEEDS: ${{ toJSON(needs) }}` in its env");
      if (step && step.condition !== null) add("error", "no-gate", step.line.number, "the gate step must have no condition of its own");
    }
    for (const step of gates) if (!runsKit(step, "gate", "", "config") || reportsOnly(step)) add("error", "no-gate", step.line.number, "the gate must decide: its `run` is exactly `node <folder>/gate.mjs` with its options (not --config), on one line, without `continue-on-error`");

    // Every other step whose result counts. A step that says `continue-on-error` reports only, and
    // everybody can see it; a step that hides its failure in the command looks like a check.
    const behindGate = new Set(config.form === "steps" ? jobs.flatMap((job) => stepsOf(job).slice(stepsOf(job).findIndex((step) => gates.includes(step)) + 1)) : []);
    for (const step of all) {
      if (scans.includes(step) || gates.includes(step) || behindGate.has(step)) continue;
      const kit = mentions(step, KIT);
      if (kit && reportsOnly(step)) add("error", "hidden-failure", step.line.number, "a step that runs the kit must decide: no `continue-on-error`");
      // In the one-job form the gate reads the outcome, which `continue-on-error` does not change.
      if (reportsOnly(step) && config.form !== "steps") continue;
      const why = softness(step);
      if (mentions(step, /\btasks\.mjs\b.*--["'\\^`]*l["'\\^`]*i["'\\^`]*s["'\\^`]*t\b/)) add("error", "hidden-failure", step.line.number, "`tasks.mjs --list` only prints the tasks and runs none of them");
      if (why) add("error", "hidden-failure", step.line.number, `this step ${why}. Write one line, programs joined with \`&&\`; longer logic goes into a script file or into the tasks of tasks.mjs`);
      if (kit && config.form !== "steps" && step.condition !== null && !["!cancelled()", "always()", "success()"].includes(bare(step.condition))) add("error", "hidden-failure", step.line.number, "a step that runs the kit has a condition of its own: skipped, it would look like a pass. The plan decides per job.");
    }
    // `shell: bash -c "{0} || true"` would undo all of the above in one place.
    for (const line of lines) {
      const shell = line.scalar ? null : /^(?:-\s+)?['"]?shell['"]?\s*:\s*(.+)$/.exec(line.text);
      if (shell && !/^(bash|sh|pwsh|powershell|cmd)$/.test(unquote(shell[1]))) add("error", "hidden-failure", line.number, "`shell` with a command of its own decides what a failure is; use bash, sh, pwsh, powershell or cmd");
    }
  }

  // --- the one-job form: the gate is the last judged step, and every part is a step that follows the plan
  if (config?.form === "steps" && (options.config || config.workflow === path.replaceAll("\\", "/").split("/").pop()) && gateName !== "none") {
    auditSteps(jobs, jobsEntry, add);
    return findings;
  }

  // --- the gate
  const gate = jobs.find((job) => job.key === gateName);
  if (gateName === "none") {
    // A release or deploy workflow is no status check: its last job simply needs the ones before.
  } else if (!gate) add("error", "no-gate", jobsEntry.line.number, `no job named ${gateName}: one job must wait for all others, always run, and judge each result`);
  else {
    const keys = childrenOf(gate.block);
    const condition = get(keys, "if");
    const text = condition ? `${condition.value.replace(/^[>|][-+]?$/, "")} ${condition.block.map((line) => line.text).join(" ")}`.trim() : "";
    if (bare(text) !== "always()") add("error", "no-gate", (condition ?? gate).line.number, `the gate must have exactly \`if: always()\`; otherwise it is skipped when a job fails, and a skipped job reports success to a required check`);
    const waits = listValue(get(keys, "needs"));
    for (const name of names) {
      if (name === gateName || waits.includes(name)) continue;
      const needsGate = listValue(get(childrenOf(jobs.find((job) => job.key === name).block), "needs")).includes(gateName);
      if (!needsGate) add("error", "gate-needs", gate.line.number, `the gate does not wait for job ${name}; its failure would not turn the gate red`);
    }
  }

  // --- jobs of the configuration follow the plan
  if (config && config.workflow === path.replaceAll("\\", "/").split("/").pop()) {
    for (const name of Object.keys(config.jobs)) {
      const job = jobs.find((entry) => entry.key === name);
      if (!job) {
        add("error", "job-not-planned", jobsEntry.line.number, `the configuration names job ${name}, the workflow has none`);
        continue;
      }
      const keys = childrenOf(job.block);
      const condition = get(keys, "if");
      const text = condition ? `${condition.value.replace(/^[>|][-+]?$/, "")} ${condition.block.map((line) => line.text).join(" ")}`.trim() : "";
      // Exactly this condition. Anything added to it lets the job run without the plan or be skipped
      // against it, and the gate would then be red for a reason nobody sees in the file.
      const follows = bare(text) === `contains(needs.${planName}.outputs.run,',${name},')`;
      if (!follows || !listValue(get(keys, "needs")).includes(planName)) add("error", "job-not-planned", (condition ?? job).line.number, `job ${name} must need ${planName} and carry exactly \`if: contains(needs.${planName}.outputs.run, ',${name},')\``);
    }
    if (!jobs.some((job) => job.key === planName)) add("error", "job-not-planned", jobsEntry.line.number, `no job named ${planName}`);
  }
  return findings;
}

/** Why a step can pass although its command failed, or null. */
function softness(step) {
  if (step.commands === null) return null;
  return hidesFailure(step.commands.join("\n").replace(/\$\{\{[\s\S]*?\}\}/g, "X"));
}

/** `node <path>/<script> <words> --option value ...` and nothing else, or a command that hides nothing. */
const runsKit = (step, script, words, banned) => step.commands?.length === 1 && !new RegExp(` --${banned}\\b`).test(step.commands[0]) && new RegExp(`^node (?:[\\w./-]+/)?${script}\\.mjs${words}(?: --[\\w-]+(?:[ =](?!-)[\\w./:@,=-]+)?)*$`).test(step.commands[0]);
const mentions = (step, pattern) => step.commands !== null && pattern.test(step.commands.join("\n"));
const reportsOnly = (step) => /(^|\n)(- )?['"]?continue-on-error['"]?\s*:\s*(?!['"]?false\b)/.test(step.text);
const KIT = /\b(plan|gate|tasks|shards|checkout|audit)\.mjs\b|\bscan\.mjs['"]?\s+(?!cleanup)/;

/** The steps of a job as { commands, env, line, id, name, condition, text }. */
const stepCache = new Map();
function stepsOf(job) {
  if (!stepCache.has(job)) stepCache.set(job, readSteps(job));
  return stepCache.get(job);
}
function readSteps(job) {
  const entry = childrenOf(job.block).find((child) => child.key === "steps");
  if (!entry || entry.block.length === 0) return [];
  const indent = Math.min(...entry.block.map((line) => line.indent));
  const steps = [];
  for (const line of entry.block) {
    if (line.indent === indent && line.text.startsWith("- ")) steps.push([]);
    steps.at(-1)?.push(line);
  }
  return steps.map((lines) => {
    // The first key sits behind the "- "; lift it to the indentation of its siblings.
    const shift = lines[0].text.length - lines[0].text.slice(2).trimStart().length;
    const keys = childrenOf([{ ...lines[0], indent: lines[0].indent + shift, text: lines[0].text.slice(shift) }, ...lines.slice(1)]);
    const value = (key) => {
      const found = keys.find((child) => child.key === key);
      return found ? `${found.value.replace(/^[>|][-+]?$/, "")} ${found.block.map((other) => other.text).join(" ")}`.trim() : null;
    };
    const run = keys.find((child) => child.key === "run");
    // One entry per physical line: a command that goes on over lines is not guessed at.
    const commands = run ? (/^[>|][-+0-9]*$/.test(run.value) ? [] : [unquote(run.value)]).concat(run.block.map((other) => other.text)) : null;
    const env = Object.fromEntries(childrenOf(keys.find((child) => child.key === "env")?.block ?? []).map((entry) => [entry.key, entry.value]));
    return { commands, env, line: lines[0], id: value("id") === null ? null : unquote(value("id")), name: value("name") === null ? null : unquote(value("name")), condition: value("if"), text: lines.map((other) => other.text).join("\n") };
  });
}

const MUST_STEPS = [
  ["head", /^node -e "[^"]*'rev-parse','HEAD'[^"]*GITHUB_SHA[^"]*process\.exit\(1\)\}"$/, "proof that the commit of this run is checked out"],
  ["clean", /^git clean -ffdx(?: -e \/?\w[\w./-]*)*$/, "old output cannot pass as new"],
  ["audit", /^node [\w./-]*audit\.mjs \.github\/workflows\/[\w.-]+\.ya?ml(?: --(?:gate|plan-job) (?!none\b)[\w./-]+)*(?: && node [\w./-]*plan\.mjs check)?$/, "the audit of this very file"],
  ["kit", /^node -e "[^"]*'status','--porcelain','--ignored'[^"]*GITHUB_SHA[^"]*process\.exit\(1\)\}"$/, "proof that no step changed the pipeline's own files"],
];

/** Everything the tasks of these steps write, from the task files they use. */
function taskOutputs(steps) {
  const files = steps.filter((step) => mentions(step, /\btasks\.mjs\b/)).map((step) => /--config[ =]['"]?([^\s'"]+)/.exec(step.commands.join(" "))?.[1] ?? join(dirname(configPath), "fast-cicd.tasks.json"));
  return [...new Set(files)].filter((path) => existsSync(path)).flatMap((path) => {
    try {
      return JSON.parse(readFileSync(path, "utf8")).tasks.flatMap((task) => task.writes ?? []).map((name) => name.replace(/^\.\//, "").replace(/\/+$/, ""));
    } catch (error) {
      return die(`cannot read the tasks in ${path}: ${error.message}`);
    }
  });
}

function auditSteps(jobs, jobsEntry, add) {
  const holder = jobs.find((job) => stepsOf(job).some((step) => mentions(step, /\bgate\.mjs\b/)));
  if (!holder) {
    add("error", "no-gate", jobsEntry.line.number, "form \"steps\": no step runs gate.mjs; the last step must judge every step against the plan");
    return;
  }
  for (const job of jobs) if (job !== holder) add("error", "gate-needs", job.line.number, `form "steps": job ${job.key} stands beside the job with the gate step, which cannot see its result. Make it steps of ${holder.key}, or use the form "jobs".`);
  // A job that is skipped reports success to a required check, so this job may have no condition.
  const jobIf = childrenOf(holder.block).find((child) => child.key === "if");
  if (jobIf) add("error", "no-gate", jobIf.line.number, `form "steps": job ${holder.key} must have no \`if\`; a skipped job reports success to a required check`);
  const steps = stepsOf(holder);
  const gateAt = steps.findIndex((step) => mentions(step, /\bgate\.mjs\b/));
  const gate = steps[gateAt];
  if (gate.condition === null || bare(gate.condition) !== "always()") add("error", "no-gate", gate.line.number, "the gate step must have exactly `if: always()`; otherwise it is skipped when a step before it fails, and the job result alone would have to carry everything");
  if (!/STEPS\s*:\s*\$\{\{\s*toJSON\(steps\)\s*\}\}/.test(gate.text)) add("error", "no-gate", gate.line.number, "the gate step must get `STEPS: ${{ toJSON(steps) }}` in its env");
  // The gate sees a step only through its id. Without one a step could be deleted or switched off unseen.
  for (const step of steps.slice(0, gateAt)) {
    if (!step.id && !/(^|\n)(- )?['"]?uses['"]?\s*:\s*['"]?actions\/checkout@/.test(step.text)) add("error", "gate-needs", step.line.number, `a step before the gate has no \`id\`; the gate cannot see it. Give it an id, or move it behind the gate if its result does not count.`);
  }
  const parts = new Set(Object.entries(config.jobs).flatMap(([name, job]) => (job.parts.length > 0 ? job.parts.map((part) => `${name}__${part}`) : [name])));
  for (const step of steps.slice(0, gateAt)) {
    if (!step.id || step.id === planName || parts.has(step.id)) continue;
    // Everything else with an id always runs and must succeed, so nothing may switch it off.
    if (step.condition !== null && bare(step.condition) !== "!cancelled()") add("error", "gate-needs", step.line.number, `step ${step.id} always runs: its only condition may be \`!cancelled()\``);
    if (reportsOnly(step)) add("error", "continue-on-error", step.line.number, `step ${step.id}: with \`continue-on-error\` its failure would be easy to overlook; the gate reads the outcome, keep the file honest`);
  }
  for (const name of config.always) if (!steps.slice(0, gateAt).some((step) => step.id === name)) add("error", "gate-needs", holder.line.number, `the configuration requires the step ${name} in every run; no step before the gate has that id`);
  // The steps this form cannot do without. Each is required by name and recognised by what it runs,
  // so neither deleting one nor emptying it goes unnoticed.
  for (const [name, command, why] of MUST_STEPS) {
    const step = steps.slice(0, gateAt).find((entry) => entry.id === name);
    if (!config.always.includes(name)) add("error", "gate-needs", holder.line.number, `form "steps": "always" in the configuration must list ${name} (${why})`);
    else if (step && !(step.commands?.length === 1 && command.test(step.commands[0]) && (name !== "audit" || step.commands[0].split(" ")[2].split("/").pop() === config.workflow))) add("error", "gate-needs", step.line.number, `step ${name} no longer does its work (${why}); take its \`run\` from templates/ci-single-runner.yml`);
  }
  // What the clean step keeps must not be what a task builds: old output would pass as new.
  const kept = [...(steps.find((step) => step.id === "clean")?.commands?.[0] ?? "").matchAll(/ -e (\S+)/g)].map((match) => match[1].replace(/\/$/, ""));
  for (const output of kept.length > 0 ? taskOutputs(steps) : []) {
    const pattern = kept.find((entry) => (entry.includes("/") ? [`${output}/`.startsWith(`${entry.replace(/^\//, "")}/`), entry.replace(/^\//, "").startsWith(`${output}/`)].includes(true) : output.split("/").includes(entry)));
    if (pattern) add("error", "gate-needs", steps.find((step) => step.id === "clean").line.number, `the clean step keeps ${pattern}, which holds ${output}, the output of a task: old output could pass as new`);
  }
  for (const step of steps.slice(0, gateAt)) if (mentions(step, /\bscan\.mjs['"]?\s+secrets\b/) && !config.always.includes(step.id)) add("error", "no-secret-scan", step.line.number, `the id of the secret scan step must be listed under "always" in the configuration, so that the gate requires it`);
  if (!steps.slice(0, gateAt).some((step) => step.id === planName)) add("error", "job-not-planned", holder.line.number, `no step with the id ${planName} before the gate step`);
  for (const name of Object.keys(config.jobs)) {
    const wanted = config.jobs[name].parts.length > 0 ? config.jobs[name].parts.map((part) => `${name}__${part}`) : [name];
    const own = steps.filter((step) => step.id === name || step.id?.startsWith(`${name}__`));
    for (const id of wanted) if (!own.some((step) => step.id === id)) add("error", "job-not-planned", holder.line.number, `the configuration names ${id}; no step has that id`);
    for (const step of own) if (!wanted.includes(step.id)) add("error", "job-not-planned", step.line.number, `step ${step.id} is not listed in the configuration (parts of ${name}: ${wanted.join(", ")})`);
    for (const step of own) {
      // Not cancelled, and selected by the plan: a failure of an earlier step must not hide this result.
      if (step.condition === null || bare(step.condition) !== `!cancelled()&&contains(steps.${planName}.outputs.run,',${name},')`) add("error", "job-not-planned", step.line.number, `step ${step.id} must carry exactly \`if: \${{ !cancelled() && contains(steps.${planName}.outputs.run, ',${name},') }}\``);
      // The passed tree is confirmed from the API, which knows a step by its name only.
      if (step.name !== name && !step.name?.startsWith(`${name}: `)) add("error", "job-not-planned", step.line.number, `step ${step.id} must have the name "${name}" or "${name}: ..."; the reuse of a passed tree reads step names from the API`);
      if (steps.indexOf(step) > gateAt) add("error", "gate-needs", step.line.number, `step ${step.id} comes after the gate step, which cannot judge it`);
    }
  }
}

const findings = rest.flatMap((path) => audit(path));
const errors = findings.filter((finding) => finding.level === "error");
if (options.json) console.log(JSON.stringify(findings, null, 1));
else {
  for (const finding of findings) console.log(`${finding.file}:${finding.line}: ${finding.level} ${finding.rule}: ${finding.message}`);
  console.log(`${rest.length} file(s): ${errors.length} error(s), ${findings.length - errors.length} warning(s)`);
}
machineLine("AUDIT", { ok: errors.length === 0, errors: errors.length, warnings: findings.length - errors.length, rules: [...new Set(findings.map((finding) => finding.rule))] });
process.exit(errors.length === 0 ? 0 : 1);
