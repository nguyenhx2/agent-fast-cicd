// Shared helpers of the fast-cicd kit. No dependencies; Node 20 or newer.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

export const DEFAULT_CONFIG = ".github/fast-cicd.json";
/** The gate uploads an artifact with this name plus the tree hash; the plan looks it up by exact name. */
export const EVIDENCE_PREFIX = "fast-cicd-passed-";

export class Problem extends Error {}

/** Stops with a message and exit code 2: wrong use or a broken configuration, never a test result. */
export function die(message) {
  console.error(`fast-cicd: ${message}`);
  process.exit(2);
}

export function git(args, options = {}) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"], ...options });
}

export function tryGit(args, options = {}) {
  try {
    return git(args, options);
  } catch {
    return null;
  }
}

/** NUL-separated git output as a list, so quoted and non-ASCII names arrive unchanged. */
export function gitList(args, options = {}) {
  return git(args, options).split("\0").filter(Boolean);
}

export function isCommit(sha, options = {}) {
  return /^[0-9a-f]{40}$/.test(sha ?? "") && !/^0+$/.test(sha) && tryGit(["cat-file", "-e", `${sha}^{commit}`], options) !== null;
}

export function isAncestor(older, newer, options = {}) {
  return tryGit(["merge-base", "--is-ancestor", older, newer], options) !== null;
}

/**
 * Glob over repository paths with "/" as separator.
 *   *   anything inside one path segment      ?   one character of a segment
 *   **  whole segments: "a/**" is everything under a, "**\/x" is x at any depth
 * A pattern is matched against the whole path: "*.md" is a Markdown file in the root only.
 */
