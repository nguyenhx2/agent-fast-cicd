// The one-job form for a single self-hosted runner: plan, scans and work are steps, and the last step
// is the gate. It is judged by the same rules as the form with separate jobs, so the denied cases
// here are the same ones, fed once as `toJSON(needs)` and once as `toJSON(steps)`.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { LANES, Repo, ROOT, SCRIPTS, apiRun, cleanEnv, fakeApi, pushEnv, run } from "./helpers.mjs";

const TREE = "a".repeat(40);
const plan = (jobs) => JSON.stringify({ mode: "changes", event: "pull_request", tree: TREE, head: "b".repeat(40), started: Date.now(), jobs });
const RUN = { run: true, reason: "apps/x (lane x)" };
const SKIP = { run: false, reason: "no changed file needs it" };

// Each case: what the plan says, how each part ended, and the complaint that must appear.
const DENIED = {
  "a selected part failed": [{ web: RUN, api: SKIP, deep: SKIP }, { web: "failure", api: "skipped", deep: "skipped" }, /web: selected, but failure/],
  "a selected part was cancelled": [{ web: RUN, api: SKIP, deep: SKIP }, { web: "cancelled", api: "skipped", deep: "skipped" }, /web: selected, but cancelled/],
  "a selected part was skipped": [{ web: RUN, api: RUN, deep: SKIP }, { web: "success", api: "skipped", deep: "skipped" }, /api: selected, but skipped/],
  "a part ran although the plan skipped it": [{ web: RUN, api: SKIP, deep: SKIP }, { web: "success", api: "success", deep: "skipped" }, /api: not selected, but success/],
  "a part is missing": [{ web: RUN, api: SKIP, deep: SKIP }, { web: "success", api: "skipped" }, /deep: (the gate does not wait for it|no step with the id deep)/],
  "the plan does not mention a part": [{ web: RUN, api: SKIP }, { web: "success", api: "skipped", deep: "skipped" }, /deep: the plan says nothing about it/],
  "something that always runs failed": [{ web: RUN, api: SKIP, deep: SKIP }, { web: "success", api: "skipped", deep: "skipped", secrets: "failure" }, /secrets: this (job|step) always runs, but failure/],
  "something that always runs was skipped": [{ web: RUN, api: SKIP, deep: SKIP }, { web: "success", api: "skipped", deep: "skipped", secrets: "skipped" }, /secrets: this (job|step) always runs, but skipped/],
};
const FORMS = {
  jobs: (planJson, results) => ({ NEEDS: JSON.stringify({ plan: { result: "success", outputs: { plan: planJson } }, ...Object.fromEntries(Object.entries(results).map(([name, result]) => [name, { result, outputs: {} }])) }) }),
  // A step under continue-on-error has the conclusion "success" whatever happened: only `outcome` counts.
  steps: (planJson, results) => ({ STEPS: JSON.stringify({ plan: { outcome: "success", conclusion: "success", outputs: { plan: planJson } }, ...Object.fromEntries(Object.entries(results).map(([name, outcome]) => [name, { outcome, conclusion: "success", outputs: {} }])) }) }),
};

for (const [form, envOf] of Object.entries(FORMS)) {
  describe(`gate, form "${form}"`, () => {
    let repo;
    before(() => {
      repo = new Repo();
      repo.config({ ...LANES, form });
    });
    after(() => repo.remove());

    test("green: what was selected succeeded, the rest was skipped by the plan", async () => {
      const result = await run("gate.mjs", ["--evidence", "evidence.json"], { cwd: repo.dir, env: envOf(plan({ web: RUN, api: SKIP, deep: SKIP }), { web: "success", api: "skipped", deep: "skipped", secrets: "success" }) });
      assert.equal(result.code, 0, result.stdout);
      assert.equal(result.data.form, form);
      assert.deepEqual(JSON.parse(readFileSync(join(repo.dir, "evidence.json"), "utf8")).passed, ["web"]);
    });
    for (const [name, [jobs, results, message]] of Object.entries(DENIED)) {
      test(`red: ${name}`, async () => {
        const result = await run("gate.mjs", ["--evidence", "none.json"], { cwd: repo.dir, env: envOf(plan(jobs), results) });
        assert.equal(result.code, 1, result.stdout);
        assert.match(result.data.problems.join("\n"), message);
        assert.equal(existsSync(join(repo.dir, "none.json")), false, "no evidence for a red gate");
      });
    }
    test("red: the plan failed, or the input of the other form is passed", async () => {
      const other = Object.values(FORMS).find((candidate) => candidate !== envOf);
      const wrong = await run("gate.mjs", [], { cwd: repo.dir, env: other(plan({ web: RUN, api: SKIP, deep: SKIP }), { web: "success", api: "skipped", deep: "skipped" }) });
      assert.equal(wrong.code, 1);
      assert.match(wrong.data.problems.join("\n"), /is not readable/);
    });
  });
}

