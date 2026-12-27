// The gate is the one required check. These tests feed it what `toJSON(needs)` looks like.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { LANES, Repo, run } from "./helpers.mjs";

const TREE = "a".repeat(40);
const plan = (jobs, extra = {}) => JSON.stringify({ mode: "changes", event: "pull_request", tree: TREE, head: "b".repeat(40), started: Date.now() - 90000, budgetMinutes: 1, jobs, ...extra });
const RUN = { run: true, reason: "apps/x (lane x)" };
const SKIP = { run: false, reason: "no changed file needs it" };
const REUSE = { run: false, reused: true, reason: "this tree already passed it in run 5" };
const needs = (planJson, results) => JSON.stringify({ plan: { result: "success", outputs: { plan: planJson } }, ...Object.fromEntries(Object.entries(results).map(([name, result]) => [name, { result, outputs: {} }])) });

describe("gate", () => {
  let repo;
  before(() => {
    repo = new Repo();
    repo.config(LANES);
  });
  after(() => repo.remove());
  const gate = (NEEDS, args = []) => run("gate.mjs", args, { cwd: repo.dir, env: { NEEDS } });

  test("green: selected jobs succeeded, the others were skipped by the plan; evidence is written", async () => {
    const result = await gate(needs(plan({ web: RUN, api: SKIP, deep: REUSE }), { web: "success", api: "skipped", deep: "skipped" }), ["--evidence", "evidence.json"]);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(result.data.gate, "passed");
    assert.deepEqual(JSON.parse(readFileSync(join(repo.dir, "evidence.json"), "utf8")).passed, ["web"]);
    assert.match(result.stdout, /Time since the plan started: 1\.5 min; target for a pull request: 1 min \(OVER the target/);
  });

  const red = {
    "a selected job failed": [{ web: RUN, api: SKIP, deep: SKIP }, { web: "failure", api: "skipped", deep: "skipped" }, /web: selected, but failure/],
    "a selected job was cancelled": [{ web: RUN, api: SKIP, deep: SKIP }, { web: "cancelled", api: "skipped", deep: "skipped" }, /web: selected, but cancelled/],
    "a selected job was skipped": [{ web: RUN, api: RUN, deep: SKIP }, { web: "success", api: "skipped", deep: "skipped" }, /api: selected, but skipped/],
    "a job ran although the plan skipped it": [{ web: RUN, api: SKIP, deep: SKIP }, { web: "success", api: "success", deep: "skipped" }, /api: not selected, but success/],
    "the gate does not wait for a job": [{ web: RUN, api: SKIP, deep: SKIP }, { web: "success", api: "skipped" }, /deep: the gate does not wait for it/],
    "the plan does not mention a job": [{ web: RUN, api: SKIP }, { web: "success", api: "skipped", deep: "skipped" }, /deep: the plan says nothing about it/],
    "an always-on job failed": [{ web: RUN, api: SKIP, deep: SKIP }, { web: "success", api: "skipped", deep: "skipped", lint: "failure" }, /lint: this job always runs, but failure/],
  };
  for (const [name, [jobs, results, message]] of Object.entries(red)) {
    test(`red: ${name}`, async () => {
      const result = await gate(needs(plan(jobs), results), ["--evidence", "none.json"]);
      assert.equal(result.code, 1);
      assert.equal(result.data.gate, "failed");
      assert.match(result.data.problems.join("\n"), message);
      assert.equal(existsSync(join(repo.dir, "none.json")), false, "no evidence for a red gate");
    });
  }

  test("red: the plan job failed, was cancelled or skipped, or its output is unreadable", async () => {
    for (const result of ["failure", "cancelled", "skipped"]) {
      const answer = await gate(JSON.stringify({ plan: { result, outputs: {} }, web: { result: "skipped" }, api: { result: "skipped" }, deep: { result: "skipped" } }));
      assert.equal(answer.code, 1, result);
    }
    for (const output of ["", "{", JSON.stringify({ jobs: {} }), JSON.stringify({ tree: TREE })]) {
      const answer = await gate(needs(output, { web: "skipped", api: "skipped", deep: "skipped" }));
      assert.equal(answer.code, 1, output);
      assert.match(answer.data.problems.join("\n"), /plan output is not readable/);
    }
  });

  test("red: NEEDS missing or not JSON", async () => {
    assert.equal((await gate("")).code, 1);
    assert.equal((await gate("[]")).code, 1);
    assert.equal((await run("gate.mjs", [], { cwd: repo.dir })).code, 1);
  });

  test("prints the reason of every job, for people and as one line for programs", async () => {
    const result = await gate(needs(plan({ web: RUN, api: SKIP, deep: REUSE }), { web: "success", api: "skipped", deep: "skipped" }));
    assert.match(result.stdout, /\| api \| skip \| skipped \| no changed file needs it \|/);
    assert.match(result.stdout, /\| deep \| reuse \| skipped \| this tree already passed it in run 5 \|/);
    assert.deepEqual(result.data.jobs.map((job) => job.job), ["plan", "web", "api", "deep"]);
  });
});
