// Ways to a wrong green that a reviewer who had written none of the code found in the first draft.
// Each test here was red before its fix.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { FAKE_ENGINE, LANES, ROOT, Repo, SCRIPTS, run } from "./helpers.mjs";

const fake = (extra = {}) => ({ FAST_CICD_DOCKER: FAKE_ENGINE, ...extra });

describe("tasks: what a task declares is what counts", () => {
  let repo;
  let logs; // of the runs that fail here on purpose
  before(() => {
    repo = new Repo();
    logs = mkdtempSync(join(tmpdir(), "fast-cicd-review-"));
  });
  after(() => {
    repo.remove();
    rmSync(logs, { recursive: true, force: true, maxRetries: 5 });
  });
  const tasks = (list, args = [], env = {}) => {
    repo.write(".github/fast-cicd.tasks.json", JSON.stringify({ tasks: list }));
    return run("tasks.mjs", args, { cwd: repo.dir, env: { RUNNER_TEMP: logs, ...env } });
  };
  const node = (code) => `node -e "${code}"`;

  test("denied: more than one command in a task, where a failure of the first would be lost", async () => {
    for (const command of ["node -e 0\necho tests ran", "node -e 0; echo ok", "node x.mjs || true", "node x.mjs & node y.mjs", "node x.mjs | tee test.log", "node x.mjs 2>&1 | tee test.log", "node x.mjs |& cat", 'bash -c "node x.mjs | cat"', 'bash -c "node x.mjs || true"', "echo $(node x.mjs)", "echo `node x.mjs`", '"C:\\\\out\\\\" | node "-v"']) {
      const result = await tasks([{ name: "t", run: command }]);
      assert.equal(result.code, 2, command);
      assert.match(result.stderr, /must be one command/);
    }
    assert.equal((await tasks([{ name: "t", run: `${node("process.exit(0)")} && ${node("process.exit(0)")} 2>&1` }])).code, 0, "&& and a redirect are fine");
    assert.equal((await tasks([{ name: "t", run: node("const a = 1 | 2; process.exit(a === 3 || false ? 0 : 1)") }])).code, 0, "the signs inside double quotes belong to the program");
    assert.equal((await tasks([{ name: "t", run: `${node("process.exit(0)")} && ${node("process.exit(3)")}` }])).code, 1);
  });

  test("denied: old output stands in for a build that wrote nothing (inside CI the declared output is deleted first)", async () => {
    repo.commit("ignore the output", { ".gitignore": "dist/\nlinked\nout/\n" });
    repo.write("dist/app.js", "old\n");
    const list = [{ name: "build", run: node("0"), writes: ["dist/"] }, { name: "check", run: node("require('fs').readFileSync('dist/app.js')"), reads: ["dist/"] }];
    const result = await tasks(list, [], { GITHUB_ACTIONS: "true" });
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stdout, /removed old output dist/);
    assert.match(result.stdout, /declared output missing: dist/);
    assert.equal(existsSync(join(repo.dir, "dist")), false);
  });

  test("outside CI nothing is deleted", async () => {
    repo.write("dist/app.js", "mine\n");
    await tasks([{ name: "build", run: node("0"), writes: ["dist/"] }]);
    assert.equal(readFileSync(join(repo.dir, "dist/app.js"), "utf8"), "mine\n");
  });

  test("denied: deleting a path that is empty, absolute, outside the repository or tracked by git", async () => {
    repo.commit("tracked output", { "gen/kept.js": "tracked\n" });
    for (const [path, message] of [[".", /not a path inside/], ["../elsewhere", /not a path inside/], [join(repo.dir, "dist"), /not a path inside/], ["gen/", /git tracks/]]) {
      const result = await tasks([{ name: "build", run: node("0"), writes: [path] }], [], { GITHUB_ACTIONS: "true" });
      assert.equal(result.code, 2, path);
      assert.match(result.stderr, message, path);
    }
    assert.equal(readFileSync(join(repo.dir, "gen/kept.js"), "utf8"), "tracked\n");
  });

  // The first fix for old output deleted whatever a task declared. Trying it out found these.
  test("denied: deleting the git folder or anything in it", async () => {
    for (const path of [".git", ".git/hooks", ".GIT/hooks", ".Git", "./.git/", "sub/.git/objects"]) {
      const result = await tasks([{ name: "build", run: node("0"), writes: [path] }], [], { GITHUB_ACTIONS: "true" });
      assert.equal(result.code, 2, path);
      assert.match(result.stderr, /belongs to git/, path);
    }
    assert.ok(existsSync(join(repo.dir, ".git", "hooks")) && existsSync(join(repo.dir, ".git", "HEAD")));
    assert.equal(repo.git("rev-parse", "--is-inside-work-tree"), "true");
  });

  test("denied: deleting through a link what lies outside the repository; a link as the last part loses only itself", async (t) => {
    const outside = mkdtempSync(join(tmpdir(), "fast-cicd-outside-"));
    t.after(() => rmSync(outside, { recursive: true, force: true, maxRetries: 5 }));
    mkdirSync(join(outside, "sub"));
    writeFileSync(join(outside, "sub", "precious.txt"), "keep\n");
    symlinkSync(outside, join(repo.dir, "linked"), "junction"); // a junction on Windows, a symlink elsewhere
    const through = await tasks([{ name: "build", run: node("0"), writes: ["linked/sub"] }], [], { GITHUB_ACTIONS: "true" });
    assert.equal(through.code, 2, through.stdout);
    assert.match(through.stderr, /linked\/sub leads through a link to a place outside the repository/);
    assert.ok(existsSync(join(outside, "sub", "precious.txt")));

    const last = await tasks([{ name: "build", run: node("0"), writes: ["linked"] }], [], { GITHUB_ACTIONS: "true" });
    assert.match(last.stdout, /removed old output linked \(a link; what it points to stays\)/);
    assert.equal(existsSync(join(repo.dir, "linked")), false);
    assert.ok(existsSync(join(outside, "sub", "precious.txt")));
  });

  test("denied: deleting tracked files under a name in another letter case", async () => {
    repo.commit("sources", { "src/a.js": "tracked\n", ".gitignore": "dist/\nlinked\nout/\n" });
    for (const path of ["SRC", "Src/a.js", "SRC/"]) {
      const result = await tasks([{ name: "build", run: node("0"), writes: [path] }], [], { GITHUB_ACTIONS: "true" });
      assert.equal(result.code, 2, path);
      assert.match(result.stderr, /holds files that git tracks/, path);
    }
    assert.equal(readFileSync(join(repo.dir, "src/a.js"), "utf8"), "tracked\n");
  });

  test("denied: deleting tracked files through a link inside the repository; a link inside an output loses only itself", async () => {
    repo.commit("sources and links", { "src/a.js": "tracked\n", ".gitignore": "dist/\nlinked\nout/\nalias\n" });
    symlinkSync(join(repo.dir, "src"), join(repo.dir, "alias"), "junction");
    const through = await tasks([{ name: "build", run: node("0"), writes: ["alias/a.js"] }], [], { GITHUB_ACTIONS: "true" });
    assert.equal(through.code, 2, through.stdout);
    assert.match(through.stderr, /alias\/a\.js leads through a link/);
    assert.equal(readFileSync(join(repo.dir, "src/a.js"), "utf8"), "tracked\n");

    repo.write("dist/deep/app.js", "old\n");
    symlinkSync(join(repo.dir, "src"), join(repo.dir, "dist/deep/alias"), "junction");
    const inner = await tasks([{ name: "build", run: node("0"), writes: ["dist/"] }], [], { GITHUB_ACTIONS: "true" });
    assert.match(inner.stdout, /removed old output dist/);
    assert.equal(existsSync(join(repo.dir, "dist")), false);
    assert.equal(readFileSync(join(repo.dir, "src/a.js"), "utf8"), "tracked\n");
  });

  test("denied: deleting an output folder that holds a clone or a linked work tree, however deep", async () => {
    for (const name of [".git", ".GIT"]) {
      repo.write(`dist/deep/tree/${name}`, "gitdir: elsewhere\n");
      repo.write("dist/deep/tree/work.txt", "mine\n");
      const result = await tasks([{ name: "build", run: node("0"), writes: ["dist/"] }], [], { GITHUB_ACTIONS: "true" });
      assert.equal(result.code, 2, result.stdout);
      assert.match(result.stderr, /holds a git repository/);
      assert.equal(readFileSync(join(repo.dir, "dist/deep/tree/work.txt"), "utf8"), "mine\n");
      rmSync(join(repo.dir, "dist"), { recursive: true, force: true });
    }
  });

  test("denied: a list of the tasks in place of a run, inside GitHub Actions", async () => {
    const list = [{ name: "build", run: node("0") }];
    assert.equal((await tasks(list, ["--list"], { GITHUB_ACTIONS: "true" })).code, 2);
    assert.equal((await tasks(list, ["--list"])).code, 0);
  });

  test("denied: one bad path among good ones, and then nothing at all is deleted", async () => {
    repo.write("dist/app.js", "old\n");
    repo.write("out/app.js", "old\n");
    const result = await tasks([{ name: "a", run: node("0"), writes: ["dist/"] }, { name: "b", run: node("0"), writes: ["out/", ".git/hooks"] }], [], { GITHUB_ACTIONS: "true" });
    assert.equal(result.code, 2);
    assert.ok(existsSync(join(repo.dir, "dist/app.js")) && existsSync(join(repo.dir, "out/app.js")), "a refusal must not leave half of the outputs deleted");
  });

  test("denied: deleting what git neither tracks nor ignores", async () => {
    repo.write("notes/draft.txt", "work of a person\n");
    const result = await tasks([{ name: "build", run: node("0"), writes: ["notes/"] }], [], { GITHUB_ACTIONS: "true" });
    assert.equal(result.code, 2, result.stdout);
    assert.match(result.stderr, /notes is neither tracked nor ignored by git.*\.gitignore/s);
    assert.ok(existsSync(join(repo.dir, "notes/draft.txt")));
  });

  test("denied: deleting an ignored folder that holds a file git shows, and other names of a place", async () => {
    repo.commit("an output with an exception", { ".gitignore": "out/*\n!out/keep.js\n*~*\n*:*\n" });
    repo.write("out/keep.js", "work of a person\n");
    const shown = await tasks([{ name: "build", run: node("0"), writes: ["out/"] }], [], { GITHUB_ACTIONS: "true" });
    assert.equal(shown.code, 2, shown.stdout);
    assert.match(shown.stderr, /holds files that git neither tracks nor ignores/);
    assert.ok(existsSync(join(repo.dir, "out/keep.js")));
    for (const path of ["GIT~1", ".git::$INDEX_ALLOCATION", "GIT~1/hooks"]) {
      const result = await tasks([{ name: "build", run: node("0"), writes: [path] }], [], { GITHUB_ACTIONS: "true" });
      assert.equal(result.code, 2, path);
      assert.ok(existsSync(join(repo.dir, ".git/HEAD")), path);
    }
  });

  test("denied: a task that runs after one which --groups left out", async () => {
    const result = await tasks([{ name: "pk build", group: "pk", run: node("0") }, { name: "api test", group: "api", run: node("0"), after: ["pk build"] }], ["--groups", "api"]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /api test runs after pk build, but pk build is not selected/);
  });
});

