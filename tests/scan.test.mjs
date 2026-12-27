// A scan must fail when it finds something and when it did not read everything. The container
// engine is a stand-in that works with real git (tests/fake-engine.mjs); with FAST_CICD_TEST_DOCKER=1
// the same cases also run against the real, pinned scanner in Docker.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { FAKE_ENGINE, ROOT, Repo, run } from "./helpers.mjs";

const fake = (extra = {}) => ({ FAST_CICD_DOCKER: FAKE_ENGINE, ...extra });
const secrets = (repo, range, env = {}) => run("scan.mjs", ["secrets", "--range", range, "--image", "fake/gitleaks"], { cwd: repo.dir, env: fake(env) });

/** A history with a secret that exists only in the resolution of a merge commit. */
function withMergeSecret(repo, secret) {
  repo.commit("one", { "a.txt": "one\n" });
  repo.git("checkout", "-q", "-b", "side");
  repo.commit("side", { "b.txt": "side\n" });
  repo.git("checkout", "-q", "main");
  const before = repo.commit("main", { "c.txt": "main\n" });
  repo.git("merge", "-q", "--no-commit", "--no-ff", "side");
  repo.write("c.txt", `key = "${secret}"\n`);
  const merge = repo.commit("merge");
  return { before, merge };
}

describe("scan secrets", () => {
  let repo;
  before(() => {
    repo = new Repo();
    repo.commit("start", { "a.txt": "a\n" });
  });
  after(() => repo.remove());

  test("a clean range passes and reports how many commits were read", async () => {
    const base = repo.git("rev-parse", "HEAD");
    repo.commit("two", { "b.txt": "b\n" });
    repo.commit("three", { "c.txt": "c\n" });
    const result = await secrets(repo, `${base}..HEAD`);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.deepEqual(result.data.commits, { inRange: 2, withAddedText: 2, scanned: 2 });
  });

  test("a secret added in one commit and removed in the next is found", async () => {
    const base = repo.git("rev-parse", "HEAD");
    const added = repo.commit("add", { "conf.env": "TOKEN=FAKESECRET_1\n" });
    repo.commit("remove", { "conf.env": "TOKEN=\n" });
    const result = await secrets(repo, `${base}..HEAD`);
    assert.equal(result.code, 1);
    assert.equal(result.data.result, "leak");
    assert.deepEqual(result.data.findings, [{ rule: "fake-secret", file: "conf.env", line: 1, commit: added.slice(0, 12) }]);
    assert.doesNotMatch(result.stdout, /FAKESECRET_1/, "the value is never printed");
  });

  test("the whole history is scanned with --all, and the range can come from FAST_CICD_RANGE", async () => {
    const result = await run("scan.mjs", ["secrets", "--image", "fake/gitleaks"], { cwd: repo.dir, env: fake({ FAST_CICD_RANGE: "--all" }) });
    assert.equal(result.code, 1);
    assert.equal(result.data.commits.inRange, 5);
  });

  test("a scanner that read nothing fails, although it exits 0", async () => {
    const result = await secrets(repo, "HEAD~2..HEAD", { FAKE_MODE: "reads-nothing" });
    assert.equal(result.code, 2);
    assert.equal(result.data.result, "incomplete");
    assert.match(result.data.reasons.join(" "), /0 commits scanned, but 2 of the 2 in the range add text/);
  });

  test("a range git cannot read, a crashed engine and a missing engine fail", async () => {
    assert.equal((await secrets(repo, "nosuchref..HEAD")).code, 2);
    assert.equal((await secrets(repo, "HEAD")).code, 2);
    assert.equal((await secrets(repo, "HEAD~1..HEAD", { FAKE_MODE: "crash" })).code, 2);
    assert.equal((await secrets(repo, "HEAD~1..HEAD", { FAST_CICD_DOCKER: "no-such-engine-anywhere" })).code, 2);
  });

  test("an empty range is clean without starting a container", async () => {
    const result = await secrets(repo, "HEAD..HEAD", { FAST_CICD_DOCKER: "no-such-engine-anywhere" });
    assert.equal(result.code, 0);
    assert.equal(result.data.commits.inRange, 0);
  });

  test("a shallow clone is refused", async () => {
    const shallow = new Repo();
    try {
      shallow.git("fetch", "-q", "--depth", "1", `file://${repo.dir.replaceAll("\\", "/")}`, "main");
      shallow.git("checkout", "-q", "FETCH_HEAD");
      const result = await secrets(shallow, "--all");
      assert.equal(result.code, 2);
      assert.match(result.data.reason, /shallow/);
    } finally {
      shallow.remove();
    }
  });

  test("a secret that exists only in a merge commit is found, in a range and in the whole history", async () => {
    const merged = new Repo();
    try {
      const { before, merge } = withMergeSecret(merged, "FAKESECRET_MERGE");
      // Proof that the default view of git hides it: no diff is shown for the merge.
      assert.doesNotMatch(merged.git("log", "-p", "--all"), /FAKESECRET_MERGE/);
      for (const range of [`${before}..HEAD`, "--all"]) {
        const result = await secrets(merged, range);
        assert.equal(result.code, 1, range);
        assert.equal(result.data.findings[0].commit, merge.slice(0, 12));
      }
    } finally {
      merged.remove();
    }
  });

  test("every container gets a name of run, attempt and job, and cleanup removes what is left", async () => {
    const log = join(repo.dir, "..", `engine-${process.pid}.log`);
    await secrets(repo, "HEAD~1..HEAD", { FAKE_LOG: log, GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "2", GITHUB_JOB: "plan" });
    const result = await run("scan.mjs", ["cleanup"], { cwd: repo.dir, env: fake({ FAKE_LOG: log, FAKE_PS: "fast-cicd-77-2-plan-tree-1\nother", GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "2", GITHUB_JOB: "plan" }) });
    const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const started = calls.find((call) => call[0] === "run");
    assert.match(started[started.indexOf("--name") + 1], /^fast-cicd-77-2-plan-secrets-\d+$/);
    assert.ok(started.includes("none"), "no network for the scanner");
    assert.ok(!started.some((arg) => arg === "-v" || arg === "--volume" || arg === "--mount"), "nothing is bind-mounted");
    assert.match(result.stdout, /Removed 1 container\(s\) left by this job: fast-cicd-77-2-plan-tree-1/);
    assert.deepEqual(calls.at(-1), ["rm", "-f", "fast-cicd-77-2-plan-tree-1"]);
  });
});