describe('gate, form "steps": what only steps can do', () => {
  let repo;
  before(() => {
    repo = new Repo();
    repo.config({ ...LANES, form: "steps" });
  });
  after(() => repo.remove());
  const gate = (steps) => run("gate.mjs", [], { cwd: repo.dir, env: { STEPS: JSON.stringify(steps) } });
  const ok = { outcome: "success", conclusion: "success", outputs: {} };
  const skipped = { outcome: "skipped", conclusion: "skipped", outputs: {} };
  const planned = (jobs) => ({ outcome: "success", conclusion: "success", outputs: { plan: plan(jobs) } });

  test("red: a failure under continue-on-error, which the conclusion reports as success", async () => {
    const result = await gate({ plan: planned({ web: RUN, api: SKIP, deep: SKIP }), web: { outcome: "failure", conclusion: "success", outputs: {} }, api: skipped, deep: skipped });
    assert.equal(result.code, 1);
    assert.match(result.data.problems.join("\n"), /web: selected, but failure/);
  });
  test("a job made of parts passes only when exactly the listed parts did", async () => {
    repo.config({ ...LANES, form: "steps", jobs: { ...LANES.jobs, web: { parts: ["build", "test"] } } });
    const all = { plan: planned({ web: RUN, api: SKIP, deep: SKIP }), web__build: ok, web__test: ok, api: skipped, deep: skipped };
    assert.equal((await gate(all)).code, 0);
    const one = await gate({ ...all, web__test: skipped });
    assert.match(one.data.problems.join("\n"), /web: selected, but skipped/);
    const half = await gate({ plan: planned({ web: SKIP, api: SKIP, deep: SKIP }), web__build: skipped, web__test: ok, api: skipped, deep: skipped });
    assert.match(half.data.problems.join("\n"), /web: not selected, but success/);
    // The hole of the first draft: one part stays, the other is deleted from the workflow.
    const { web__test: gone, ...rest } = all;
    const deleted = await gate(rest);
    assert.equal(deleted.code, 1);
    assert.match(deleted.data.problems.join("\n"), /web: no step with the id web__test/);
    const extra = await gate({ ...all, web__lint: ok });
    assert.equal(extra.code, 1);
    assert.match(extra.data.problems.join("\n"), /web__lint: looks like a part of web, but the configuration does not list it/);
    repo.config({ ...LANES, form: "steps" });
  });
  test("denied: a step that only looks like the job does not stand in for it", async () => {
    const result = await gate({ plan: planned({ web: RUN, api: SKIP, deep: SKIP }), "web-e2e": ok, web__x: ok, api: skipped, deep: skipped });
    assert.equal(result.code, 1);
    assert.match(result.data.problems.join("\n"), /web: no step with the id web;/);
  });
  test("denied: a step the configuration requires in every run is deleted, skipped or failed", async () => {
    repo.config({ ...LANES, form: "steps", always: ["head", "secrets"] });
    const base = { plan: planned({ web: RUN, api: SKIP, deep: SKIP }), head: ok, web: ok, api: skipped, deep: skipped };
    assert.equal((await gate({ ...base, secrets: ok })).code, 0);
    for (const [label, steps, message] of [["deleted, or left without an id", base, /secrets: this step always runs, but missing/], ["switched off", { ...base, secrets: skipped }, /secrets: this step always runs, but skipped/], ["failed under continue-on-error", { ...base, secrets: { outcome: "failure", conclusion: "success", outputs: {} } }, /secrets: this step always runs, but failure/]]) {
      const result = await gate(steps);
      assert.equal(result.code, 1, label);
      assert.match(result.data.problems.join("\n"), message, label);
    }
    repo.config({ ...LANES, form: "steps" });
  });
});

