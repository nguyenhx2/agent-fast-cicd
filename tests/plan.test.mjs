// The plan must never select too little. Every test here builds a real git repository; the GitHub
// API is a local server that answers what the test tells it to.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { apiRun, fakeApi, LANES, pull, pullRun, pushEnv, Repo, REPOSITORY, run } from "./helpers.mjs";

const selected = (result) => Object.entries(result.data.jobs).filter(([, job]) => job.run).map(([name]) => name).sort();

describe("plan: push compared with the last commit that passed", () => {
  let repo;
  let api;
  const state = {};
  before(async () => {
    repo = new Repo();
    repo.config(LANES);
    api = await fakeApi(state);
  });
  after(async () => {
    await api.close();
    repo.remove();
  });

  test("a red push followed by a documents-only push still runs the jobs of the red push", async () => {
    const green = repo.commit("start", { "apps/api/a.ts": "1\n", "README.md": "x\n" });
    repo.commit("breaks the api, its run went red", { "apps/api/a.ts": "2\n" });
    repo.commit("docs only", { "README.md": "y\n" });
    state.runs = [apiRun(1, green)];
    const result = await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(selected(result), ["api"]);
    assert.equal(result.data.base, green);
    assert.equal(result.data.range, `${green}..${repo.git("rev-parse", "HEAD")}`);
  });

  test("a documents-only push after a green run selects nothing, and says why", async () => {
    state.runs = [apiRun(2, repo.git("rev-parse", "HEAD~1"))];
    const result = await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) });
    assert.deepEqual(selected(result), []);
    assert.equal(result.data.jobs.api.reason, "no changed file needs it");
    assert.equal(result.data.jobs.deep.reason, "runs in full runs only");
  });

  test("an unknown path runs everything, full-only jobs included", async () => {
    state.runs = [apiRun(3, repo.git("rev-parse", "HEAD"))];
    repo.commit("new folder", { "infra/main.tf": "x\n" });
    const result = await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) });
    assert.deepEqual(selected(result), ["api", "deep", "web"]);
    assert.equal(result.data.mode, "full");
    assert.match(result.data.jobs.web.reason, /infra\/main\.tf matches no lane/);
  });

  test("a pipeline file runs everything", async () => {
    state.runs = [apiRun(4, repo.git("rev-parse", "HEAD"))];
    repo.commit("workflow", { ".github/workflows/ci.yml": "name: ci\n" });
    assert.deepEqual(selected(await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) })), ["api", "deep", "web"]);
  });

  test("a file moved from one lane to another runs both lanes", async () => {
    state.runs = [apiRun(5, repo.git("rev-parse", "HEAD"))];
    // Same content under a new path: git would call it a rename and report only the new name.
    repo.write("apps/web/a.ts", "2\n");
    repo.git("rm", "-q", "apps/api/a.ts");
    repo.commit("move");
    assert.match(repo.git("diff", "--name-status", "HEAD~1", "HEAD"), /^R100/);
    const result = await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) });
    assert.deepEqual(selected(result), ["api", "web"]);
  });

  test("a path with non-ASCII characters and spaces is classified by its real name", async () => {
    state.runs = [apiRun(6, repo.git("rev-parse", "HEAD"))];
    repo.commit("names", { "apps/web/trang chủ/tiếng Việt.ts": "1\n", "docs/日本語 ガイド.md": "1\n" });
    const result = await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) });
    assert.deepEqual(selected(result), ["web"]);
    assert.match(result.data.jobs.web.reason, /apps\/web\/trang chủ\/tiếng Việt\.ts/);
    assert.equal(result.data.files, 2);
  });

  test("after a force push no passed commit is an ancestor: everything runs, whole history is scanned", async () => {
    const lost = repo.git("rev-parse", "HEAD");
    repo.git("reset", "-q", "--hard", "HEAD~2");
    repo.commit("rewritten", { "README.md": "z\n" });
    state.runs = [apiRun(7, lost)];
    const result = await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) });
    assert.deepEqual(selected(result), ["api", "deep", "web"]);
    assert.equal(result.data.range, "--all");
    assert.match(result.data.jobs.api.reason, /no passed commit is an ancestor/);
  });

  test("no answer, no token, a failed run, another workflow, a fork or another branch: everything runs", async () => {
    const head = repo.git("rev-parse", "HEAD~1");
    const cases = {
      "API down": [{ down: true }, {}],
      "no token": [{ runs: [apiRun(8, head)] }, { GH_TOKEN: "" }],
      "no run on record": [{ runs: [] }, {}],
      "run did not succeed": [{ runs: [apiRun(8, head, { conclusion: "failure" })] }, {}],
      "run was cancelled": [{ runs: [apiRun(8, head, { conclusion: "cancelled" })] }, {}],
      "run still in progress": [{ runs: [apiRun(8, head, { status: "in_progress", conclusion: null })] }, {}],
      "other workflow file": [{ runs: [apiRun(8, head, { path: ".github/workflows/other.yml" })] }, {}],
      "run started from a fork": [{ runs: [apiRun(8, head, { head_repository: { full_name: "stranger/repo" } })] }, {}],
      "run of another branch": [{ runs: [apiRun(8, head, { head_branch: "feature" })] }, {}],
      "pull-request run": [{ runs: [apiRun(8, head, { event: "pull_request" })] }, {}],
      "the run that is asking": [{ runs: [apiRun(999, head)] }, {}],
      "commit not in the clone": [{ runs: [apiRun(8, "1234567890123456789012345678901234567890")] }, {}],
    };
    for (const [name, [answer, env]] of Object.entries(cases)) {
      for (const key of Object.keys(state)) delete state[key];
      Object.assign(state, answer);
      const result = await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api, env) });
      assert.deepEqual(selected(result), ["api", "deep", "web"], name);
      assert.equal(result.data.range, "--all", name);
    }
    delete state.down;
  });

  test("commits that asked to skip CI are covered by the next run and named", async () => {
    const green = repo.git("rev-parse", "HEAD");
    repo.commit("quick fix [skip ci]", { "apps/web/b.ts": "1\n" });
    repo.commit("docs", { "README.md": "zz\n" });
    state.runs = [apiRun(9, green)];
    const result = await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) });
    assert.deepEqual(selected(result), ["web"]);
    assert.match(result.data.notes.join(" "), /1 commit\(s\) in this range carry a skip instruction/);
  });

  test("outputs for the workflow: run list with commas, plan as JSON", async () => {
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "fast-cicd-out-"));
    const file = join(dir, "out");
    await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api, { GITHUB_OUTPUT: file }) });
    const out = readFileSync(file, "utf8");
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    assert.match(out, /^run=,web,$/m);
    assert.match(out, /^full=false$/m);
    assert.equal(JSON.parse(/^plan=(.*)$/m.exec(out)[1]).jobs.web.run, true);
  });
});