describe("scan tree", () => {
  let repo;
  const tree = (args, env = {}) => run("scan.mjs", ["tree", "--image", "fake/scanner", ...args], { cwd: repo.dir, env: fake(env) });
  before(() => {
    repo = new Repo();
    const files = { "src/a.js": "1\n", "src/b.js": "2\n", "docs/日本語 ガイド.md": "3\n", "README.md": "4\n" };
    files[`deep/${"x".repeat(120)}/long-name.js`] = "5\n";
    repo.commit("start", files);
  });
  after(() => repo.remove());

  test("passes when every tracked file reached the scanner and it read them all", async () => {
    const result = await tree(["--proof", "Targets scanned: (\\d+)", "--", "fake-scan"]);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.deepEqual(result.data.files, { tracked: 5, inContainer: 5, targets: 5, scanned: 5 });
  });

  test("one file that did not reach the scanner fails and is named", async () => {
    const result = await tree(["--", "fake-scan"], { FAKE_MODE: "drop:src/b.js" });
    assert.equal(result.code, 2);
    assert.match(result.data.reasons[0], /1 tracked file\(s\) did not reach the scanner \(allowed: 0\): src\/b\.js/);
    assert.equal((await tree(["--max-missing", "1", "--", "fake-scan"], { FAKE_MODE: "drop:src/b.js" })).code, 0);
  });

  test("export-ignore cannot shrink the scan unseen", async () => {
    repo.commit("attributes", { ".gitattributes": "src/b.js export-ignore\n" });
    const result = await tree(["--", "fake-scan"]);
    assert.equal(result.code, 2);
    assert.match(result.data.reasons[0], /src\/b\.js.*export-ignore/);
    repo.git("rm", "-q", ".gitattributes");
    repo.commit("without");
  });

  test("a scanner that read nothing, or printed no count, fails although it exits 0", async () => {
    const none = await tree(["--proof", "Targets scanned: (\\d+)", "--", "fake-scan"], { FAKE_MODE: "targets:0" });
    assert.equal(none.code, 2);
    assert.match(none.data.reasons[0], /the scanner read 0 files, but 5 are tracked/);
    const silent = await tree(["--proof", "Targets scanned: (\\d+)", "--", "silent-scan"]);
    assert.equal(silent.code, 2);
    assert.match(silent.data.reasons[0], /printed no count/);
  });

  test("the limit is a fixed number of files, and --targets narrows what must be read", async () => {
    assert.equal((await tree(["--proof", "Targets scanned: (\\d+)", "--", "fake-scan"], { FAKE_MODE: "targets:4" })).code, 2);
    assert.equal((await tree(["--proof", "Targets scanned: (\\d+)", "--max-missing", "1", "--", "fake-scan"], { FAKE_MODE: "targets:4" })).code, 0);
    const narrowed = await tree(["--proof", "Targets scanned: (\\d+)", "--targets", "src/**", "--targets", "deep/**", "--", "fake-scan"], { FAKE_MODE: "targets:3" });
    assert.equal(narrowed.code, 0);
    assert.equal(narrowed.data.files.targets, 3);
  });

  test("the exit code of the scanner is passed on; 2 becomes 1 so it cannot read as incomplete", async () => {
    assert.equal((await tree(["--", "fake-scan"], { FAKE_MODE: "exit:1" })).code, 1);
    assert.equal((await tree(["--", "fake-scan"], { FAKE_MODE: "exit:2" })).code, 1);
    assert.equal((await tree(["--", "fake-scan"], { FAKE_MODE: "exit:7" })).data.result, "finding");
    assert.equal((await tree(["--", "fake-scan"], { FAST_CICD_DOCKER: "no-such-engine-anywhere" })).code, 2);
  });

  test("a report is copied out of the container without a mount", async () => {
    const result = await tree(["--copy", "/scan/report.json=report.out", "--", "fake-scan"]);
    assert.equal(result.code, 0);
    assert.equal(readFileSync(join(repo.dir, "report.out"), "utf8"), "report of 5 files");
  });
});

