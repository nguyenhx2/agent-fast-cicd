// checkout.mjs deletes files, so every test works in a throwaway repository of its own.
// done=true is a promise: the work tree is the wanted commit and nothing else, apart from --keep.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Repo, run } from "./helpers.mjs";

/**
 * A repository with two commits, `older` and `wanted`, that stands on `older`, as a workspace does
 * that an earlier run left behind.
 */
function workspace(t) {
  const repo = new Repo();
  const outside = mkdtempSync(join(tmpdir(), "fast-cicd-checkout-test-"));
  t.after(() => {
    repo.remove();
    rmSync(outside, { recursive: true, force: true, maxRetries: 5 });
  });
  const older = repo.commit("older", { ".gitignore": "deps/\nbuild/\n*.log\n", "src/app.txt": "old\n", "src/gone.txt": "old\n" });
  rmSync(join(repo.dir, "src/gone.txt"));
  const wanted = repo.commit("wanted", { "src/app.txt": "new\n", "src/added.txt": "new\n" });
  repo.git("checkout", "-q", "--detach", older);
  return {
    repo,
    older,
    wanted,
    has: (path) => existsSync(join(repo.dir, path)),
    read: (path) => readFileSync(join(repo.dir, path), "utf8"),
    head: () => repo.git("rev-parse", "HEAD"),
    /** Runs the script as a step of a job would; `done` is what the next step reads. */
    async checkout(sha, args = [], { env = {}, cwd = repo.dir } = {}) {
      const output = join(outside, "output");
      writeFileSync(output, "");
      const result = await run("checkout.mjs", args, { cwd, env: { GITHUB_ACTIONS: "true", GITHUB_SHA: sha, GITHUB_OUTPUT: output, ...env } });
      return { ...result, done: readFileSync(output, "utf8") };
    },
  };
}

function assertDone(space, result, sha = space.wanted) {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.done, "done=true\n", result.stdout);
  assert.equal(space.head(), sha);
  assert.equal(space.repo.git("status", "--porcelain", "--untracked-files=all"), "");
  assert.equal(space.read("src/app.txt"), "new\n");
  assert.equal(space.read("src/added.txt"), "new\n");
  assert.ok(!space.has("src/gone.txt"));
}

function assertFellBack(result, reason) {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.done, "done=false\n");
  assert.match(result.stdout, reason);
}

// ---------------------------------------------------------------- outside GitHub Actions

test("outside GitHub Actions it refuses and changes nothing", async (t) => {
  const space = workspace(t);
  space.repo.write("src/app.txt", "my uncommitted edit\n");
  space.repo.write("notes.txt", "my untracked file\n");
  space.repo.write("deps/lib.txt", "ignored\n");
  space.repo.write(".git/index.lock", "");
  // Unset, empty, and values that are not exactly "true".
  for (const env of [{ GITHUB_ACTIONS: undefined }, { GITHUB_ACTIONS: "" }, { GITHUB_ACTIONS: "false" }, { GITHUB_ACTIONS: "1" }]) {
    const result = await space.checkout(space.wanted, [], { env });
    assert.equal(result.code, 2, JSON.stringify(env));
    assert.match(result.stderr, /runs only inside GitHub Actions/);
    assert.equal(result.done, "", "no answer at all, so the checkout action runs");
    assert.equal(space.head(), space.older);
    assert.equal(space.read("src/app.txt"), "my uncommitted edit\n");
    assert.equal(space.read("notes.txt"), "my untracked file\n");
    assert.equal(space.read("deps/lib.txt"), "ignored\n");
    assert.ok(space.has(".git/index.lock"));
  }
});

// ---------------------------------------------------------------- the switch

test("it switches to the wanted commit and removes what earlier jobs left", async (t) => {
  const space = workspace(t);
  space.repo.write("stale.txt", "untracked\n");
  space.repo.write("src/deep/stale.txt", "untracked\n");
  space.repo.write("build/app.js", "ignored\n");
  space.repo.write("debug.log", "ignored\n");
  // A repository inside the work tree: `git clean` spares it unless told twice.
  space.repo.write("inner/file.txt", "x\n");
  space.repo.git("init", "-q", "inner");
  assertDone(space, await space.checkout(space.wanted));
  assert.deepEqual(readdirSync(space.repo.dir).sort(), [".git", ".gitignore", "src"]);
  assert.deepEqual(readdirSync(join(space.repo.dir, "src")).sort(), ["added.txt", "app.txt"]);
});