describe("plan: other events", () => {
  let repo;
  before(() => {
    repo = new Repo();
    repo.config(LANES);
    repo.commit("start", { "apps/api/a.ts": "1\n", "apps/web/w.ts": "1\n" });
  });
  after(() => repo.remove());

  test("pull request: the first parent of the merge commit is the base", async () => {
    repo.git("checkout", "-q", "-b", "feature");
    repo.commit("feature", { "apps/web/w.ts": "2\n" });
    repo.git("checkout", "-q", "main");
    const base = repo.commit("main moves", { "apps/api/a.ts": "2\n" });
    repo.git("merge", "-q", "--no-ff", "-m", "merge", "feature");
    const result = await run("plan.mjs", [], { cwd: repo.dir, env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_SHA: repo.git("rev-parse", "HEAD") } });
    assert.deepEqual(selected(result), ["web"]);
    assert.equal(result.data.base, base);
  });

  test("pull request whose HEAD is no merge commit: everything runs", async () => {
    repo.commit("plain", { "README.md": "1\n" });
    const result = await run("plan.mjs", [], { cwd: repo.dir, env: { GITHUB_EVENT_NAME: "pull_request" } });
    assert.deepEqual(selected(result), ["api", "deep", "web"]);
  });

  test("schedule, a manual run, a tag push and an unknown event run everything", async () => {
    for (const env of [{ GITHUB_EVENT_NAME: "schedule" }, { GITHUB_EVENT_NAME: "workflow_dispatch" }, { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/tags/v1.0.0" }, { GITHUB_EVENT_NAME: "merge_group" }, {}]) {
      const result = await run("plan.mjs", [], { cwd: repo.dir, env });
      assert.deepEqual(selected(result), ["api", "deep", "web"], JSON.stringify(env));
      assert.equal(result.data.range, "--all");
    }
  });
});

describe("plan: a passed tree is reused only on trusted evidence", () => {
  let repo;
  let api;
  let tree;
  let green;
  const state = {};
  const artifact = (extra = {}) => ({ name: `fast-cicd-passed-${tree}`, expired: false, workflow_run: { id: 50, repository_id: 1, head_repository_id: 1 }, ...extra });
  const jobs = (extra = []) => [{ name: "plan", status: "completed", conclusion: "success" }, { name: "api", status: "completed", conclusion: "success" }, { name: "web (1)", status: "completed", conclusion: "success" }, { name: "web (2)", status: "completed", conclusion: "success" }, ...extra];
  const set = (values) => {
    for (const key of Object.keys(state)) delete state[key];
    Object.assign(state, { runs: [apiRun(1, green)], artifacts: [artifact()], run: { 50: pullRun(50, tree) }, jobs: { 50: jobs() }, pulls: [pull(9)] }, values);
  };
  before(async () => {
    repo = new Repo();
    repo.config(LANES);
    green = repo.commit("start", { "apps/api/a.ts": "1\n", "apps/web/w.ts": "1\n" });
    repo.commit("squash of a pull request", { "apps/api/a.ts": "2\n", "apps/web/w.ts": "2\n" });
    tree = repo.git("rev-parse", "HEAD^{tree}");
    api = await fakeApi(state);
  });
  after(async () => {
    await api.close();
    repo.remove();
  });

  test("the push after a merge reuses the jobs that passed on the same tree", async () => {
    set({});
    const result = await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) });
    assert.deepEqual(selected(result), []);
    assert.equal(result.data.jobs.api.reused, true);
    assert.match(result.data.jobs.web.reason, /this tree already passed it in run 50/);
    assert.equal(result.data.range, `${green}..${repo.git("rev-parse", "HEAD")}`, "the secret scan is never reused");
  });

  test("forged, foreign or stale evidence is refused: the jobs run", async () => {
    const refused = {
      "artifact uploaded by a pull request from a fork": { artifacts: [artifact({ workflow_run: { id: 50, repository_id: 1, head_repository_id: 2 } })] },
      "artifact expired": { artifacts: [artifact({ expired: true })] },
      "artifact without a run": { artifacts: [artifact({ workflow_run: null })] },
      "run failed": { run: { 50: apiRun(50, "x", { conclusion: "failure" }) } },
      "run cancelled": { run: { 50: apiRun(50, "x", { conclusion: "cancelled" }) } },
      "run of another workflow": { run: { 50: apiRun(50, "x", { path: ".github/workflows/forge.yml" }) } },
      "run started from another repository": { run: { 50: apiRun(50, "x", { head_repository: { full_name: "stranger/repo" } }) } },
      "run of an event that proves nothing": { run: { 50: apiRun(50, "x", { event: "workflow_dispatch" }) } },
      "run not found": { run: {} },
      "jobs not listed": { jobs: {} },
      "evidence of another tree": { artifacts: [artifact({ name: "fast-cicd-passed-0000000000000000000000000000000000000000" })] },
    };
    for (const [name, values] of Object.entries(refused)) {
      set(values);
      const result = await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) });
      assert.deepEqual(selected(result), ["api", "web"], name);
    }
  });

  test("only the jobs that really succeeded in that run are reused", async () => {
    set({ jobs: { 50: [{ name: "api", status: "completed", conclusion: "skipped" }, { name: "web (1)", status: "completed", conclusion: "success" }, { name: "web (2)", status: "completed", conclusion: "failure" }] } });
    assert.deepEqual(selected(await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) })), ["api", "web"]);
    set({ jobs: { 50: [{ name: "api", status: "completed", conclusion: "success" }, { name: "website", status: "completed", conclusion: "success" }] } });
    assert.deepEqual(selected(await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) })), ["web"], "a job with a similar name proves nothing");
  });

  test("denied: the run behind the artifact was for another tree, or names none", async () => {
    for (const head_commit of [{ tree_id: "0".repeat(40) }, {}, undefined]) {
      set({ run: { 50: pullRun(50, tree, { head_commit }) } });
      assert.deepEqual(selected(await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) })), ["api", "web"], JSON.stringify(head_commit));
    }
  });

  test("denied: a pull_request run counts only when it can only have been for this branch", async () => {
    const elsewhere = { base: { ref: "other" } };
    const denied = {
      "the pull request goes into another branch": { pulls: [pull(9, elsewhere)] },
      "a second one into another branch was open, still is": { pulls: [pull(9), pull(8, { ...elsewhere, closed_at: null })] },
      "a second one into another branch was closed after the run began": { pulls: [pull(9), pull(8, { ...elsewhere, closed_at: "2026-01-10T12:00:01Z" })] },
      "a second one was closed just before the run is listed": { pulls: [pull(9), pull(8, { ...elsewhere, closed_at: "2026-01-10T11:59:59Z" })] },
      "the only one into this branch is newer than the run": { pulls: [pull(9, { created_at: "2026-01-10T12:30:00Z" })] },
      "the base was changed by hand": { events: { 9: [{ event: "labeled" }, { event: "base_ref_changed" }] } },
      "the base was changed by GitHub": { events: { 9: [{ event: "automatic_base_change_succeeded" }] } },
      "the events cannot be read": { events: {} },
      "the events fill a page": { events: { 9: Array(100).fill({ event: "labeled" }) } },
      "the pull requests cannot be read": { pulls: undefined },
      "the pull requests fill a page": { pulls: Array.from({ length: 100 }, (_, i) => pull(i + 9)) },
      "no pull request came from that branch": { pulls: [] },
      "the run came from another branch with the same commit": { run: { 50: pullRun(50, tree, { head_branch: "copy" }) } },
      "the run has no time": { run: { 50: pullRun(50, tree, { created_at: undefined }) } },
    };
    for (const [name, values] of Object.entries(denied)) {
      set(values);
      const result = await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) });
      assert.equal(result.code, 0, name);
      assert.deepEqual(selected(result), ["api", "web"], name);
      assert.match(result.stdout, /Run 50 passed on this tree, but its result is not reused: /, name);
    }
    set({ pulls: undefined });
    assert.match((await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) })).stdout, /pull-requests: read/, "the missing permission is named");
  });

  test("reuse goes on when the other pull request cannot have made the run, and for a push run", async () => {
    set({ pulls: [pull(9), pull(8, { base: { ref: "other" }, closed_at: "2026-01-10T11:00:00Z" })] });
    assert.deepEqual(selected(await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) })), [], "closed an hour before the run");
    set({ events: { 9: [{ event: "merged" }, { event: "closed" }, { event: "head_ref_deleted" }] } });
    assert.deepEqual(selected(await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) })), [], "the usual events of a merge");
    set({ run: { 50: apiRun(50, "x", { head_commit: { tree_id: tree } }) }, pulls: undefined });
    assert.deepEqual(selected(await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) })), [], "a push run uses the workflow of its own tree");
  });

  test("denied: a job whose name only begins like the wanted one proves nothing", async () => {
    set({ jobs: { 50: [{ name: "api", status: "completed", conclusion: "success" }, { name: "Web build", status: "completed", conclusion: "skipped" }, { name: "web docs link check", status: "completed", conclusion: "success" }] } });
    assert.deepEqual(selected(await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) })), ["web"]);
    set({ jobs: { 50: [{ name: "api", status: "completed", conclusion: "success" }, { name: "web / unit", status: "completed", conclusion: "success" }] } });
    assert.deepEqual(selected(await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) })), [], "the forms GitHub itself builds from a job key still count");
  });

  test("denied: the newest full run at or after the passed commit is red, so a small push does not forget it", async () => {
    const head = repo.git("rev-parse", "HEAD");
    for (const conclusion of ["failure", "cancelled", "timed_out"]) {
      set({ runs: [apiRun(7, green, { event: "schedule", conclusion }), apiRun(1, green)] });
      const result = await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) });
      assert.deepEqual(selected(result), ["api", "deep", "web"], conclusion);
      assert.match(result.stdout, /the newest full run \(7\) ended as/);
    }
    set({ runs: [apiRun(8, green, { event: "workflow_dispatch" }), apiRun(7, green, { event: "schedule", conclusion: "failure" }), apiRun(1, green)] });
    assert.deepEqual(selected(await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) })), [], "a newer full run that passed clears it");
    set({ runs: [apiRun(7, "f".repeat(40), { event: "schedule", conclusion: "failure" }), apiRun(1, green)] });
    assert.deepEqual(selected(await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) })), [], "a full run of a commit that is not in this history says nothing");
    assert.ok(head);
  });

  test("denied: no reuse when the range changes the pipeline itself", async (t) => {
    const other = new Repo();
    t.after(() => other.remove());
    other.config(LANES);
    const first = other.commit("start", { "apps/api/a.ts": "1\n" });
    other.commit("change a workflow", { ".github/workflows/ci.yml": "name: ci\n" });
    const otherTree = other.git("rev-parse", "HEAD^{tree}");
    set({ runs: [apiRun(1, first)], artifacts: [{ name: `fast-cicd-passed-${otherTree}`, expired: false, workflow_run: { id: 50, repository_id: 1, head_repository_id: 1 } }], run: { 50: pullRun(50, otherTree) } });
    const result = await run("plan.mjs", [], { cwd: other.dir, env: pushEnv(api) });
    assert.deepEqual(selected(result), ["api", "deep", "web"]);
    assert.ok(Object.values(result.data.jobs).every((job) => !job.reused));
  });

  test("a pull request, a fresh run and a full run never reuse", async () => {
    set({});
    assert.deepEqual(selected(await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api, { FAST_CICD_FRESH: "true" }) })), ["api", "web"]);
    assert.deepEqual(selected(await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api, { FAST_CICD_MODE: "full" }) })), ["api", "deep", "web"]);
    assert.deepEqual(selected(await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api, { GITHUB_EVENT_NAME: "schedule" }) })), ["api", "deep", "web"]);
    set({ runs: [] });
    assert.deepEqual(selected(await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) })), ["api", "deep", "web"], "without a known base nothing is reused");
  });
});