// The same denied cases against the real scanner. Needs Docker with Linux containers.
describe("scan against the pinned gitleaks image", { skip: process.env.FAST_CICD_TEST_DOCKER !== "1" && "set FAST_CICD_TEST_DOCKER=1 to run" }, () => {
  const image = /--image (ghcr\.io\/gitleaks\/gitleaks@sha256:[0-9a-f]{64})/.exec(readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8"))[1];
  // Put together at run time, so this file holds nothing a secret scanner reports.
  const planted = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
  const real = (repo, range) => run("scan.mjs", ["secrets", "--range", range, "--image", image], { cwd: repo.dir });

  test("clean history passes; a secret added and removed again is found", async () => {
    const repo = new Repo();
    try {
      const base = repo.commit("start", { "a.txt": "a\n" });
      repo.commit("two", { "b.txt": "b\n" });
      const clean = await real(repo, `${base}..HEAD`);
      assert.equal(clean.code, 0, clean.stdout + clean.stderr);
      assert.equal(clean.data.commits.scanned, 1);
      const added = repo.commit("add", { "conf.env": `token = "${planted}"\n` });
      repo.commit("remove", { "conf.env": "token =\n" });
      const leak = await real(repo, `${base}..HEAD`);
      assert.equal(leak.code, 1, leak.stdout + leak.stderr);
      assert.equal(leak.data.findings[0].commit, added.slice(0, 12));
      assert.doesNotMatch(leak.stdout + leak.stderr, new RegExp(planted));
    } finally {
      repo.remove();
    }
  });

  test("a secret only in a merge commit is found", async () => {
    const repo = new Repo();
    try {
      const { merge } = withMergeSecret(repo, planted);
      const result = await real(repo, "--all");
      assert.equal(result.code, 1, result.stdout + result.stderr);
      assert.equal(result.data.findings[0].commit, merge.slice(0, 12));
    } finally {
      repo.remove();
    }
  });

  test("the tree arrives complete in a real container, non-ASCII names included", async () => {
    const repo = new Repo();
    try {
      repo.commit("start", { "src/a.js": "1\n", "docs/日本語 ガイド.md": "2\n", "trang chủ/tiếng Việt.txt": "3\n" });
      const result = await run("scan.mjs", ["tree", "--image", image, "--proof", "files read: (\\d+)", "--", "sh", "-c", 'echo "files read: $(find . -type f | wc -l)"'], { cwd: repo.dir });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.deepEqual(result.data.files, { tracked: 3, inContainer: 3, targets: 3, scanned: 3 });
    } finally {
      repo.remove();
    }
  });
});