test("it also cleans when the work tree is at the wanted commit already", async (t) => {
  const space = workspace(t);
  space.repo.git("checkout", "-q", "--detach", space.wanted);
  space.repo.write("build/app.js", "left by the job before\n");
  assertDone(space, await space.checkout(space.wanted));
  assert.ok(!space.has("build"));
});

test("--keep paths survive, everything else that is ignored goes", async (t) => {
  const space = workspace(t);
  space.repo.write("deps/lib.txt", "expensive\n");
  space.repo.write("build/cache/entry", "expensive\n");
  space.repo.write("build/app.js", "stale\n");
  space.repo.write("debug.log", "stale\n");
  const result = await space.checkout(space.wanted, ["--keep", "deps", "--keep", "build/cache", "--keep", "absent"]);
  assertDone(space, result);
  assert.equal(space.read("deps/lib.txt"), "expensive\n");
  assert.equal(space.read("build/cache/entry"), "expensive\n");
  assert.ok(!space.has("build/app.js"));
  assert.ok(!space.has("debug.log"));
  assert.match(result.stdout, /kept deps, build\/cache\./);
});

test("a --keep path that git does not ignore makes the tree unclean: done=false", async (t) => {
  const space = workspace(t);
  space.repo.write("cache/entry", "not ignored\n");
  assertFellBack(await space.checkout(space.wanted, ["--keep", "cache"]), /not clean after the switch/);
});

test("stale lock files are removed", async (t) => {
  for (const lock of ["index.lock", "HEAD.lock", "config.lock", "shallow.lock"]) {
    const space = workspace(t);
    space.repo.write(`.git/${lock}`, "");
    const result = await space.checkout(space.wanted);
    assertDone(space, result);
    assert.match(result.stdout, new RegExp(`Removed a stale ${lock.replace(".", "\\.")}`));
    assert.ok(!space.has(`.git/${lock}`));
  }
});

// ---------------------------------------------------------------- falling back

test("a changed tracked file is never thrown away", async (t) => {
  const changes = {
    "edited": (repo) => repo.write("src/app.txt", "my edit\n"),
    "edited and staged": (repo) => { repo.write("src/app.txt", "my edit\n"); repo.git("add", "src/app.txt"); },
    "new and staged": (repo) => { repo.write("src/mine.txt", "my edit\n"); repo.git("add", "src/mine.txt"); },
    "deleted": (repo) => rmSync(join(repo.dir, "src/gone.txt")),
  };
  for (const [label, change] of Object.entries(changes)) {
    const space = workspace(t);
    change(space.repo);
    space.repo.write("stale.txt", "untracked\n");
    const before = space.repo.git("status", "--porcelain", "--untracked-files=all");
    assertFellBack(await space.checkout(space.wanted), /tracked files have changes \(1 path\(s\)\)/);
    assert.equal(space.repo.git("status", "--porcelain", "--untracked-files=all"), before, label);
    assert.equal(space.head(), space.older, label);
    if (label !== "deleted") assert.equal(space.read(label.startsWith("new") ? "src/mine.txt" : "src/app.txt"), "my edit\n");
  }
});

test("a commit that is not in the clone leaves the work tree alone", async (t) => {
  const space = workspace(t);
  space.repo.write("stale.txt", "untracked\n");
  space.repo.write("build/app.js", "ignored\n");
  assertFellBack(await space.checkout("0123456789abcdef0123456789abcdef01234567"), /commit 0123456789 is not in this clone/);
  assert.equal(space.head(), space.older);
  assert.equal(space.read("src/app.txt"), "old\n");
  assert.ok(space.has("stale.txt") && space.has("build/app.js"));
});

test("an id that is no commit is not used", async (t) => {
  const space = workspace(t);
  const tree = space.repo.git("rev-parse", `${space.wanted}^{tree}`);
  assertFellBack(await space.checkout(tree), /is not in this clone/);
  for (const id of ["", "main", space.wanted.slice(0, 10), `${space.wanted} --force`]) assertFellBack(await space.checkout(id), /no commit id/);
  assert.equal(space.head(), space.older);
});

test("a folder that is no git repository: done=false", async (t) => {
  const space = workspace(t);
  const plain = mkdtempSync(join(tmpdir(), "fast-cicd-plain-test-"));
  t.after(() => rmSync(plain, { recursive: true, force: true, maxRetries: 5 }));
  writeFileSync(join(plain, "file.txt"), "mine\n");
  assertFellBack(await space.checkout(space.wanted, [], { cwd: plain, env: { GIT_CEILING_DIRECTORIES: tmpdir() } }), /no git work tree/);
  assert.deepEqual(readdirSync(plain), ["file.txt"]);
});