export function globToRegExp(glob) {
  if (typeof glob !== "string" || glob === "" || glob.startsWith("/") || glob.includes("\\")) {
    throw new Problem(`bad pattern ${JSON.stringify(glob)}: use a path relative to the repository root with "/"`);
  }
  let source = "^";
  for (let i = 0; i < glob.length; ) {
    const char = glob[i];
    if (char === "*" && glob[i + 1] === "*") {
      const wholeSegment = (i === 0 || glob[i - 1] === "/") && (i + 2 === glob.length || glob[i + 2] === "/");
      if (!wholeSegment) throw new Problem(`bad pattern ${JSON.stringify(glob)}: "**" must be a whole path segment`);
      if (i + 2 === glob.length) {
        source += ".*";
        i += 2;
      } else {
        source += "(?:.*/)?";
        i += 3;
      }
    } else if (char === "*") {
      source += "[^/]*";
      i += 1;
    } else if (char === "?") {
      source += "[^/]";
      i += 1;
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  return new RegExp(`${source}$`);
}

/** True when the pattern names file types or single files, never a whole folder. */
export function namesFilesOnly(glob) {
  const last = glob.split("/").pop();
  return /^\*\.[A-Za-z0-9]+$/.test(last) || (last !== "" && !/[*?]/.test(last));
}

const JOB_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * Reads and checks the lane configuration. Every problem is reported at once.
 * Shape: { workflow, defaultBranch, form?, budgetMinutes?, jobs: { name: { fullOnly?, inputs? } }, lanes: [ { name, match, jobs } ] }
 * form is "jobs" (default: one job of the workflow per name) or "steps" (one job, and every name is a
 * step or a group of steps in it; for a single self-hosted runner).
 * budgetMinutes is a target for the wait on a pull request; the gate prints the real time beside it.
 */
export function loadConfig(path = DEFAULT_CONFIG) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Problem(`cannot read ${path}: ${error.message}`);
  }
  const problems = [];
  for (const key of Object.keys(raw ?? {})) if (!["workflow", "defaultBranch", "form", "private", "always", "budgetMinutes", "jobs", "lanes"].includes(key)) problems.push(`unknown key ${JSON.stringify(key)}`);
  const config = { path, workflow: raw.workflow, defaultBranch: raw.defaultBranch ?? "main", form: raw.form ?? "jobs", private: raw.private === true, always: [], budgetMinutes: raw.budgetMinutes ?? null, jobs: {}, lanes: [] };
  if (raw.private !== undefined && typeof raw.private !== "boolean") problems.push(`"private" must be true or false`);
  // Jobs (or, in the form "steps", steps) that every run must show with success: the secret scan, the proof of the commit.
  if (raw.always !== undefined && !Array.isArray(raw.always)) problems.push(`"always" must be a list of names`);
  for (const name of Array.isArray(raw.always) ? raw.always : []) {
    if (typeof name !== "string" || !JOB_NAME.test(name) || name.includes("__")) problems.push(`"always": ${JSON.stringify(name)} is no name`);
    else config.always.push(name);
  }
  if (!["jobs", "steps"].includes(config.form)) problems.push(`"form" must be "jobs" or "steps"`);
  if (config.budgetMinutes !== null && !(typeof config.budgetMinutes === "number" && config.budgetMinutes > 0)) problems.push(`"budgetMinutes" must be a number of minutes`);
  if (typeof raw.workflow !== "string" || !/^[\w.-]+\.ya?ml$/.test(raw.workflow)) problems.push(`"workflow" must be the file name of the workflow, for example "ci.yml"`);
  if (!raw.jobs || typeof raw.jobs !== "object" || Array.isArray(raw.jobs) || Object.keys(raw.jobs).length === 0) problems.push(`"jobs" must name at least one job`);
  for (const [name, job] of Object.entries(raw.jobs ?? {})) {
    if (!JOB_NAME.test(name)) problems.push(`job name ${JSON.stringify(name)}: use letters, digits, "-" and "_"`);
    const inputs = [];
    if (job === null || typeof job !== "object" || Array.isArray(job)) problems.push(`job ${name}: must be an object, for example {}`);
    else for (const key of Object.keys(job)) if (!["fullOnly", "inputs", "parts"].includes(key)) problems.push(`job ${name}: unknown key ${JSON.stringify(key)}`);
    if (job?.inputs !== undefined && !Array.isArray(job.inputs)) problems.push(`job ${name}: "inputs" must be a list of patterns`);
    for (const pattern of Array.isArray(job?.inputs) ? job.inputs : []) {
      try {
        inputs.push({ pattern, test: globToRegExp(pattern) });
      } catch (error) {
        problems.push(`job ${name}: ${error.message}`);
      }
    }
    // In the form "steps" a job may consist of several steps: exactly the steps <name>__<part>.
    const parts = [];
    if (job?.parts !== undefined && (!Array.isArray(job.parts) || job.parts.length === 0)) problems.push(`job ${name}: "parts" must be a list of at least one name`);
    for (const part of Array.isArray(job?.parts) ? job.parts : []) {
      if (typeof part !== "string" || !JOB_NAME.test(part) || part.includes("__") || parts.includes(part)) problems.push(`job ${name}: part ${JSON.stringify(part)} is no name, or is listed twice`);
      else parts.push(part);
    }
    if (name.includes("__")) problems.push(`job name ${JSON.stringify(name)}: "__" separates a job from its parts`);
    config.jobs[name] = { fullOnly: job?.fullOnly === true, inputs, parts };
  }
  const names = Object.keys(config.jobs);
  for (const name of config.always) if (config.jobs[name]) problems.push(`"always": ${name} is also a job the plan steers`);
  if (config.form !== "steps" && Object.values(config.jobs).some((job) => job.parts.length > 0)) problems.push(`"parts" need "form": "steps"`);
  if (!Array.isArray(raw.lanes)) problems.push(`"lanes" must be a list`);
  const seen = new Set();
  for (const [index, lane] of (Array.isArray(raw.lanes) ? raw.lanes : []).entries()) {
    const label = lane?.name ?? `#${index + 1}`;
    if (typeof lane?.name !== "string" || lane.name === "") problems.push(`lane #${index + 1} has no name`);
    if (seen.has(lane?.name)) problems.push(`lane name ${label} is used twice`);
    seen.add(lane?.name);
    const all = lane?.jobs === "all";
    if (!all && !Array.isArray(lane?.jobs)) problems.push(`lane ${label}: "jobs" must be a list of job names or "all"`);
    const jobs = all ? names : Array.isArray(lane?.jobs) ? lane.jobs : [];
    for (const job of jobs) if (!names.includes(job)) problems.push(`lane ${label}: unknown job ${JSON.stringify(job)}`);
    if (!all) for (const job of jobs) if (config.jobs[job]?.fullOnly) problems.push(`lane ${label}: ${job} runs in full runs only and cannot be selected by a lane`);
    const match = [];
    if (!Array.isArray(lane?.match) || lane.match.length === 0) problems.push(`lane ${label}: "match" must list at least one pattern`);
    for (const pattern of Array.isArray(lane?.match) ? lane.match : []) {
      try {
        match.push({ pattern, test: globToRegExp(pattern) });
        // The rule that keeps "too small to test" a list of file types and never a folder or an opinion.
        if (!all && jobs.length === 0 && !namesFilesOnly(pattern)) {
          problems.push(`lane ${label} runs nothing, so it may only name file types or single files; ${JSON.stringify(pattern)} names a folder`);
        }
      } catch (error) {
        problems.push(`lane ${label}: ${error.message}`);
      }
    }
    config.lanes.push({ name: label, match, jobs, all });
  }
  if (problems.length > 0) throw new Problem(`${path}:\n- ${problems.join("\n- ")}`);
  return config;
}

