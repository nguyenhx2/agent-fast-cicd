// shards.mjs: the parts together are the whole suite, and `verify` turns red when they were not.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { run } from "./helpers.mjs";

/** A temp folder; `files` maps names to content, a list becomes one line per entry. */
function workspace(t, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fast-cicd-shards-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const write = (name, content) => writeFileSync(join(dir, name), Array.isArray(content) ? content.map((line) => `${line}\n`).join("") : typeof content === "string" ? content : JSON.stringify(content));
  for (const [name, content] of Object.entries(files)) write(name, content);
  return { dir, write, run: (args, input) => run("shards.mjs", args, { cwd: dir, input }) };
}

const TIMES = { "t/a": 8, "t/b": 7, "t/c": 6, "t/d": 5, "t/e": 4 };
const FILES = Object.keys(TIMES);
const lines = (text) => text.split(/\r?\n/).filter(Boolean);
const sorted = (list) => [...list].sort();

function assertRefused(result, pattern) {
  assert.equal(result.code, 2, result.stdout + result.stderr);
  assert.match(result.stderr, pattern);
  assert.equal(result.stdout, "", "nothing on standard output that a test command could take for a file list");
}

// ---------------------------------------------------------------- split

test("split: longest first into the emptiest part", async (t) => {
  const space = workspace(t, { list: FILES, "times.json": TIMES });
  const result = await space.run(["split", "--files", "list", "--times", "times.json", "--shards", "2"]);
  assert.equal(result.code, 0, result.stderr);
  // 8 | 7, then 6 to the 7, 5 to the 8, both at 13, and 4 to the first of them.
  assert.deepEqual(JSON.parse(result.stdout), {
    shards: [{ seconds: 17, files: ["t/a", "t/d", "t/e"] }, { seconds: 13, files: ["t/b", "t/c"] }],
    longestFile: { file: "t/a", seconds: 8 },
    withoutTime: [],
  });
});

test("split: every file lands in exactly one part, for any number of parts", async (t) => {
  const files = Array.from({ length: 23 }, (_, i) => `tests/part ${i % 4}/test_${i}.py`);
  // Every third file has no recorded time; two have the time 0.
  const times = Object.fromEntries(files.filter((_, i) => i % 3 !== 0).map((file, i) => [file, (i * 7) % 11]));
  const space = workspace(t, { list: files, "times.json": times });
  for (const count of [1, 2, 5, 23, 30]) {
    const result = await space.run(["split", "--files", "list", "--times", "times.json", "--shards", String(count)]);
    const division = JSON.parse(result.stdout);
    assert.equal(division.shards.length, count);
    assert.deepEqual(sorted(division.shards.flatMap((part) => part.files)), sorted(files), `${count} parts`);
    assert.deepEqual(sorted(division.withoutTime), sorted(files.filter((_, i) => i % 3 === 0)));
  }
});

test("split --index: the parts printed one by one are together the list", async (t) => {
  const space = workspace(t, { list: FILES, "times.json": TIMES });
  // More parts than files: the surplus ones print nothing.
  for (const count of [1, 3, 7]) {
    const printed = [];
    for (let index = 1; index <= count; index += 1) {
      const result = await space.run(["split", "--files", "list", "--times", "times.json", "--shards", String(count), "--index", String(index)]);
      assert.equal(result.code, 0, result.stderr);
      printed.push(...lines(result.stdout));
    }
    assert.deepEqual(sorted(printed), sorted(FILES), `${count} parts`);
  }
});

test("split: a file without a recorded time gets the median and is assigned", async (t) => {
  const space = workspace(t, { list: ["t/new", "t/a", "t/b", "t/c"], "times.json": { "t/a": 10, "t/b": 3, "t/c": 1, "t/deleted": 99 } });
  const result = JSON.parse((await space.run(["split", "--files", "list", "--times", "times.json", "--shards", "2"])).stdout);
  assert.deepEqual(result.withoutTime, ["t/new"]);
  assert.deepEqual(result.shards, [{ seconds: 10, files: ["t/a"] }, { seconds: 7, files: ["t/b", "t/new", "t/c"] }]);
});

test("split: without any times the files are spread evenly", async (t) => {
  const space = workspace(t, { list: FILES });
  const result = JSON.parse((await space.run(["split", "--files", "list", "--shards", "5"])).stdout);
  assert.deepEqual(result.shards.map((part) => part.files.length), [1, 1, 1, 1, 1]);
  assert.deepEqual(result.withoutTime, FILES);
});

test("split: the order of the list, its line ends and its path separators change nothing", async (t) => {
  // Equal times on purpose: ties are where the order of the list could leak in.
  const files = ["t/k", "t/b", "t/z", "t/a", "t/m", "t/c"];
  const space = workspace(t, { "times.json": { "t/k": 2, "t/b": 2, "t/z": 2, "t/a": 2 } });
  const args = ["split", "--files", "list", "--times", "times.json", "--shards", "3"];
  const seen = new Set();
  for (const variant of [files, [...files].reverse(), sorted(files), files.map((file) => file.replace("/", "\\")), `${files.join("\r\n")}\r\n\r\n`]) {
    space.write("list", variant);
    const result = await space.run(args);
    assert.equal(result.code, 0, result.stderr);
    const { shards } = JSON.parse(result.stdout);
    seen.add(JSON.stringify(shards));
  }
  assert.equal(seen.size, 1);
});