describe("plan, form \"steps\": a passed tree is confirmed from the steps the API lists", () => {
  let repo;
  let api;
  let tree;
  const state = {};
  const step = (name, conclusion = "success") => ({ name, status: "completed", conclusion });
  const job = (steps, conclusion = "success") => [{ name: "ci", status: "completed", conclusion, steps }];
  const set = (jobs) => {
    for (const key of Object.keys(state)) delete state[key];
    Object.assign(state, { runs: [apiRun(1, repo.git("rev-parse", "HEAD~1"))], artifacts: [{ name: `fast-cicd-passed-${tree}`, expired: false, workflow_run: { id: 50, repository_id: 1, head_repository_id: 1 } }], run: { 50: apiRun(50, "x", { event: "pull_request", head_commit: { tree_id: tree } }) }, jobs: { 50: jobs } });
  };
  const reused = async () => Object.entries((await run("plan.mjs", [], { cwd: repo.dir, env: pushEnv(api) })).data.jobs).filter(([, entry]) => entry.reused).map(([name]) => name).sort();
  before(async () => {
    repo = new Repo();
    repo.config({ ...LANES, form: "steps" });
    repo.commit("start", { "apps/api/a.ts": "1\n", "apps/web/w.ts": "1\n" });
    repo.commit("squash of a pull request", { "apps/api/a.ts": "2\n", "apps/web/w.ts": "2\n" });
    tree = repo.git("rev-parse", "HEAD^{tree}");
    api = await fakeApi(state);
  });
  after(async () => {
    await api.close();
    repo.remove();
  });

  test("steps named after a part, all passed, in a job that passed", async () => {
    set(job([step("Plan"), step("api"), step("web: build"), step("web: tests")]));
    assert.deepEqual(await reused(), ["api", "web"]);
  });
  test("not reused: one of its steps was skipped or failed, or the name only looks alike", async () => {
    set(job([step("api", "skipped"), step("web: build"), step("web: tests", "failure"), step("website")]));
    assert.deepEqual(await reused(), []);
    set(job([step("api tests"), step("webapi")]));
    assert.deepEqual(await reused(), []);
  });
  test("not reused: the job that holds the steps did not pass (its gate step was red or never ran)", async () => {
    for (const conclusion of ["failure", "cancelled"]) {
      set(job([step("api"), step("web: build")], conclusion));
      assert.deepEqual(await reused(), [], conclusion);
    }
  });
  test("a job with the name of a part is not enough in this form", async () => {
    set([{ name: "api", status: "completed", conclusion: "success", steps: [step("Run tests")] }]);
    assert.deepEqual(await reused(), []);
  });
});

// ---------------------------------------------------------------- the template

const TEMPLATE = join(SCRIPTS, "..", "templates", "ci-single-runner.yml");
const CONFIG = join(SCRIPTS, "..", "templates", "fast-cicd.single-runner.json");

