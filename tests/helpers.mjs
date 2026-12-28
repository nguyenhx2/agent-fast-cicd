// Shared by the tests: throwaway git repositories, a fake GitHub API, and a runner for the scripts.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// The release workflow points this at the unpacked zip, so the published files are the tested ones.
export const SCRIPTS = join(process.env.FAST_CICD_SKILL_DIR || join(ROOT, "fast-cicd"), "scripts");
export const FAKE_ENGINE = JSON.stringify([process.execPath, join(ROOT, "tests", "fake-engine.mjs")]);
export const REPOSITORY = "owner/repo";

const GIT_ENV = { GIT_CONFIG_GLOBAL: "", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Test Person", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test Person", GIT_COMMITTER_EMAIL: "test@example.invalid" };

/** Environment without anything of a surrounding CI run. */
export function cleanEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GITHUB_|FAST_CICD_(?!SKILL_DIR)|GH_TOKEN$|RUNNER_|CI$)/.test(key)));
  return { ...env, ...GIT_ENV, ...extra };
}

export class Repo {
  constructor() {
    this.dir = mkdtempSync(join(tmpdir(), "fast-cicd-test-"));
    this.git("init", "-q", "-b", "main");
    this.git("config", "core.autocrlf", "false");
    this.git("config", "commit.gpgsign", "false");
    this.git("config", "core.quotepath", "true");
  }
  git(...args) {
    return execFileSync("git", args, { cwd: this.dir, encoding: "utf8", env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] }).trim();
  }
  write(path, content = `${path}\n`) {
    mkdirSync(dirname(join(this.dir, path)), { recursive: true });
    writeFileSync(join(this.dir, path), content);
  }
  /** Writes the files, commits everything, returns the commit id. */
  commit(message, files = {}) {
    for (const [path, content] of Object.entries(files)) this.write(path, content ?? undefined);
    this.git("add", "-A");
    this.git("commit", "-q", "--allow-empty", "-m", message);
    return this.git("rev-parse", "HEAD");
  }
  config(config) {
    this.write(".github/fast-cicd.json", JSON.stringify(config, null, 1));
  }
  remove() {
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

export const LANES = {
  workflow: "ci.yml",
  jobs: { web: {}, api: {}, deep: { fullOnly: true } },
  lanes: [
    { name: "pipeline", match: [".github/**", "ci/**"], jobs: "all" },
    { name: "api", match: ["apps/api/**"], jobs: ["api"] },
    { name: "web", match: ["apps/web/**"], jobs: ["web"] },
    { name: "text", match: ["**/*.md", "docs/**/*.png"], jobs: [] },
  ],
};

/** Runs a script of the kit and resolves with code, stdout, stderr and the parsed FAST_CICD_ line. */
export function run(script, args = [], { cwd, env = {}, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(SCRIPTS, script), ...args], { cwd, env: cleanEnv(env) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    // A script may end before it has read its input (EPIPE). Its exit code and output are what the tests judge.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.on("close", (code) => {
      const line = stdout.split("\n").filter((text) => /^FAST_CICD_[A-Z]+ \{/.test(text)).pop();
      resolve({ code, stdout, stderr, data: line ? JSON.parse(line.slice(line.indexOf(" ") + 1)) : null });
    });
  });
}

/**
 * A GitHub API that answers from `state`:
 *   runs       list for actions/workflows/<file>/runs
 *   artifacts  list for actions/artifacts?name=
 *   run        { id: run } for actions/runs/<id>
 *   jobs       { id: [jobs] } for actions/runs/<id>/jobs
 *   pulls      list for pulls?head=<owner>:<branch>
 *   events     { number: [events] } for issues/<number>/events; none given means an empty list
 */
export async function fakeApi(state) {
  const calls = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://x");
    calls.push(url.pathname + url.search);
    const path = url.pathname.replace(`/repos/${REPOSITORY}/`, "");
    let body = null;
    let match;
    if (state.down) body = null;
    else if (/^actions\/workflows\/[^/]+\/runs$/.test(path)) {
      // Like the real API: `event` and `status` narrow the list (status=success means the conclusion).
      const event = url.searchParams.get("event");
      const status = url.searchParams.get("status");
      body = { workflow_runs: (state.runs ?? []).filter((run) => (!event || run.event === event) && (!status || (status === "completed" ? run.status === "completed" : run.conclusion === status))) };
    }
    else if (path === "actions/artifacts") body = { artifacts: (state.artifacts ?? []).filter((artifact) => artifact.name === url.searchParams.get("name")) };
    else if ((match = /^actions\/runs\/(\d+)$/.exec(path))) body = state.run?.[match[1]] ?? null;
    else if ((match = /^actions\/runs\/(\d+)\/jobs$/.exec(path))) body = state.jobs?.[match[1]] ? { total_count: state.jobs[match[1]].length, jobs: state.jobs[match[1]] } : null;
    else if (path === "pulls") body = state.pulls?.filter((pull) => url.searchParams.get("state") === "all" && url.searchParams.get("head") === `${REPOSITORY.split("/")[0]}:${pull.head.ref}`) ?? null;
    else if ((match = /^issues\/(\d+)\/events$/.exec(path))) body = state.events === undefined ? [] : (state.events[match[1]] ?? null);
    response.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(body ?? { message: "Not Found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** A run as the API lists it: a finished success of ci.yml in this repository, unless overridden. */
export function apiRun(id, sha, extra = {}) {
  return { id, head_sha: sha, head_branch: "main", event: "push", status: "completed", conclusion: "success", path: ".github/workflows/ci.yml", repository: { full_name: REPOSITORY }, head_repository: { full_name: REPOSITORY }, ...extra };
}

/** A successful run of a pull request from the branch `topic`, for the given tree. */
export function pullRun(id, tree, extra = {}) {
  return apiRun(id, "x", { event: "pull_request", head_branch: "topic", created_at: "2026-01-10T12:00:00Z", head_commit: { tree_id: tree }, ...extra });
}

/** The pull request behind `pullRun`: from `topic` into main, merged an hour after the run. */
export function pull(number, extra = {}) {
  return { number, head: { ref: "topic" }, base: { ref: "main" }, created_at: "2026-01-10T11:59:57Z", closed_at: "2026-01-10T13:00:00Z", ...extra };
}

export function pushEnv(api, extra = {}) {
  return { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_REPOSITORY: REPOSITORY, GITHUB_API_URL: api.url, GH_TOKEN: "test-token", GITHUB_RUN_ID: "999", ...extra };
}