test("split: the list can come from standard input", async (t) => {
  const space = workspace(t, { "times.json": TIMES });
  const result = await space.run(["split", "--files", "-", "--times", "times.json", "--shards", "1", "--index", "1"], `${FILES.join("\n")}\n`);
  assert.deepEqual(sorted(lines(result.stdout)), sorted(FILES));
});

test("a file listed twice is refused, also when only the separator differs", async (t) => {
  const space = workspace(t, { list: ["t/a", "t/b", "t/a"], mixed: ["t/a", "t\\a"] });
  assertRefused(await space.run(["split", "--files", "list", "--shards", "2"]), /names a file twice: t\/a/);
  assertRefused(await space.run(["split", "--files", "mixed", "--shards", "2"]), /names a file twice: t\/a/);
  assertRefused(await space.run(["verify", "--files", "list", "--ran", "list"]), /names a file twice: t\/a/);
});

test("an empty list is refused by every command", async (t) => {
  const space = workspace(t, { list: "\n  \n" });
  assertRefused(await space.run(["split", "--files", "list", "--shards", "2"]), /empty/);
  assertRefused(await space.run(["suggest", "--files", "list"]), /empty/);
  assertRefused(await space.run(["verify", "--files", "list", "--ran", "list"]), /empty/);
});

test("bad --shards and --index are refused", async (t) => {
  const space = workspace(t, { list: FILES });
  const split = ["split", "--files", "list"];
  assertRefused(await space.run(split), /--shards must be/);
  for (const value of ["0", "-1", "1.5", "two", ""]) assertRefused(await space.run([...split, "--shards", value]), /--shards must be/);
  for (const value of ["0", "4", "-1", "1.5", "one", ""]) assertRefused(await space.run([...split, "--shards", "3", "--index", value]), /--index must be between 1 and 3/);
});

test("a missing list, broken times and an unknown command are refused", async (t) => {
  const space = workspace(t, { list: FILES, "broken.json": "{", "text.json": { "t/a": "8s" }, "negative.json": { "t/a": -1 } });
  assertRefused(await space.run(["split", "--shards", "2"]), /--files <list> is needed/);
  assertRefused(await space.run(["split", "--files", "absent", "--shards", "2"]), /cannot read absent/);
  for (const name of ["broken.json", "absent.json"]) assertRefused(await space.run(["split", "--files", "list", "--shards", "2", "--times", name]), new RegExp(`cannot read ${name}`));
  for (const name of ["text.json", "negative.json"]) assertRefused(await space.run(["split", "--files", "list", "--shards", "2", "--times", name]), /time of t\/a is not a number of seconds/);
  assertRefused(await space.run(["divide", "--files", "list"]), /usage/);
  assertRefused(await space.run([]), /usage/);
});

// ---------------------------------------------------------------- suggest

test("suggest names the longest file as the floor and stops where more parts buy nothing", async (t) => {
  // 40 seconds in all, 10 of them in one file: from four parts on the longest part is that file.
  const times = { "t/slow": 10, ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`t/${i}`, 1])) };
  const space = workspace(t, { list: Object.keys(times), "times.json": times });
  const result = await space.run(["suggest", "--files", "list", "--times", "times.json"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /the longest file is t\/slow with 10s\. No number of parts gets below that/);
  assert.equal(result.data.longestFile.file, "t/slow");
  assert.equal(result.data.longestFile.seconds, 10);
  assert.equal(result.data.totalSeconds, 40);
  assert.equal(result.data.enough, 4);
  assert.deepEqual(result.data.table.slice(0, 5), [40, 20, 14, 10, 10].map((longestPartSeconds, i) => ({ shards: i + 1, longestPartSeconds })));
  assert.equal(result.data.table.length, 12);
});

test("suggest: `enough` is the first number of parts within a tenth of the longest file", async (t) => {
  const suites = [TIMES, { "t/only": 5 }, { "t/a": 100, "t/b": 55, "t/c": 54 }, Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`t/${i}`, 3 + (i % 4)]))];
  for (const times of suites) {
    const space = workspace(t, { list: Object.keys(times), "times.json": times });
    const { data } = await space.run(["suggest", "--files", "list", "--times", "times.json"]);
    const floor = Math.max(...Object.values(times));
    const first = data.table.find((row) => row.longestPartSeconds <= floor * 1.1);
    assert.equal(data.enough, first.shards, JSON.stringify(times));
    assert.ok(data.table.every((row) => row.longestPartSeconds >= floor), "no part is shorter than the longest file");
  }
});

