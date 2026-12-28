// lib.mjs: patterns, the lane configuration and options. A mistake here would skip a job in silence.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Problem, classify, globToRegExp, laneOf, loadConfig, namesFilesOnly, parseArgs } from "../fast-cicd/scripts/lib.mjs";
import { LANES, Repo, run } from "./helpers.mjs";

/** Loads a configuration given as an object, or as raw text. */
function load(t, config) {
  const dir = mkdtempSync(join(tmpdir(), "fast-cicd-lib-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const path = join(dir, "lanes.json");
  writeFileSync(path, typeof config === "string" ? config : JSON.stringify(config));
  return loadConfig(path);
}

/** LANES with some keys replaced. */
const lanes = (extra) => ({ ...structuredClone(LANES), ...extra });
const oneLane = (lane) => lanes({ lanes: [{ name: "one", match: ["src/**"], jobs: ["web"], ...lane }] });

// ---------------------------------------------------------------- globToRegExp

test("globToRegExp: what each pattern matches, and what it does not", () => {
  const table = [
    // pattern, matches, does not match
    ["*.md", ["README.md", ".md"], ["docs/README.md", "README.mdx", "README_md"]],
    ["**/*.md", ["README.md", "docs/a.md", "docs/deep/b.md"], ["docs/a.md/file", "a.txt"]],
    ["src/**", ["src/a", "src/a/b/c.js"], ["src", "srcs/a", "lib/src/a"]],
    ["**/src/**", ["src/a", "lib/src/a"], ["lib/srcs/a"]],
    ["a/**/z.js", ["a/z.js", "a/b/z.js", "a/b/c/z.js"], ["a/bz.js", "az.js", "b/a/z.js"]],
    ["src/*", ["src/a.js", "src/.env"], ["src/a/b.js"]],
    ["src/*/index.js", ["src/a/index.js"], ["src/index.js", "src/a/b/index.js"]],
    ["file?.txt", ["file1.txt"], ["file.txt", "file12.txt", "file/.txt"]],
    ["**", ["a", "a/b", ".github/ci.yml"], []],
    [".github/**", [".github/ci.yml"], ["xgithub/ci.yml"]],
    ["a+b(1)[x]{y}^$|.txt", ["a+b(1)[x]{y}^$|.txt"], ["aab(1)x"]],
    ["docs/tài liệu/*.md", ["docs/tài liệu/a b.md"], ["docs/tai lieu/a.md"]],
  ];
  for (const [pattern, yes, no] of table) {
    const expression = globToRegExp(pattern);
    for (const path of yes) assert.ok(expression.test(path), `${pattern} must match ${path}`);
    for (const path of no) assert.ok(!expression.test(path), `${pattern} must not match ${path}`);
  }
});

test("globToRegExp: a pattern that could never match, or not as meant, is refused", () => {
  for (const pattern of ["", "/src/**", "src\\a.js", "src/**.js", "**.md", "a**/b", "a/**b", null, undefined, 3, ["src/**"]]) {
    assert.throws(() => globToRegExp(pattern), Problem, JSON.stringify(pattern));
  }
});

test("namesFilesOnly: file types and single files, never a folder", () => {
  for (const pattern of ["*.md", "**/*.md", "docs/**/*.png", "LICENSE", "docs/notes.txt", "**/.gitignore"]) assert.ok(namesFilesOnly(pattern), pattern);
  for (const pattern of ["**", "docs/**", "docs/*", "docs/", "*", "*.*", "*.m?", "test*.py", "**/*"]) assert.ok(!namesFilesOnly(pattern), pattern);
});

// ---------------------------------------------------------------- loadConfig

test("loadConfig: a sound configuration", (t) => {
  const config = load(t, `\uFEFF${JSON.stringify(LANES)}`);
  assert.equal(config.workflow, "ci.yml");
  assert.equal(config.defaultBranch, "main");
  assert.deepEqual(Object.entries(config.jobs).map(([name, job]) => [name, job.fullOnly]), [["web", false], ["api", false], ["deep", true]]);
  assert.deepEqual(config.lanes.map((lane) => [lane.name, lane.all, lane.jobs]), [["pipeline", true, ["web", "api", "deep"]], ["api", false, ["api"]], ["web", false, ["web"]], ["text", false, []]]);
  assert.equal(load(t, lanes({ defaultBranch: "trunk" })).defaultBranch, "trunk");
  const inputs = load(t, lanes({ jobs: { web: { inputs: ["apps/web/**"] }, api: {}, deep: {} } })).jobs.web.inputs;
  assert.ok(inputs[0].test.test("apps/web/a.js"));
});

test("loadConfig: every kind of mistake is refused and named", (t) => {
  const table = [
    ["{", /cannot read .*lanes\.json/],
    ["", /cannot read .*lanes\.json/],
    [{}, /"workflow" must be/],
    [lanes({ workflow: ".github/workflows/ci.yml" }), /"workflow" must be the file name/],
    [lanes({ workflow: "ci.json" }), /"workflow" must be the file name/],
    [lanes({ jobs: {}, lanes: [] }), /"jobs" must name at least one job/],
    [lanes({ jobs: ["web"], lanes: [] }), /"jobs" must name at least one job/],
    [lanes({ jobs: { ...LANES.jobs, "bad name": {} } }), /job name "bad name"/],
    [lanes({ jobs: { ...LANES.jobs, "a,b": {} } }), /job name "a,b"/],
    [lanes({ jobs: { ...LANES.jobs, web: { inputs: ["/src/**"] } } }), /job web: bad pattern "\/src\/\*\*"/],
    [lanes({ lanes: undefined }), /"lanes" must be a list/],
    [lanes({ lanes: { one: {} } }), /"lanes" must be a list/],
    [oneLane({ name: undefined }), /lane #1 has no name/],
    [oneLane({ jobs: ["wbe"] }), /lane one: unknown job "wbe"/],
    [oneLane({ jobs: undefined }), /lane one: "jobs" must be a list of job names or "all"/],
    [oneLane({ jobs: "web" }), /lane one: "jobs" must be a list of job names or "all"/],
    [oneLane({ jobs: ["deep"] }), /deep runs in full runs only/],
    [oneLane({ match: [] }), /lane one: "match" must list at least one pattern/],
    [oneLane({ match: "src/**" }), /lane one: "match" must list at least one pattern/],
    [oneLane({ match: ["src/**.js"] }), /lane one: bad pattern/],
    [lanes({ lanes: [...LANES.lanes, LANES.lanes[1]] }), /lane name api is used twice/],
  ];
  for (const [config, message] of table) {
    assert.throws(() => load(t, config), (error) => {
      assert.ok(error instanceof Problem, String(error));
      assert.match(error.message, message);
      return true;
    }, `accepted: ${JSON.stringify(config)}`);
  }
  assert.throws(() => loadConfig(join(tmpdir(), "fast-cicd-absent", "lanes.json")), Problem);
});

test("loadConfig: a lane that runs nothing may not name a folder", (t) => {
  for (const pattern of ["docs/**", "docs/*", "**", "**/*"]) {
    assert.throws(() => load(t, oneLane({ match: ["*.md", pattern], jobs: [] })), /runs nothing, so it may only name file types or single files/, pattern);
  }
  assert.equal(load(t, oneLane({ match: ["**/*.md", "LICENSE"], jobs: [] })).lanes.length, 1);
});

test("loadConfig: all problems are reported at once", (t) => {
  assert.throws(() => load(t, { workflow: "x", jobs: { "a b": {} }, lanes: [{ name: "one", match: ["/x"], jobs: ["nobody"] }] }), (error) => {
    assert.equal(error.message.split("\n- ").length - 1, 4, error.message);
    return true;
  });
});

test("loadConfig: `inputs` that is no list, and a job that is no object, are refused", (t) => {
  // A string would be read character by character, and `plan.mjs check` would have nothing to compare.
  for (const inputs of ["src", "src/**", { 0: "src/**" }, 3]) {
    assert.throws(() => load(t, lanes({ jobs: { ...LANES.jobs, web: { inputs } } })), Problem, JSON.stringify(inputs));
  }
  for (const job of [null, "web", ["src/**"]]) assert.throws(() => load(t, lanes({ jobs: { ...LANES.jobs, web: job } })), Problem, JSON.stringify(job));
});

// ---------------------------------------------------------------- laneOf and classify

test("the first lane that matches decides", (t) => {
  const config = load(t, LANES);
  assert.equal(laneOf(config, "apps/api/README.md").name, "api");
  assert.equal(laneOf(config, "README.md").name, "text");
  assert.equal(laneOf(config, "unknown/file.bin"), null);
});

test("classify: each file selects the jobs of its lane, with the reason", (t) => {
  const config = load(t, LANES);
  assert.deepEqual(classify(config, ["apps/api/a.py", "README.md"]), { why: { web: [], api: ["apps/api/a.py (lane api)"], deep: [] }, unknown: [], full: "" });
  assert.deepEqual(classify(config, []), { why: { web: [], api: [], deep: [] }, unknown: [], full: "" });
});

test("classify: a path no lane knows makes the run a full one, wherever it stands in the list", (t) => {
  const config = load(t, LANES);
  for (const files of [["new/tool.rs", "README.md"], ["README.md", "apps/web/a.ts", "new/tool.rs"]]) {
    const result = classify(config, files);
    assert.deepEqual(result.unknown, ["new/tool.rs"]);
    assert.equal(result.full, "new/tool.rs matches no lane");
  }
});

test("classify: a lane with jobs \"all\" makes the run a full one", (t) => {
  const result = classify(load(t, LANES), ["README.md", ".github/workflows/ci.yml"]);
  assert.match(result.full, /ci\.yml is in lane pipeline, which runs everything/);
  assert.deepEqual(result.unknown, []);
});

// ---------------------------------------------------------------- parseArgs

test("parseArgs: values, flags, repeated options and bare words", () => {
  const parse = (...argv) => parseArgs(argv, ["config", "keep"], ["json"]);
  assert.deepEqual(parse("verify", "--config", "a.json", "--json", "x"), { options: { config: "a.json", json: true }, rest: ["verify", "x"] });
  assert.deepEqual(parse("--config=a=b.json").options, { config: "a=b.json" });
  assert.deepEqual(parse("--config=").options, { config: "" });
  assert.deepEqual(parse("--keep", "a", "--keep=b", "--keep", "c").options, { keep: ["a", "b", "c"] });
  assert.deepEqual(parse("--json", "--", "--config", "x"), { options: { json: true }, rest: ["--config", "x"] });
  assert.deepEqual(parse(), { options: {}, rest: [] });
});

test("denied: a misspelled option or configuration key is refused, never ignored", async (t) => {
  for (const [script, args] of [["plan.mjs", ["last-passed", "--exakt"]], ["scan.mjs", ["tree", "--prooof=x", "--", "scan"]], ["tasks.mjs", ["--lst"]], ["gate.mjs", ["--evidnce", "x"]]]) {
    const result = await run(script, args);
    assert.equal(result.code, 2, script);
    assert.match(result.stderr, /unknown option --/, script);
  }
  for (const raw of [{ ...LANES, form: "steps", allways: ["secrets"] }, { ...LANES, jobs: { ...LANES.jobs, web: { input: ["apps/web/**"] } } }, { ...LANES, jobs: { ...LANES.jobs, web: { parts: ["lint"] } } }, { ...LANES, always: ["web"] }]) {
    const repo = new Repo();
    t.after(() => repo.remove());
    repo.config(raw);
    const result = await run("plan.mjs", ["lanes"], { cwd: repo.dir });
    assert.equal(result.code, 2, JSON.stringify(raw));
  }
});

test("parseArgs: an option without its value ends with exit 2", async () => {
  const result = await run("shards.mjs", ["split", "--shards", "2", "--files"]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--files needs a value/);
});

test("--help prints how to use each script and never ends green", async () => {
  for (const name of ["plan", "gate", "scan", "shards", "tasks", "checkout", "audit"]) {
    for (const args of [["--help"], ["-h"], ["secrets", "--help"]]) {
      const result = await run(`${name}.mjs`, args, { env: { GITHUB_ACTIONS: "true" } });
      assert.equal(result.code, 2, `${name} ${args.join(" ")}`);
      assert.match(result.stdout, new RegExp(`node ${name}\\.mjs`), name);
      assert.doesNotMatch(result.stdout, /^(\/\/|#!|import )/m, name);
    }
  }
});

test("the test runner itself: a script that ends without reading its input does not crash the test", async () => {
  const result = await run("plan.mjs", ["--help"], { input: "x".repeat(1 << 24) });
  assert.equal(result.code, 2);
});