/** The first lane whose pattern matches; null for a path no lane knows. */
export function laneOf(config, file) {
  return config.lanes.find((lane) => lane.match.some((entry) => entry.test.test(file))) ?? null;
}

/**
 * Jobs for a list of changed paths. A path that no lane knows, or a lane with jobs "all", makes the
 * run a full one.
 */
export function classify(config, files) {
  const why = Object.fromEntries(Object.keys(config.jobs).map((job) => [job, []]));
  const unknown = [];
  let full = "";
  for (const file of files) {
    const lane = laneOf(config, file);
    if (!lane) {
      unknown.push(file);
      full ||= `${file} matches no lane`;
      continue;
    }
    if (lane.all) full ||= `${file} is in lane ${lane.name}, which runs everything`;
    for (const job of lane.jobs) why[job].push(`${file} (lane ${lane.name})`);
  }
  return { why, unknown, full };
}

export function shorten(list, most = 3) {
  return list.length <= most ? list.join(", ") : `${list.slice(0, most).join(", ")} and ${list.length - most} more`;
}

export function writeOutput(values) {
  if (!process.env.GITHUB_OUTPUT) return;
  appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(""));
}

export function writeSummary(markdown) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

/** One line that a program can find in a log: `FAST_CICD_<KIND> {json}`. */
export function machineLine(kind, value) {
  console.log(`FAST_CICD_${kind} ${JSON.stringify(value)}`);
}

/** Reads `--name value` and `--flag` options; everything after `--` and bare words are positionals. */
/** Options with a value, and flags without one. Anything else is refused: a misspelled option must not pass in silence. */
/**
 * Why the exit code of a command line may not be the exit code of its work, or null. One form is
 * accepted, because it means the same in every shell: one line, programs joined with `&&`. A pipe
 * hides a failure in bash without pipefail, a later line or `;` does in PowerShell and cmd, `||`
 * does everywhere. Only double quotes count as quotes (cmd knows no others), and a backslash before
 * one is read both ways, because the shells do not agree on it either.
 */
export function hidesFailure(command) {
  if (/[\n\r]/.test(command)) return "has more than one line, and in some shells only the last one counts";
  if (/\$\(|`/.test(command)) return "runs a command inside another one, whose failure is lost";
  for (const quoted of [/"[^"]*"/g, /"(?:[^"\\]|\\.)*"/g]) {
    const plain = command.replace(quoted, "Q").replace(/\d?>&\d/g, " ").replaceAll("&&", " \n ");
    const found = /\|\||[|;&]/.exec(plain);
    if (found) return `has \`${found[0]}\`, which can hide a failure`;
    if (/^\s*(!|(if|while|until|eval)\s|set\s+[-+])/m.test(plain)) return "turns or replaces the exit code of its command";
    if (/(^|[\s\\/])((ba|z|da|k)?sh(\.exe)?\s+([-+]\S+\s+([a-z]+\s+)?)*-[a-z]*c|(pwsh|powershell)(\.exe)?\s.*-c(ommand)?|cmd(\.exe)?\s+(\/\w\s+)*\/c)(\s|$)/im.test(plain)) return "hands a text to another shell, where nobody checks it; put it into a script file";
  }
  return null;
}

/** Prints the comment at the top of the script. Exit code 2, so that a step with --help is never green. */
function help() {
  const lines = readFileSync(process.argv[1], "utf8").split(/\r?\n/).filter((line, index) => index > 0 || !line.startsWith("#!"));
  const end = lines.findIndex((line) => !line.startsWith("//"));
  console.log(lines.slice(0, end).map((line) => line.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(2);
}

export function parseArgs(argv, valued = [], flags = []) {
  const options = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--help" || arg === "-h") help();
    if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split(/=(.*)/s, 2);
      if (valued.includes(name)) {
        const value = inline ?? argv[(i += 1)];
        if (value === undefined) die(`--${name} needs a value`);
        options[name] = options[name] === undefined ? value : [].concat(options[name], value);
      } else if (flags.includes(name)) options[name] = inline ?? true;
      else die(`unknown option --${name}`);
    } else rest.push(arg);
  }
  return { options, rest };
}