test("suggest does not call a number of parts enough when --max stopped it early", async (t) => {
  const space = workspace(t, { list: Array.from({ length: 10 }, (_, i) => `t/${i}`) });
  const result = await space.run(["suggest", "--files", "list", "--max", "2"]);
  assert.equal(result.data.table[1].longestPartSeconds, 5);
  assert.equal(result.data.enough, null);
  assert.doesNotMatch(result.stdout, /no longer shorten/);
});

test("suggest refuses a bad --max", async (t) => {
  const space = workspace(t, { list: FILES });
  for (const value of ["many", "0", "2.5", ""]) assertRefused(await space.run(["suggest", "--files", "list", "--max", value]), /--max must be/);
});

// ---------------------------------------------------------------- verify

test("verify passes when every file ran once", async (t) => {
  const space = workspace(t, { list: FILES, one: ["t/a", "t/d"], two: ["t\\e", "t/b", "t/c"], three: "" });
  const result = await space.run(["verify", "--files", "list", "--ran", "one", "--ran", "two", "--ran", "three"]);
  assert.equal(result.code, 0, result.stdout);
  assert.deepEqual(result.data, { ok: true, files: 5, parts: 3, missing: [], twice: [], unexpected: [] });
});

test("verify passes on exactly what split handed out", async (t) => {
  const space = workspace(t, { list: FILES, "times.json": TIMES });
  const ran = [];
  for (const index of ["1", "2", "3"]) {
    const part = await space.run(["split", "--files", "list", "--times", "times.json", "--shards", "3", "--index", index]);
    space.write(`ran-${index}`, part.stdout);
    ran.push("--ran", `ran-${index}`);
  }
  assert.equal((await space.run(["verify", "--files", "list", ...ran])).code, 0);
  // The report of one part is lost: its files count as not run.
  const lost = await space.run(["verify", "--files", "list", ...ran.slice(2)]);
  assert.equal(lost.code, 1);
  assert.ok(lost.data.missing.length > 0);
});

test("verify fails for a file no part ran", async (t) => {
  const space = workspace(t, { list: FILES, one: ["t/a", "t/d"], two: ["t/b", "t/c"] });
  const result = await space.run(["verify", "--files", "list", "--ran", "one", "--ran", "two"]);
  assert.equal(result.code, 1);
  assert.deepEqual(result.data, { ok: false, files: 5, parts: 2, missing: ["t/e"], twice: [], unexpected: [] });
  assert.match(result.stdout, /::error::no part ran t\/e/);
});

test("verify fails for a file that ran in two parts", async (t) => {
  const space = workspace(t, { list: FILES, one: ["t/a", "t/d", "t/b"], two: ["t/b", "t/c", "t/e"] });
  const result = await space.run(["verify", "--files", "list", "--ran", "one", "--ran", "two"]);
  assert.equal(result.code, 1);
  assert.deepEqual(result.data, { ok: false, files: 5, parts: 2, missing: [], twice: ["t/b"], unexpected: [] });
  assert.match(result.stdout, /t\/b ran in 2 parts: one, two/);
});

test("verify fails for a file that ran but is not in the list", async (t) => {
  const space = workspace(t, { list: FILES, one: ["t/a", "t/d", "t/b"], two: ["t/c", "t/e", "t/extra"] });
  const result = await space.run(["verify", "--files", "list", "--ran", "one", "--ran", "two"]);
  assert.equal(result.code, 1);
  assert.deepEqual(result.data, { ok: false, files: 5, parts: 2, missing: [], twice: [], unexpected: ["t/extra"] });
});

test("verify names every kind of problem in one run", async (t) => {
  const space = workspace(t, { list: FILES, one: ["t/a", "t/b"], two: ["t/b", "t/extra"] });
  const { code, data } = await space.run(["verify", "--files", "list", "--ran", "one", "--ran", "two"]);
  assert.equal(code, 1);
  assert.deepEqual([data.missing, data.twice, data.unexpected], [["t/c", "t/d", "t/e"], ["t/b"], ["t/extra"]]);
});

test("verify without a report, or with one that is not there, is refused", async (t) => {
  const space = workspace(t, { list: FILES });
  assertRefused(await space.run(["verify", "--files", "list"]), /at least one --ran/);
  assertRefused(await space.run(["verify", "--files", "list", "--ran", "list", "--ran", "absent"]), /cannot read absent/);
});

test("verify reads every report after one --ran, as `--ran <file>...` says", async (t) => {
  const space = workspace(t, { list: FILES, all: FILES, one: ["t/a", "t/d"], two: ["t/b", "t/c", "t/e"], more: ["t/b", "t/extra"] });
  const right = await space.run(["verify", "--files", "list", "--ran", "one", "two"]);
  assert.equal(right.code, 0, right.stdout);
  assert.equal(right.data.parts, 2);
  const wrong = await space.run(["verify", "--files", "list", "--ran", "all", "more"]);
  assert.equal(wrong.code, 1);
  assert.deepEqual([wrong.data.twice, wrong.data.unexpected], [["t/b"], ["t/extra"]]);
});