describe("scan: nothing read is never clean", () => {
  let repo;
  let first;
  before(() => {
    repo = new Repo();
    first = repo.commit("start", { "src/a.js": "1\n", "src/b.js": "2\n", "main.tf": "x\n", "README.md": "r\n" });
  });
  after(() => repo.remove());
  const tree = (args, env = {}) => run("scan.mjs", ["tree", "--image", "fake/scanner", "--proof", "Targets scanned: (\\d+)", ...args], { cwd: repo.dir, env: fake(env) });

  test("denied: --targets that matches no tracked file", async () => {
    const result = await tree(["--targets", "infra/*.tf", "--", "fake-scan"], { FAKE_MODE: "targets:0" });
    assert.equal(result.code, 2, result.stdout);
    assert.match(result.data.reasons.join("\n"), /--targets infra\/\*\.tf matches no tracked file/);
  });

  test("denied: a scan of nothing inside the allowed number of missing files", async () => {
    const result = await tree(["--max-missing", "5", "--", "fake-scan"], { FAKE_MODE: "targets:0" });
    assert.equal(result.code, 2, result.stdout);
    assert.match(result.data.reasons.join("\n"), /read 0 files, but 4 are there to read/);
  });

  test("denied: a secret in a file that git takes for binary", async () => {
    repo.write(".gitattributes", "*.dat -diff\n");
    repo.commit("attributes");
    const from = repo.git("rev-parse", "HEAD");
    repo.commit("data", { "keys.dat": "token = FAKESECRET_0123456789abcdef\n" });
    const result = await run("scan.mjs", ["secrets", "--range", `${from}..HEAD`, "--image", "fake/gitleaks"], { cwd: repo.dir, env: fake() });
    assert.equal(result.code, 1, result.stdout);
    assert.equal(result.data.commits.withAddedText, 1);
  });

  test("a change of the scanner's own rules in the scanned range is said loudly", async () => {
    const from = repo.git("rev-parse", "HEAD");
    repo.commit("allow something", { ".gitleaksignore": "abc:keys.dat:rule:1\n" });
    const result = await run("scan.mjs", ["secrets", "--range", `${from}..HEAD`, "--image", "fake/gitleaks"], { cwd: repo.dir, env: fake() });
    assert.match(result.stdout, /::warning title=Secret scan rules changed::\.gitleaksignore changed in the scanned range/);
    const quiet = await run("scan.mjs", ["secrets", "--range", `${first}..${from}`, "--image", "fake/gitleaks"], { cwd: repo.dir, env: fake() });
    assert.doesNotMatch(quiet.stdout, /Secret scan rules changed/);
  });
});

