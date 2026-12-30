// tasks.mjs: the order follows the declarations, every failure is reported, and nothing ends green
// that did not run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cleanEnv, run, SCRIPTS } from "./helpers.mjs";

// The program the tasks run: `node step.mjs <name> <action>...`. It uses no quotes and no spaces in
// its arguments, so the same command line works in cmd.exe and in sh. Start and end of every step
// are appended to events.log, whose line order is the order in which things happened.
const STEP = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
const [name, ...actions] = process.argv.slice(2);
const note = (what) => appendFileSync("events.log", name + " " + what + "\\n");
const events = () => readFileSync("events.log", "utf8").split("\\n");
note("start");
for (const action of actions) {
  const at = action.indexOf(":");
  const [verb, value] = [action.slice(0, at), action.slice(at + 1)];
  if (verb === "wait") await sleep(Number(value));
  if (verb === "say") for (let i = 1; i <= Number(value); i += 1) console.log(name + " line " + i);
  if (verb === "write") {
    mkdirSync(dirname(value), { recursive: true });
    writeFileSync(value, name);
  }
  if (verb === "need" && !existsSync(value)) {
    console.log(value + " is not there yet");
    process.exit(1);
  }
  // Holds a place alone: a second holder at the same time finds the folder and fails.
  if (verb === "hold") {
    mkdirSync("held-" + value);
    await sleep(300);
    rmdirSync("held-" + value);
  }
  // Ends only when the other step has started as well, which proves that both ran side by side.
  if (verb === "meet") {
    const until = Date.now() + 30000;
    while (!events().includes(value + " start")) {
      if (Date.now() > until) {
        console.log(value + " never started beside " + name);
        process.exit(1);
      }
      await sleep(20);
    }
  }
  if (verb === "exit") {
    note("end");
    process.exit(Number(value));
  }
}
note("end");
`;

/** A temp folder with step.mjs and a runner for a list of tasks in it. */
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "fast-cicd-tasks-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  writeFileSync(join(dir, "step.mjs"), STEP);
  return {
    dir,
    has: (path) => existsSync(join(dir, path)),
    events: () => (existsSync(join(dir, "events.log")) ? readFileSync(join(dir, "events.log"), "utf8").split("\n").filter(Boolean) : []),
    run(tasks, args = [], env = {}) {
      writeFileSync(join(dir, "tasks.json"), JSON.stringify({ tasks }));
      // Eight at a time unless a test says otherwise, so that overlap is possible on a small machine too.
      const jobs = args.includes("--jobs") ? [] : ["--jobs", "8"];
      return run("tasks.mjs", ["--config", "tasks.json", "--logs", "logs", ...jobs, ...args], { cwd: dir, env });
    },
  };
}

const step = (name, actions = "", more = {}) => ({ name, run: `node step.mjs ${name} ${actions}`.trim(), ...more });
const statuses = (result) => Object.fromEntries(result.data.tasks.map((task) => [task.name, task.status]));

/** The list was refused: exit 2, the reason is named, and no task was started. */
function assertRefused(space, result, pattern) {
  assert.equal(result.code, 2, result.stdout + result.stderr);
  assert.match(result.stderr, pattern);
  assert.deepEqual(space.events(), [], "nothing may run when the list is refused");
}

// ---------------------------------------------------------------- order from reads and writes

test("a reader starts only after the writer of its input has finished", async (t) => {
  const space = workspace(t);
  const result = await space.run([
    step("writer", "wait:600 write:dist/late.txt", { writes: ["dist/"] }),
    step("reader", "need:dist/late.txt", { reads: ["dist/late.txt"] }),
    step("folder-reader", "need:dist/late.txt", { reads: ["./dist/"] }),
  ]);
  assert.equal(result.code, 0, result.stdout);
  const events = space.events();
  assert.deepEqual(events.slice(0, 2), ["writer start", "writer end"]);
  assert.deepEqual(statuses(result), { writer: "passed", reader: "passed", "folder-reader": "passed" });
});

test("the same two tasks without the declaration do overlap, so the test above can fail", async (t) => {
  const space = workspace(t);
  const result = await space.run([step("writer", "meet:reader wait:1000 write:dist/late.txt", { writes: ["dist/"] }), step("reader", "need:dist/late.txt")]);
  assert.equal(result.code, 1);
  assert.deepEqual(statuses(result), { writer: "passed", reader: "failed" });
});

test("a whole chain waits step by step", async (t) => {
  const space = workspace(t);
  const result = await space.run([
    step("one", "wait:200 write:a/one.txt", { writes: ["a/"] }),
    step("two", "need:a/one.txt wait:200 write:b/two.txt", { reads: ["a/"], writes: ["b/"] }),
    step("three", "need:b/two.txt", { reads: ["b/two.txt"] }),
    step("last", "", { after: ["three"] }),
  ]);
  assert.equal(result.code, 0, result.stdout);
  assert.deepEqual(space.events(), ["one start", "one end", "two start", "two end", "three start", "three end", "last start", "last end"]);
});

test("`after` holds a task back without any reads or writes", async (t) => {
  const space = workspace(t);
  const result = await space.run([step("late", "", { after: ["first"] }), step("first", "wait:300")]);
  assert.equal(result.code, 0, result.stdout);
  assert.deepEqual(space.events(), ["first start", "first end", "late start", "late end"]);
});

test("tasks that write the same place never overlap, while others run beside them", async (t) => {
  const space = workspace(t);
  const result = await space.run([
    step("folder-a", "hold:out write:out/a.txt", { writes: ["out/"] }),
    step("folder-b", "hold:out write:out/b.txt", { writes: ["out/"] }),
    step("file-in-it", "hold:out write:out/c.txt", { writes: ["out/c.txt"] }),
    // These two finish only when both run at the same time: the runner did work side by side.
    step("left", "meet:right", { writes: [] }),
    step("right", "meet:left"),
  ]);
  assert.equal(result.code, 0, result.stdout);
  const own = space.events().filter((event) => /^(folder|file)/.test(event));
  assert.equal(own.length, 6);
  for (let i = 0; i < own.length; i += 2) {
    assert.equal(own[i].replace(/ start$/, ""), own[i + 1].replace(/ end$/, ""), `overlap in ${own.join(", ")}`);
  }
});

test("--jobs 1 runs one task at a time", async (t) => {
  const space = workspace(t);
  const result = await space.run([step("a", "hold:machine"), step("b", "hold:machine"), step("c", "hold:machine")], ["--jobs", "1"]);
  assert.equal(result.code, 0, result.stdout);
  assert.equal(space.events().length, 6);
});

// ---------------------------------------------------------------- failures

test("one run reports every failure: waiting tasks do not run, independent ones do", async (t) => {
  const space = workspace(t);
  const result = await space.run([
    // The output exists although the task failed: its reader must stay away all the same.
    step("build", "write:dist/half.txt exit:3", { writes: ["dist/"] }),
    step("check", "need:dist/half.txt", { reads: ["dist/"], writes: ["report/"] }),
    step("publish", "", { reads: ["report/"] }),
    step("lint", "wait:400"),
    step("types", "wait:200 exit:1"),
  ]);
  assert.equal(result.code, 1);
  assert.equal(result.data.ok, false);
  assert.deepEqual(statuses(result), { build: "failed", check: "not run", publish: "not run", lint: "passed", types: "failed" });
  assert.equal(result.data.tasks.find((task) => task.name === "build").why, "exit code 3");
  const started = space.events().filter((event) => event.endsWith(" start")).sort();
  assert.deepEqual(started, ["build start", "lint start", "types start"]);
});

test("a declared output that was not produced fails the task and stops its readers", async (t) => {
  const space = workspace(t);
  const result = await space.run([
    step("build", "write:dist/a.txt", { writes: ["dist/a.txt", "dist/b.txt"] }),
    step("check", "", { reads: ["dist/b.txt"] }),
  ]);
  assert.equal(result.code, 1);
  assert.deepEqual(statuses(result), { build: "failed", check: "not run" });
  assert.equal(result.data.tasks[0].why, "declared output missing: dist/b.txt");
  assert.match(result.stdout, /declared output missing: dist\/b\.txt/);
});

test("a command that does not exist is a failure", async (t) => {
  const space = workspace(t);
  const result = await space.run([{ name: "ghost", run: "no-such-program-of-this-test" }]);
  assert.equal(result.code, 1);
  assert.deepEqual(statuses(result), { ghost: "failed" });
});

// ---------------------------------------------------------------- lists that are refused

test("a reader listed before its writer is refused", async (t) => {
  const space = workspace(t);
  const result = await space.run([step("reader", "", { reads: ["dist/app.js"] }), step("writer", "write:dist/app.js", { writes: ["dist/"] })]);
  assertRefused(space, result, /reader reads what writer writes, but is listed before it/);
});

test("an unknown name in `after` is refused", async (t) => {
  const space = workspace(t);
  assertRefused(space, await space.run([step("a", "", { after: ["nobody"] })]), /a: waits for unknown task nobody/);
});

test("a cycle through `after` is refused, alone or together with reads", async (t) => {
  const space = workspace(t);
  assertRefused(space, await space.run([step("a", "", { after: ["b"] }), step("b", "", { after: ["a"] }), step("c")]), /wait for each other: a, b$/m);
  assertRefused(space, await space.run([step("w", "", { writes: ["dist/"], after: ["r"] }), step("r", "", { reads: ["dist/"] })]), /wait for each other: w, r$/m);
  assertRefused(space, await space.run([step("self", "", { after: ["self"] })]), /wait for each other: self$/m);
});

test("two tasks with one name are refused", async (t) => {
  const space = workspace(t);
  assertRefused(space, await space.run([step("same"), step("same")]), /task name same is used twice/);
});

test("an empty list, a missing file and a task without a command are refused", async (t) => {
  const space = workspace(t);
  assertRefused(space, await space.run([]), /at least one task/);
  assertRefused(space, await space.run([{ name: "idle", run: " " }]), /idle: "run" must be a command line/);
  assertRefused(space, await run("tasks.mjs", ["--config", "absent.json"], { cwd: space.dir }), /cannot read absent\.json/);
});

// ---------------------------------------------------------------- --groups

const GROUPED = [
  step("shared"),
  step("web-build", "write:web/app.js", { group: "web", writes: ["web/"] }),
  step("web-check", "need:web/app.js", { group: "web", reads: ["web/"] }),
  step("api-check", "", { group: "api" }),
  step("docs-check", "", { group: "docs" }),
];

test("--groups runs the named groups plus the tasks without a group", async (t) => {
  const one = workspace(t);
  const web = await one.run(GROUPED, ["--groups", "web"]);
  assert.equal(web.code, 0, web.stdout);
  assert.deepEqual(statuses(web), { shared: "passed", "web-build": "passed", "web-check": "passed" });
  assert.ok(!one.events().some((event) => /^(api|docs)/.test(event)));

  const two = workspace(t);
  const both = await two.run(GROUPED, ["--groups", "api, docs"]);
  assert.equal(both.code, 0, both.stdout);
  assert.deepEqual(statuses(both), { shared: "passed", "api-check": "passed", "docs-check": "passed" });
});

test("a selected task that reads what an unselected task writes is refused, even with old output there", async (t) => {
  const space = workspace(t);
  const tasks = [step("build", "write:dist/app.js", { group: "build", writes: ["dist/"] }), step("check", "need:dist/app.js", { group: "check", reads: ["dist/"] })];
  assert.equal((await space.run(tasks)).code, 0);
  rmSync(join(space.dir, "events.log"));
  assert.ok(space.has("dist/app.js"));
  assertRefused(space, await space.run(tasks, ["--groups", "check"]), /check reads what build writes, but build is not selected \(group build\)/);
});

test("a group that no task has is refused: a job that runs nothing would be green", async (t) => {
  const space = workspace(t);
  for (const tasks of [GROUPED, GROUPED.filter((task) => task.group)]) {
    for (const groups of ["wbe", "web,wbe"]) assertRefused(space, await space.run(tasks, ["--groups", groups]), /no task has the group wbe/);
    // What an unset variable in the workflow becomes.
    for (const groups of ["", ","]) assertRefused(space, await space.run(tasks, ["--groups", groups]), /--groups names no group/);
  }
});

// ---------------------------------------------------------------- output

test("a passed task prints one line, a failed one the end of its log; the full logs are kept", async (t) => {
  const space = workspace(t);
  const summary = join(space.dir, "summary.md");
  const result = await space.run([step("quiet", "say:30"), step("loud", "say:100 exit:1")], ["--tail", "5"], { GITHUB_STEP_SUMMARY: summary });
  assert.equal(result.code, 1);
  const lines = result.stdout.split(/\r?\n/);
  assert.equal(lines.filter((line) => /^passed\s+quiet\s/.test(line)).length, 1);
  assert.ok(!lines.some((line) => line.startsWith("quiet line")), "the log of a passed task stays out of the output");
  assert.deepEqual(lines.filter((line) => line.startsWith("loud line")), [96, 97, 98, 99, 100].map((n) => `loud line ${n}`));
  assert.match(result.stdout, /95 earlier line\(s\) in /);
  assert.match(result.stdout, /::error title=loud::exit code 1/);
  const logs = readdirSync(join(space.dir, "logs")).map((name) => readFileSync(join(space.dir, "logs", name), "utf8"));
  assert.ok(logs.some((log) => /^quiet line 1\r?\n[^]*quiet line 30\r?\n$/.test(log)));
  assert.ok(logs.some((log) => /^loud line 1\r?\n[^]*loud line 100\r?\n$/.test(log)));
  const table = readFileSync(summary, "utf8");
  assert.match(table, /\| quiet \| passed \|/);
  assert.match(table, /\| loud \| failed \(exit code 1\) \|/);
});

test("the FAST_CICD_TASKS line lists every task with its status", async (t) => {
  const space = workspace(t);
  const result = await space.run([step("good"), step("bad", "exit:1", { writes: ["x"] }), step("held", "", { reads: ["x"] })]);
  assert.equal(result.stdout.split("\n").filter((line) => line.startsWith("FAST_CICD_TASKS ")).length, 1);
  assert.deepEqual(result.data.tasks.map(({ name, status }) => [name, status]), [["good", "passed"], ["bad", "failed"], ["held", "not run"]]);
  assert.ok(result.data.tasks.every((task) => typeof task.seconds === "number"));
  const passed = await workspace(t).run([step("good")]);
  assert.equal(passed.data.ok, true);
});

test("--list prints the order and runs nothing", async (t) => {
  const space = workspace(t);
  const result = await space.run([
    step("build", "write:dist/a", { writes: ["dist/"] }),
    step("check", "", { reads: ["dist/a"] }),
    step("rebuild", "write:dist/b", { writes: ["dist/"], after: ["check"] }),
  ], ["--list"]);
  assert.equal(result.code, 0, result.stderr);
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.deepEqual(lines.map((line) => line.split("  ")[0]), ["build", "check", "rebuild"]);
  assert.match(lines[1], /after: build/);
  assert.match(lines[2], /after: check/);
  assert.match(lines[0], /never together with: rebuild/);
  assert.deepEqual(space.events(), []);
  assert.ok(!space.has("dist"));
});

test("every task keeps a log of its own, also when only punctuation tells the names apart", async (t) => {
  const space = workspace(t);
  const result = await space.run([{ name: "a: b", run: "node step.mjs one say:1" }, { name: "a/b", run: "node step.mjs two say:1" }]);
  assert.equal(result.code, 0, result.stdout);
  const logs = readdirSync(join(space.dir, "logs")).map((name) => readFileSync(join(space.dir, "logs", name), "utf8").trim());
  assert.deepEqual(logs.sort(), ["one line 1", "two line 1"]);
});

// ---------------------------------------------------------------- mistakes that would lose the order

test("a --jobs that is no whole number is refused", async (t) => {
  const space = workspace(t);
  for (const value of ["two", "0", "-1", "1.5", ""]) assertRefused(space, await space.run([step("a"), step("b")], ["--jobs", value]), /--jobs must be/);
});

test("a folder keeps its order with and without the slash at its end", async (t) => {
  for (const [writes, reads] of [["dist", "dist/late.txt"], ["dist/", "dist"], ["dist", "dist/"], ["dist/late.txt", "dist/"], ["dist/late.txt", "dist"]]) {
    const space = workspace(t);
    const result = await space.run([step("build", "wait:200 write:dist/late.txt", { writes: [writes] }), step("check", "need:dist/late.txt", { reads: [reads] })]);
    assert.equal(result.code, 0, `writes ${writes}, reads ${reads}: ${result.stdout}`);
    assert.deepEqual(space.events(), ["build start", "build end", "check start", "check end"]);
  }
  // A name that only begins the same is another place.
  const listed = await workspace(t).run([step("build", "", { writes: ["dist"] }), step("check", "", { reads: ["dist-old/a"] })], ["--list"]);
  assert.doesNotMatch(listed.stdout, /after:/);
});

test("a task whose predecessor did not run is reported as not run, whatever the order of the list", async (t) => {
  const space = workspace(t);
  const result = await space.run([step("last", "", { after: ["middle"] }), step("middle", "", { after: ["first"] }), step("first", "exit:1")]);
  assert.equal(result.code, 1);
  assert.deepEqual(statuses(result), { last: "not run", middle: "not run", first: "failed" });
});

// ---------------------------------------------------------------- found by these tests, then repaired

test("a task that reads the whole repository waits for every writer", async (t) => {
  for (const place of ["./", "."]) {
    const space = workspace(t);
    const result = await space.run([step("build", "wait:200 write:dist/a.js", { writes: ["dist/"] }), step("lint", "", { reads: [place] })], ["--list"]);
    assert.ok(result.code === 2 || /^lint .*after: build/m.test(result.stdout), `reads ${place}: ${result.stdout}`);
  }
});

test("a misspelled declaration is refused", async (t) => {
  const space = workspace(t);
  assertRefused(space, await space.run([step("build", "", { write: ["dist/"] }), step("check", "", { reads: ["dist/"] })]), /write/);
});

test("--groups given twice does not select everything", async (t) => {
  const space = workspace(t);
  const result = await space.run(GROUPED, ["--groups", "web", "--groups", "api"]);
  assert.ok(result.code === 2 || !space.events().includes("docs-check start"), result.stdout);
});

// A shell without job control starts `command &` with SIGINT ignored, and every program below
// inherits that. A test that stops a program with Ctrl+C then fails only in the background.
test("a task gets Ctrl+C as usual, also when tasks.mjs itself runs behind &", { skip: process.platform === "win32" }, (t) => {
  const { dir } = workspace(t);
  writeFileSync(join(dir, "probe.sh"), "kill -INT $$\necho ignored\n");
  writeFileSync(join(dir, "task.sh"), "sh probe.sh || echo stopped\n");
  writeFileSync(join(dir, "tasks.json"), JSON.stringify({ tasks: [{ name: "probe", run: "sh task.sh" }] }));
  const behind = (command) => spawnSync("sh", ["-c", `${command} & wait $!`], { cwd: dir, encoding: "utf8", env: cleanEnv({ KIT: join(SCRIPTS, "tasks.mjs") }) });
  assert.match(behind("sh probe.sh").stdout, /ignored/, "the trap itself");
  behind('node "$KIT" --config tasks.json --logs logs');
  assert.equal(readFileSync(join(dir, "logs", "01-probe.log"), "utf8").trim(), "stopped");
});

test("without --logs only a failed run leaves its logs, each run in a folder of its own", async (t) => {
  const space = workspace(t);
  const temp = join(space.dir, "temp");
  mkdirSync(temp);
  const start = (tasks) => {
    writeFileSync(join(space.dir, "tasks.json"), JSON.stringify({ tasks }));
    return run("tasks.mjs", ["--config", "tasks.json"], { cwd: space.dir, env: { RUNNER_TEMP: temp } });
  };
  assert.equal((await start([step("fine", "say:3")])).code, 0);
  assert.equal((await start([step("lost", "", { after: ["nobody"] })])).code, 2);
  assert.deepEqual(readdirSync(temp), [], "a passed run and a refused one leave nothing");
  for (const count of [1, 2]) {
    const result = await start([step("fine"), step("bad", "say:100 exit:3")]);
    assert.equal(result.code, 1);
    const folders = readdirSync(temp);
    assert.equal(folders.length, count);
    const named = /Logs: (.*)$/m.exec(result.stdout)[1].trim();
    assert.deepEqual(readdirSync(named).sort(), ["01-fine.log", "02-bad.log"]);
    assert.match(readFileSync(join(named, "02-bad.log"), "utf8"), /^bad line 1$/m);
  }
});