describe("plan: check, lanes, why, diff", () => {
  let repo;
  before(() => {
    repo = new Repo();
    repo.commit("start", { "apps/api/a.ts": "1\n", "apps/web/lib/rights.ts": "1\n", "docs/guide.md": "1\n" });
  });
  after(() => repo.remove());

  test("a lane that runs nothing may not name a folder", async () => {
    repo.config({ ...LANES, lanes: [...LANES.lanes, { name: "notes", match: ["notes/**"], jobs: [] }] });
    const result = await run("plan.mjs", ["check"], { cwd: repo.dir });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /lane notes runs nothing, so it may only name file types or single files; "notes\/\*\*" names a folder/);
    for (const pattern of ["docs/*", "**/*", "docs/**/*.*", "docs/a*"]) {
      repo.config({ ...LANES, lanes: [{ name: "n", match: [pattern], jobs: [] }] });
      assert.equal((await run("plan.mjs", ["check"], { cwd: repo.dir })).code, 2, pattern);
    }
  });

  test("a broken configuration stops the plan instead of planning nothing", async () => {
    repo.config({ ...LANES, lanes: [{ name: "api", match: ["apps/api/**"], jobs: ["nope"] }] });
    const result = await run("plan.mjs", [], { cwd: repo.dir, env: { GITHUB_EVENT_NAME: "push" } });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /unknown job "nope"/);
  });

  test("check fails when a declared input of a job is routed to a lane that does not run it", async () => {
    repo.config({ ...LANES, jobs: { ...LANES.jobs, api: { inputs: ["apps/api/**", "apps/web/lib/rights.ts"] } } });
    const result = await run("plan.mjs", ["check"], { cwd: repo.dir });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /apps\/web\/lib\/rights\.ts is an input of api .* falls into lane web, which does not run api/);
    repo.config({ ...LANES, jobs: { ...LANES.jobs, api: { inputs: ["apps/api/**", "apps/web/lib/rights.ts"] } }, lanes: [{ name: "read-by-api", match: ["apps/web/lib/rights.ts"], jobs: ["web", "api"] }, ...LANES.lanes] });
    assert.equal((await run("plan.mjs", ["check"], { cwd: repo.dir })).code, 0);
  });

  test("lanes lists every tracked file under its lane; why explains paths", async () => {
    repo.config(LANES);
    repo.commit("config");
    const listed = JSON.parse((await run("plan.mjs", ["lanes", "--json"], { cwd: repo.dir })).stdout);
    assert.deepEqual(listed.api, ["apps/api/a.ts"]);
    assert.deepEqual(listed.text, ["docs/guide.md"]);
    assert.deepEqual(listed.pipeline, [".github/fast-cicd.json"]);
    const why = JSON.parse((await run("plan.mjs", ["why", "apps/web/x.ts", "strange/file"], { cwd: repo.dir })).stdout);
    assert.equal(why.full, true);
    assert.equal(why.files["strange/file"], null);
  });

  test("diff --base gives the jobs since a commit and runs everything without a usable base", async () => {
    const base = repo.git("rev-parse", "HEAD");
    repo.commit("api", { "apps/api/a.ts": "2\n" });
    assert.deepEqual(JSON.parse((await run("plan.mjs", ["diff", "--base", base], { cwd: repo.dir })).stdout).run, ["api"]);
    assert.equal(JSON.parse((await run("plan.mjs", ["diff", "--base", "0123456789012345678901234567890123456789"], { cwd: repo.dir })).stdout).full, true);
    assert.equal(JSON.parse((await run("plan.mjs", ["diff"], { cwd: repo.dir })).stdout).full, true);
  });
});