describe("gate, form \"jobs\": a job the configuration requires in every run", () => {
  let repo;
  before(() => {
    repo = new Repo();
    repo.config({ ...LANES, always: ["licences"] });
  });
  after(() => repo.remove());
  const plan = JSON.stringify({ mode: "changes", tree: "a".repeat(40), head: "b".repeat(40), started: Date.now(), jobs: { web: { run: false, reason: "x" }, api: { run: false, reason: "x" }, deep: { run: false, reason: "x" } } });
  const gate = (extra) => run("gate.mjs", [], { cwd: repo.dir, env: { NEEDS: JSON.stringify({ plan: { result: "success", outputs: { plan } }, web: { result: "skipped" }, api: { result: "skipped" }, deep: { result: "skipped" }, ...extra }) } });

  test("passes when it succeeded; denied when it is missing or skipped", async () => {
    assert.equal((await gate({ licences: { result: "success" } })).code, 0);
    assert.match((await gate({})).data.problems.join("\n"), /licences: this job always runs, but missing/);
    assert.match((await gate({ licences: { result: "skipped" } })).data.problems.join("\n"), /licences: this job always runs, but skipped/);
  });
});

test("the deploy template deploys everything when asked to", () => {
  const text = readFileSync(join(SCRIPTS, "..", "templates", "deploy.yml"), "utf8");
  // `a && '' || b` always gives b, because the empty text counts as false.
  assert.doesNotMatch(text, /&& '' \|\|/);
  assert.match(text, /BASE: \$\{\{ !inputs\.everything && steps\.last\.outputs\.sha \|\| '' \}\}/);
});

// The Python tests run as several tasks side by side. A test class that no task names would never run.
test("every Python test class is named by a task of this repository", () => {
  const tasks = readFileSync(join(ROOT, ".github", "fast-cicd.tasks.json"), "utf8");
  const classes = [...readFileSync(join(ROOT, "tests", "test_tools.py"), "utf8").matchAll(/^class (\w+Test)\(/gm)].map((match) => match[1]);
  assert.ok(classes.length >= 4);
  for (const name of classes) assert.ok(tasks.includes(`tests.test_tools.${name}"`), `no task runs ${name}`);
  assert.match(tasks, /test_ci_times\.py/);
});