describe("template for one self-hosted runner", () => {
  let dir;
  const text = readFileSync(TEMPLATE, "utf8");
  before(() => (dir = mkdtempSync(join(tmpdir(), "fast-cicd-steps-test-"))));
  after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  // The template says nothing about the repository; the owner has to state that it is private.
  const audit = (content, config = { private: true }) => {
    writeFileSync(join(dir, "ci.yml"), content);
    if (typeof config !== "string") {
      writeFileSync(join(dir, "lanes.json"), JSON.stringify({ ...JSON.parse(readFileSync(CONFIG, "utf8")), ...config }));
      config = "lanes.json";
    }
    return run("audit.mjs", ["ci.yml", "--config", config], { cwd: dir });
  };
  const changed = (from, to) => {
    assert.ok(text.includes(from), `the template no longer has: ${from}`);
    return text.replace(from, to);
  };

  test("passes the audit as it is", async () => {
    const result = await audit(text);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(result.data.errors, 0);
  });
  test("copied without a word about the repository, it is refused", async () => {
    const result = await audit(text, CONFIG);
    assert.equal(result.code, 1, result.stdout);
    assert.deepEqual(result.data.rules, ["self-hosted-pr"], result.stdout);
  });
  const BUILD_IF = "if: ${{ !cancelled() && contains(steps.plan.outputs.run, ',build,') }}";
  const broken = {
    "the gate step without always()": [changed("        if: always()\n        env:\n          STEPS", "        env:\n          STEPS"), "no-gate"],
    "the gate step with success()": [changed("        if: always()\n        env:\n          STEPS", "        if: success()\n        env:\n          STEPS"), "no-gate"],
    "the gate step reads nothing": [changed("          STEPS: ${{ toJSON(steps) }}\n", "          OTHER: x\n"), "no-gate"],
    "no gate step at all": [changed("node ci/gate.mjs --evidence fast-cicd-evidence.json", "echo done"), "no-gate"],
    "a part without the condition": [changed(`        ${BUILD_IF}\n`, ""), "job-not-planned"],
    "a part that an earlier failure would hide": [changed(BUILD_IF, "if: contains(steps.plan.outputs.run, ',build,')"), "job-not-planned"],
    "a part that runs whatever the plan says": [changed(BUILD_IF, "if: ${{ !cancelled() }}"), "job-not-planned"],
    "a part without its id": [changed("        id: build\n", ""), "job-not-planned"],
    "a part whose name the API could not match": [changed('"build: lint, type check, build and tests side by side"', "Lint and tests"), "job-not-planned"],
    "the plan step without its id": [changed("        id: plan\n", ""), "job-not-planned"],
    "a second job the gate step cannot see": [`${text}\n  extra:\n    runs-on: [self-hosted]\n    timeout-minutes: 5\n    steps:\n      - run: node x.mjs\n`, "gate-needs"],
    "the only job has a condition, and a skipped job satisfies a required check": [changed("    runs-on: [self-hosted]\n", "    if: github.event.pull_request.draft != true\n    runs-on: [self-hosted]\n"), "no-gate"],
    "the gate step may fail": [changed("          STEPS: ${{ toJSON(steps) }}\n", "          STEPS: ${{ toJSON(steps) }}\n        continue-on-error: true\n"), "no-gate"],
    "the gate step ends with || true": [changed("node ci/gate.mjs --evidence fast-cicd-evidence.json", "node ci/gate.mjs --evidence fast-cicd-evidence.json || true"), "no-gate"],
    "the secret scan step is deleted": [text.replace(text.slice(text.indexOf("      - name: Secret scan of the new commits"), text.indexOf("      # One step like this")), ""), "no-secret-scan"],
    "the secret scan loses its id and is switched off": [changed("        id: secrets\n        if: ${{ !cancelled() }}\n", "        if: false\n"), "gate-needs"],
    "the secret scan is switched off": [changed("        id: secrets\n        if: ${{ !cancelled() }}\n", "        id: secrets\n        if: false\n"), "no-secret-scan"],
    "the proof of the commit is deleted": [text.replace(text.slice(text.indexOf("      - name: HEAD is the commit of this run"), text.indexOf("      # MUST with clean: false")), ""), "gate-needs"],
    "the clean step is deleted, so old output could pass": [text.replace(text.slice(text.indexOf("      - name: Remove what earlier runs left"), text.indexOf("      - name: Plan the steps")), ""), "gate-needs"],
    "the proof that workflows and kit are unchanged is switched off": [changed("        id: kit\n        if: ${{ !cancelled() }}\n", "        id: kit\n        if: false\n"), "gate-needs"],
    "a step before the gate without an id": [changed("      - name: Plan the steps from the changed files\n", "      - run: node x.mjs\n      - name: Plan the steps from the changed files\n"), "gate-needs"],
    "a self-hosted runner without the word that the repository is private": [text, "self-hosted-pr", {}],
    "always lists nothing but the secret scan": [text, "gate-needs", { private: true, always: ["secrets"] }],
    "the proof of the commit is emptied": [text.replace(/( {8}id: head\n {8}run: ).*/, "$1echo ok"), "gate-needs"],
    "the proof of the commit may fail": [text.replace(/( {8}id: head\n {8}run: .*)/, "$1 || true"), "gate-needs"],
    "the clean step only prints": [changed("run: git clean", "run: echo git clean"), "gate-needs"],
    "the audit reads another file": [changed("ci/audit.mjs .github/workflows/ci.yml", "ci/audit.mjs .github/workflows/other.yml"), "gate-needs"],
    "the audit reads a copy of the workflow": [changed("ci/audit.mjs .github/workflows/ci.yml", "ci/audit.mjs docs/ci.yml"), "gate-needs"],
    "the audit reads another configuration": [changed("ci/audit.mjs .github/workflows/ci.yml", "ci/audit.mjs .github/workflows/ci.yml --config docs/lanes.json"), "gate-needs"],
    "the range of the scan comes from a step that is not the plan": [changed("steps.plan.outputs.range", "steps.head.outputs.range"), "no-secret-scan"],
    "the plan step writes a range of its own": [changed("run: node ci/plan.mjs\n", "run: node x.mjs\n"), "no-secret-scan"],
    "the tasks are only listed, in quotes": [changed("run: node ci/tasks.mjs", 'run: node ci/tasks.mjs "--list"'), "hidden-failure"],
    "the audit leaves the gate out": [changed("ci/audit.mjs .github/workflows/ci.yml", "ci/audit.mjs .github/workflows/ci.yml --gate none"), "gate-needs"],
    "the clean step keeps everything": [changed("git clean -ffdx -e /node_modules", "git clean -ffdx -e *"), "gate-needs"],
    "the tasks may fail behind continue-on-error": [changed("run: node ci/tasks.mjs", "continue-on-error: true\n        run: npm test || true"), "hidden-failure"],
    "the audit is not run": [changed("run: node ci/audit.mjs .github/workflows/ci.yml && ", "run: "), "gate-needs"],
    "the proof that the kit is unchanged is emptied": [text.replace(/( {8}id: kit\n.*\n {8}run: ).*/, "$1echo ok"), "gate-needs"],
    "the tasks may fail": [changed("run: node ci/tasks.mjs", "run: node ci/tasks.mjs || true"), "hidden-failure"],
    "the tasks run behind a pipe": [changed("run: node ci/tasks.mjs", "run: node ci/tasks.mjs | tee log"), "hidden-failure"],
    "a job without a time limit": [changed("    timeout-minutes: 30 # MUST: one limit for everything; the default is 360 minutes\n", ""), "no-timeout"],
  };
  for (const [name, [content, rule, otherConfig]] of Object.entries(broken)) {
    test(`audit refuses: ${name}`, async () => {
      const result = await audit(content, otherConfig);
      assert.equal(result.code, 1, result.stdout);
      assert.ok(result.data.rules.includes(rule), result.stdout);
    });
  }
  test("audit refuses: the clean step keeps what a task builds", async () => {
    writeFileSync(join(dir, "fast-cicd.tasks.json"), JSON.stringify({ tasks: [{ name: "build", run: "x", writes: ["apps/web/dist/"] }] }));
    const keeps = (path) => audit(changed("-e /node_modules", `-e /node_modules -e ${path}`));
    for (const path of ["dist", "/apps/web/dist", "/apps/web", "apps", "/apps/web/dist/assets"]) {
      const result = await keeps(path);
      assert.equal(result.code, 1, `${path}\n${result.stdout}`);
      assert.match(result.stdout, /keeps .* output of a task/);
    }
    for (const path of ["/dist", "/apps/web/distant", "web/dist"]) assert.equal((await keeps(path)).code, 0, path);
    rmSync(join(dir, "fast-cicd.tasks.json"));
  });
  test("audit refuses: a part placed after the gate step", async () => {
    const part = text.slice(text.indexOf('      - name: "build:'), text.indexOf("      # MUST: always runs"));
    const moved = text.replace(part, "").replace("      # Lets a later push", `${part}      # Lets a later push`);
    const result = await audit(moved);
    assert.equal(result.code, 1, result.stdout);
    assert.ok(result.data.rules.includes("gate-needs"), result.stdout);
  });

  // The step that proves the work tree is written in the workflow itself, because a checkout script
  // that lives in the work tree cannot vouch for itself. Its command is run here as the runner would.
  describe("the inline proof that HEAD is the commit of the run", () => {
    const line = /^ {8}run: (node -e ".*GITHUB_SHA.*")$/m.exec(text)?.[1];
    let repo;
    let first;
    let second;
    before(() => {
      repo = new Repo();
      first = repo.commit("one", { "a.txt": "1\n" });
      second = repo.commit("two", { "a.txt": "2\n" });
    });
    after(() => repo.remove());
    const prove = (sha) => spawnSync(line, { cwd: repo.dir, shell: true, encoding: "utf8", env: cleanEnv({ GITHUB_SHA: sha }) });

    test("the template has the step, before the plan", () => {
      assert.ok(line, "no inline step that compares HEAD with GITHUB_SHA");
      assert.ok(text.indexOf(line) < text.indexOf("node ci/plan.mjs"));
      assert.ok(!/ci\/|\.mjs/.test(line), "the proof must not call a file of the work tree");
    });
    test("passes when HEAD is the commit of the run", () => assert.equal(prove(second).status, 0));
    test("denied: the work tree stayed on another commit", () => {
      const result = prove(first);
      assert.equal(result.status, 1);
      assert.match(result.stderr, new RegExp(`HEAD is ${second}, this run is for ${first}`));
    });
    test("denied: no commit of the run is known", () => assert.equal(prove("").status, 1));
  });
});

test("the templates and the repository's own workflows keep the must-haves", () => {
  const audit = (...args) => execFileSync(process.execPath, [join(SCRIPTS, "audit.mjs"), ...args], { cwd: ROOT, encoding: "utf8", env: cleanEnv() });
  const templates = join(SCRIPTS, "..", "templates");
  assert.match(audit(join(templates, "ci.yml"), "--config", join(templates, "fast-cicd.json")), /0 error/);
  assert.match(audit("--gate", "none", join(templates, "deploy.yml")), /0 error/);
});