test("a subfolder of a work tree: done=false, nothing is cleaned", async (t) => {
  const space = workspace(t);
  space.repo.write("src/stale.txt", "untracked\n");
  mkdirSync(join(space.repo.dir, "src/sub"));
  assertFellBack(await space.checkout(space.wanted, [], { cwd: join(space.repo.dir, "src") }), /not at the root/);
  assert.ok(space.has("src/stale.txt"));
  assert.equal(space.head(), space.older);
});

test("a repository with submodules: done=false", async (t) => {
  const space = workspace(t);
  mkdirSync(join(space.repo.dir, ".git/modules"));
  assertFellBack(await space.checkout(space.wanted), /submodules/);
  assert.equal(space.head(), space.older);
});

// ---------------------------------------------------------------- states in which git status is empty and the tree is still wrong

test("a sparse work tree is not taken for a complete one", async (t) => {
  const space = workspace(t);
  // What a job leaves behind that used the checkout action with `sparse-checkout`.
  space.repo.git("checkout", "-q", "main");
  const wanted = space.repo.commit("more", { "tests/one.txt": "1\n", "docs/two.txt": "2\n" });
  space.repo.git("sparse-checkout", "set", "docs");
  assert.ok(!space.has("tests/one.txt"));
  assert.equal(space.repo.git("status", "--porcelain"), "", "git calls this tree clean");
  assertFellBack(await space.checkout(wanted), /sparse/);
});

test("a changed file that git was told to overlook is not taken for clean", async (t) => {
  for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
    const space = workspace(t);
    space.repo.git("checkout", "-q", "--detach", space.wanted);
    space.repo.git("update-index", flag, "src/app.txt");
    space.repo.write("src/app.txt", "different\n");
    assert.equal(space.repo.git("status", "--porcelain"), "", "git calls this tree clean");
    assertFellBack(await space.checkout(space.wanted), /skip-worktree|assume-unchanged/);
    assert.equal(space.read("src/app.txt"), "different\n");
  }
});

test("--keep names one path from the root, not every folder of that name", async (t) => {
  const space = workspace(t);
  space.repo.write("build/cache", "wanted\n");
  space.repo.write("src/build/stale.js", "stale\n");
  // The spellings of one and the same path.
  for (const keep of ["build", "build/", "./build"]) {
    space.repo.write("src/build/stale.js", "stale\n");
    assertDone(space, await space.checkout(space.wanted, ["--keep", keep]));
    assert.equal(space.read("build/cache"), "wanted\n", keep);
    assert.ok(!space.has("src/build/stale.js"), keep);
  }
});

test("a commit that brings the first submodule is left to the action", async (t) => {
  const space = workspace(t);
  space.repo.git("checkout", "-q", "main");
  space.repo.write(".gitmodules", '[submodule "part"]\n\tpath = part\n\turl = ../part\n');
  space.repo.git("add", ".gitmodules");
  space.repo.git("update-index", "--add", "--cacheinfo", `160000,${space.older},part`);
  space.repo.git("commit", "-q", "-m", "submodule");
  const sha = space.head();
  space.repo.git("checkout", "-q", "--detach", space.older);
  assert.ok(!space.has(".gitmodules"));
  assertFellBack(await space.checkout(sha), /submodules/);
});

test("cleaning removes a linked folder in the work tree and leaves what it points to", async (t) => {
  const { repo, wanted, checkout, has } = workspace(t);
  const target = mkdtempSync(join(tmpdir(), "fast-cicd-linked-"));
  t.after(() => rmSync(target, { recursive: true, force: true, maxRetries: 5 }));
  writeFileSync(join(target, "precious.txt"), "keep\n");
  mkdirSync(join(repo.dir, "build"));
  symlinkSync(target, join(repo.dir, "build", "cache"), "junction"); // ignored, inside a folder that is cleaned
  symlinkSync(target, join(repo.dir, "stray"), "junction"); // untracked
  mkdirSync(join(repo.dir, "deps"));
  symlinkSync(target, join(repo.dir, "deps", "store"), "junction"); // inside a kept folder
  const result = await checkout(wanted, ["--keep", "deps"]);
  assert.match(result.done, /done=true/, result.stdout + result.stderr);
  assert.equal(has("build"), false);
  assert.equal(has("stray"), false);
  assert.ok(has("deps/store"), "a kept folder keeps its link");
  assert.equal(readFileSync(join(target, "precious.txt"), "utf8"), "keep\n");
});
