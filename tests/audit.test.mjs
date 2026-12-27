// audit.mjs: a sound workflow passes, and each way to a wrong green, made by one single change to that
// workflow, turns the audit red under the name of its rule.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { ROOT, run } from "./helpers.mjs";

const PIN = "3d3c42e5aac5ba805825da76410c181273ba90b1";

/** The shape of this repository's own workflow, small. No error and no warning. */
const SOUND = `name: ci

# The workflow always starts; plan decides per job, gate is the one result to read.
on:
  push:
    branches: [main]
  pull_request:
  schedule:
    # Sunday: every job.
    - cron: "17 3 * * 0"
  workflow_dispatch:
    inputs:
      mode:
        type: choice
        options: [full, auto]
        default: full

permissions:
  contents: read

concurrency:
  group: ci-\${{ github.event_name == 'schedule' && 'schedule' || github.ref }}
  cancel-in-progress: true

jobs:
  plan:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
      actions: read # last passed run
    outputs:
      run: \${{ steps.plan.outputs.run }}
    steps:
      - uses: actions/checkout@${PIN} # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      - name: Plan
        id: plan
        run: node plan.mjs
      - name: Secret scan
        if: \${{ !cancelled() }}
        env:
          FAST_CICD_RANGE: \${{ steps.plan.outputs.range || '--all' }}
        run: node scan.mjs secrets
      - name: Remove what this job left
        if: always()
        run: node cleanup.mjs

  test:
    needs: plan
    if: contains(needs.plan.outputs.run, ',test,')
    strategy:
      fail-fast: false
      matrix:
        os: [ubuntu-latest, windows-latest]
    runs-on: \${{ matrix.os }}
    timeout-minutes: 15
    steps:
      - name: Get the code
        uses: actions/checkout@${PIN} # v7.0.1
        with:
          persist-credentials: false
      - name: Tests
        run: |
          node tasks.mjs --groups test

  docs:
    needs: [plan]
    if: \${{ contains(needs.plan.outputs.run, ',docs,') }}
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: node docs.mjs

  gate:
    needs: [plan, test, docs]
    if: always()
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: Every selected job passed
        env:
          NEEDS: \${{ toJSON(needs) }}
        run: node gate.mjs
`;
const CONFIG = JSON.stringify({ workflow: "ci.yml", jobs: { test: {}, docs: {} }, lanes: [{ name: "everything", match: ["**"], jobs: "all" }] });
const GATE = "  gate:\n    needs: [plan, test, docs]\n    if: always()\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n";

/** One change to the sound workflow. The text must be there exactly once, so a test cannot miss. */
function changed(from, to) {
  assert.equal(SOUND.split(from).length, 2, `must occur exactly once in the fixture: ${from}`);
  return SOUND.replace(from, () => to);
}

/** Audits workflow text as ci.yml, with the fixture configuration unless `config` is null. */
async function audit(t, text, { config = CONFIG, args = [], event = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fast-cicd-audit-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  writeFileSync(join(dir, "ci.yml"), text);
  if (config !== null) writeFileSync(join(dir, "lanes.json"), config);
  if (event !== null) writeFileSync(join(dir, "event.json"), event);
  return run("audit.mjs", ["ci.yml", ...(config === null ? [] : ["--config", "lanes.json"]), ...args], { cwd: dir, env: event === null ? {} : { GITHUB_EVENT_PATH: join(dir, "event.json") } });
}

function assertSound(result) {
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.deepEqual(result.data, { ok: true, errors: 0, warnings: 0, rules: [] });
}

/** Red, for this rule and no other: the change is found for the right reason. */
function assertError(result, rule, label = "") {
  assert.equal(result.code, 1, `${label}\n${result.stdout}${result.stderr}`);
  assert.equal(result.data.ok, false);
  assert.deepEqual(result.data.rules, [rule], `${label}\n${result.stdout}`);
  assert.match(result.stdout, new RegExp(`^ci\\.yml:\\d+: error ${rule}: `, "m"));
}

function assertWarning(result, rule, label = "") {
  assert.equal(result.code, 0, `${label}\n${result.stdout}${result.stderr}`);
  assert.equal(result.data.errors, 0);
  assert.ok(result.data.warnings > 0, `${label}\n${result.stdout}`);
  assert.deepEqual(result.data.rules, [rule], `${label}\n${result.stdout}`);
}

/** A table of { label: [from, to] }, every entry of which must break the rule. */
function errorCases(rule, cases, options) {
  for (const [label, [from, to]] of Object.entries(cases)) {
    test(`${rule}: ${label}`, async (t) => assertError(await audit(t, changed(from, to), options), rule));
  }
}

// ---------------------------------------------------------------- what must pass

test("the workflow of this repository passes with its own configuration", async () => {
  const result = await run("audit.mjs", [".github/workflows/ci.yml"], { cwd: ROOT });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(result.data.errors, 0);
});

test("a sound workflow has no finding, with and without a configuration", async (t) => {
  assertSound(await audit(t, SOUND));
  assertSound(await audit(t, SOUND, { config: null }));
  assertSound(await audit(t, `\uFEFF${SOUND.replaceAll("\n", "\r\n")}`));
});

test("other ways to write the same workflow pass as well", async (t) => {
  const same = {
    "quoted on": ["\non:\n", '\n"on":\n'],
    "needs as a block list": ["    needs: [plan, test, docs]\n", "    needs:\n      - plan\n      - test\n      - docs\n"],
    "always() as an expression": [GATE, GATE.replace("always()", "${{ always() }}")],
    "condition over several lines": ["    if: contains(needs.plan.outputs.run, ',test,')\n", "    if: >-\n      contains(needs.plan.outputs.run, ',test,')\n"],
    "a job after the gate": [GATE, `  deploy:\n    needs: gate\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - run: node deploy.mjs\n\n${GATE}`],
    "a local action": ["      - run: node docs.mjs\n", "      - uses: ./.github/actions/docs\n"],
    "an image by digest": ["      - run: node docs.mjs\n", `      - uses: docker://example.invalid/docs@sha256:${"0".repeat(64)}\n`],
    "a reusable workflow has no timeout of its own": ["    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps:\n      - run: node docs.mjs\n", "    uses: ./.github/workflows/docs.yml\n"],
    "a step that only reports may fail": ["      - run: node docs.mjs\n", "      - run: node docs.mjs\n        continue-on-error: true\n"],
    "queue: max without cancelling": ["  cancel-in-progress: true\n", "  queue: max\n"],
  };
  for (const [label, [from, to]] of Object.entries(same)) {
    const result = await audit(t, changed(from, to));
    assert.deepEqual(result.data, { ok: true, errors: 0, warnings: 0, rules: [] }, `${label}\n${result.stdout}`);
    assert.equal(result.code, 0);
  }
});

test("the configuration in .github is found without --config", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fast-cicd-audit-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const write = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  write(".github/workflows/ci.yml", changed("    if: contains(needs.plan.outputs.run, ',test,')\n", ""));
  assert.equal((await run("audit.mjs", [".github/workflows/ci.yml"], { cwd: dir })).code, 0);
  write(".github/fast-cicd.json", CONFIG);
  const result = await run("audit.mjs", [".github/workflows/ci.yml"], { cwd: dir });
  assert.equal(result.code, 1);
  assert.deepEqual(result.data.rules, ["job-not-planned"]);
});

// ---------------------------------------------------------------- one error rule after the other

errorCases("paths-filter", {
  "paths-ignore under push": ["    branches: [main]\n", '    branches: [main]\n    paths-ignore: ["**/*.md"]\n'],
  "paths under push": ["    branches: [main]\n", "    branches: [main]\n    paths:\n      - src/**\n"],
  "paths under pull_request": ["  pull_request:\n", '  pull_request:\n    paths: ["src/**"]\n'],
});

errorCases("no-permissions", {
  missing: ["permissions:\n  contents: read\n\n", ""],
  "write-all": ["permissions:\n  contents: read\n\n", "permissions: write-all\n\n"],
});

errorCases("no-timeout", {
  "a job without timeout-minutes": ["    timeout-minutes: 15\n", ""],
  "a timeout on a step is none for the job": ["    timeout-minutes: 10\n    steps:\n      - run: node docs.mjs\n", "    steps:\n      - run: node docs.mjs\n        timeout-minutes: 10\n"],
});

errorCases("unpinned-action", {
  "a tag": ["      - run: node docs.mjs\n", "      - uses: actions/cache@v4\n"],
  "a tag behind a name": ["      - run: node docs.mjs\n", "      - name: Cache\n        uses: actions/cache@v4\n"],
  "a branch": ["      - run: node docs.mjs\n", "      - uses: actions/cache@main\n"],
  "a short id": ["      - run: node docs.mjs\n", `      - uses: actions/cache@${PIN.slice(0, 12)}\n`],
  "no version at all": ["      - run: node docs.mjs\n", "      - uses: actions/cache\n"],
  "the full id only in the comment": ["      - run: node docs.mjs\n", `      - uses: actions/cache@v4 # ${PIN}\n`],
  "an image by tag": ["      - run: node docs.mjs\n", "      - uses: docker://example.invalid/docs:1\n"],
  "a reusable workflow by branch": ["    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps:\n      - run: node docs.mjs\n", "    uses: owner/repo/.github/workflows/docs.yml@main\n"],
});

errorCases("no-gate", {
  "no gate job": [SOUND.slice(SOUND.indexOf("\n  gate:\n")), "\n"],
  "gate without an if": [GATE, GATE.replace("    if: always()\n", "")],
  "gate with always() && something": [GATE, GATE.replace("always()", "always() && github.event_name == 'push'")],
  "gate with always() && something in an expression": [GATE, GATE.replace("always()", "${{ always() && needs.plan.result == 'success' }}")],
  "gate with always() && something over two lines": [GATE, GATE.replace(" always()", " >-\n      always()\n      && github.event_name == 'push'")],
  "gate with !cancelled()": [GATE, GATE.replace("always()", "${{ !cancelled() }}")],
  "gate with success()": [GATE, GATE.replace("always()", "success()")],
});

errorCases("gate-needs", {
  "a job of the plan is left out": ["    needs: [plan, test, docs]\n", "    needs: [plan, test]\n"],
  "the plan itself is left out": ["    needs: [plan, test, docs]\n", "    needs: [test, docs]\n"],
  "a new job nobody waits for": [GATE, `  extra:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - run: node extra.mjs\n\n${GATE}`],
  "only a comment names the job": ["    needs: [plan, test, docs]\n", "    needs: [plan, test] # docs, later\n"],
});

const PLANNED = "    if: contains(needs.plan.outputs.run, ',test,')\n";
errorCases("job-not-planned", {
  "no condition": [PLANNED, ""],
  "another condition": [PLANNED, "    if: github.event_name == 'push'\n"],
  "the condition of another job": [PLANNED, PLANNED.replace("test", "docs")],
  "a name without its commas": [PLANNED, PLANNED.replace(",test,", "test")],
  "!cancelled() added": [PLANNED, "    if: ${{ !cancelled() && contains(needs.plan.outputs.run, ',test,') }}\n"],
  "always() added": [PLANNED, PLANNED.replace("if: ", "if: always() && ")],
  "it does not need the plan": ["    needs: plan\n", "    needs: []\n"],
});

test("job-not-planned: a job of the configuration that the workflow lacks", async (t) => {
  const config = JSON.parse(CONFIG);
  config.jobs.absent = {};
  assertError(await audit(t, SOUND, { config: JSON.stringify(config) }), "job-not-planned");
});

errorCases("continue-on-error", {
  "at job level": ["    timeout-minutes: 15\n", "    timeout-minutes: 15\n    continue-on-error: true\n"],
  "at job level as an expression": ["    timeout-minutes: 15\n", "    timeout-minutes: 15\n    continue-on-error: ${{ matrix.os == 'windows-latest' }}\n"],
});

errorCases("concurrency", {
  "queue: max with cancel-in-progress: true": ["  cancel-in-progress: true\n", "  cancel-in-progress: true\n  queue: max\n"],
  "the same in a job": ["    timeout-minutes: 15\n", "    timeout-minutes: 15\n    concurrency:\n      group: test\n      queue: max\n      cancel-in-progress: true\n"],
});

// ---------------------------------------------------------------- files the audit cannot read

test("what cannot be read is an error, never a pass", async (t) => {
  assertError(await audit(t, changed("  contents: read\n\nconcurrency", "\tcontents: read\n\nconcurrency")), "unreadable", "tab as indentation");
  for (const [label, text] of Object.entries({ empty: "", "only a comment": "# nothing\n", "no jobs": SOUND.slice(0, SOUND.indexOf("jobs:\n")), "not a workflow": "hello\n" })) {
    const result = await audit(t, text);
    assert.equal(result.code, 1, label);
    assert.ok(result.data.rules.includes("unreadable"), label);
  }
});

test("a file that is not there is an error, and one bad file of several is enough", async (t) => {
  const missing = await audit(t, SOUND, { args: ["absent.yml"] });
  assert.equal(missing.code, 1);
  assert.deepEqual(missing.data.rules, ["unreadable"]);
  assert.match(missing.stdout, /^absent\.yml:0: error unreadable/m);
});

test("no file, and a broken configuration, end with exit 2", async (t) => {
  assert.equal((await run("audit.mjs", [])).code, 2);
  assert.equal((await audit(t, SOUND, { config: "{" })).code, 2);
  assert.equal((await audit(t, SOUND, { config: "{}" })).code, 2);
  assert.equal((await audit(t, SOUND, { config: null, args: ["--config", "absent.json"] })).code, 2);
});

test("--gate and --plan-job name the two jobs, --json prints the findings", async (t) => {
  assert.deepEqual((await audit(t, SOUND, { args: ["--gate", "result"] })).data.rules, ["no-gate"]);
  assert.deepEqual((await audit(t, SOUND, { args: ["--plan-job", "changes"] })).data.rules, ["job-not-planned"]);
  const renamed = SOUND.replaceAll("needs.plan.", "needs.changes.").replace("  plan:\n", "  changes:\n").replace("needs: plan\n", "needs: changes\n").replaceAll("[plan", "[changes").replace("  gate:\n", "  result:\n");
  assertSound(await audit(t, renamed, { args: ["--gate", "result", "--plan-job", "changes"] }));
  const json = await audit(t, changed("    timeout-minutes: 15\n", ""), { args: ["--json"] });
  assert.equal(json.code, 1);
  const findings = JSON.parse(json.stdout.slice(0, json.stdout.indexOf("FAST_CICD_AUDIT")));
  assert.deepEqual(findings.map(({ level, rule, file }) => [level, rule, file]), [["error", "no-timeout", "ci.yml"]]);
});

// ---------------------------------------------------------------- warnings

const CHECKOUT = `      - name: Get the code\n        uses: actions/checkout@${PIN} # v7.0.1\n        with:\n          persist-credentials: false\n`;
const WARNINGS = {
  "no-schedule": ['  schedule:\n    # Sunday: every job.\n    - cron: "17 3 * * 0"\n', ""],
  "no-concurrency": [SOUND.slice(SOUND.indexOf("concurrency:\n"), SOUND.indexOf("jobs:\n")), ""],
  "persist-credentials": [CHECKOUT, CHECKOUT.replace("        with:\n          persist-credentials: false\n", "")],
  "bind-mount": ["      - run: node docs.mjs\n", '      - run: docker run --rm -v "$PWD:/src" example.invalid/lint\n'],
  pull_request_target: ["  pull_request:\n", "  pull_request:\n  pull_request_target:\n"],
};
for (const [rule, [from, to]] of Object.entries(WARNINGS)) {
  test(`warning ${rule}: named, and the exit code stays 0`, async (t) => assertWarning(await audit(t, changed(from, to)), rule));
}

test("denied: pull-request code on a self-hosted runner is an error unless the configuration says the repository is private", async (t) => {
  const selfHosted = changed("    runs-on: ${{ matrix.os }}\n", "    runs-on: [self-hosted, linux]\n");
  const open = await audit(t, selfHosted);
  assertError(open, "self-hosted-pr");
  assert.match(open.stdout, /Fork pull request workflows/);
  const config = JSON.stringify({ ...JSON.parse(CONFIG), private: true });
  assertSound(await audit(t, selfHosted, { config }));
  assertSound(await audit(t, selfHosted, { config, event: '{"repository":{"private":true}}' }));
  assertSound(await audit(t, selfHosted, { config, event: '{"schedule":"17 3 * * 0"}' }));
  assertError(await audit(t, selfHosted, { config, event: '{"repository":{"private":false}}' }), "self-hosted-pr", "the claim is wrong");
  assert.equal((await audit(t, selfHosted, { config, event: "{" })).code, 2);
});

const SCAN = "      - name: Secret scan\n        if: \${{ !cancelled() }}\n        env:\n          FAST_CICD_RANGE: \${{ steps.plan.outputs.range || '--all' }}\n        run: node scan.mjs secrets\n";
const GATE_STEP = "      - name: Every selected job passed\n        env:\n          NEEDS: \${{ toJSON(needs) }}\n        run: node gate.mjs\n";
const UNPROTECTED = {
  "the secret scan step is gone": [SCAN, "", "no-secret-scan"],
  "the secret scan may fail": [SCAN, SCAN + "        continue-on-error: true\n", "no-secret-scan"],
  "the secret scan ends with || true": [SCAN, SCAN.replace("scan.mjs secrets", "scan.mjs secrets || true"), "no-secret-scan"],
  "the secret scan is switched off by a condition": [SCAN, SCAN.replace("\${{ !cancelled() }}", "github.event_name == 'push'"), "no-secret-scan"],
  "the job with the secret scan has a condition": ["  plan:\n    runs-on: ubuntu-latest\n", "  plan:\n    if: github.actor != 'someone'\n    runs-on: ubuntu-latest\n", "no-secret-scan"],
  "the gate job runs something else": [GATE_STEP, GATE_STEP.replace("node gate.mjs", "echo ok"), "no-gate"],
  "the gate step may fail": [GATE_STEP, GATE_STEP + "        continue-on-error: true\n", "no-gate"],
  "the gate step ends with || true": [GATE_STEP, GATE_STEP.replace("node gate.mjs", "node gate.mjs || true"), "no-gate"],
  "the gate step does not get the results": [GATE_STEP, GATE_STEP.replace("NEEDS: \${{ toJSON(needs) }}", "OTHER: x"), "no-gate"],
  "the gate step has a condition": [GATE_STEP, GATE_STEP.replace("        env:", "        if: success()\n        env:"), "no-gate"],
};
const command = (step, from, to) => [step, step.replace(from, () => to)];
Object.assign(UNPROTECTED, {
  "the gate behind a pipe": [...command(GATE_STEP, "node gate.mjs", "node gate.mjs | tee gate.log"), "no-gate"],
  "the gate is only printed": [...command(GATE_STEP, "node gate.mjs", "echo node gate.mjs"), "no-gate"],
  "the gate inside another shell": [...command(GATE_STEP, "node gate.mjs", 'bash -c "node gate.mjs || true"'), "no-gate"],
  "the gate with a word it does not know": [...command(GATE_STEP, "node gate.mjs", "node gate.mjs --evidence a.json true"), "no-gate"],
  "a line after the gate": [...command(GATE_STEP, "run: node gate.mjs", "run: |\n          node gate.mjs\n          echo done"), "no-gate"],
  "a folded line after the gate": [...command(GATE_STEP, "run: node gate.mjs", "run: >-\n          node gate.mjs\n          || true"), "no-gate"],
  "the gate in quotes with || true": [...command(GATE_STEP, "run: node gate.mjs", "run: 'node gate.mjs || true'"), "no-gate"],
  "the gate inside an expression": [...command(GATE_STEP, "node gate.mjs", "node gate.mjs ${{ '|| true' }}"), "no-gate"],
  "the secret scan behind a pipe": [...command(SCAN, "scan.mjs secrets", "scan.mjs secrets | tee scan.log"), "no-secret-scan"],
  "the secret scan is only printed": [...command(SCAN, "node scan.mjs", "echo node scan.mjs"), "no-secret-scan"],
  "the secret scan is only named": [...command(SCAN, "run: node scan.mjs secrets", "run: echo later\n        # node scan.mjs secrets"), "no-secret-scan"],
});
Object.assign(UNPROTECTED, {
  "the secret scan with a range of its own": [...command(SCAN, "scan.mjs secrets", "scan.mjs secrets --range HEAD..HEAD"), "no-secret-scan"],
  "the secret scan gets an empty range": [...command(SCAN, "\${{ steps.plan.outputs.range || '--all' }}", "HEAD..HEAD"), "no-secret-scan"],
  "the secret scan gets no range": [...command(SCAN, "FAST_CICD_RANGE", "OTHER"), "no-secret-scan"],
  "the gate judges by another configuration": [...command(GATE_STEP, "node gate.mjs", "node gate.mjs --config other.json"), "no-gate"],
});
const TASKS_STEP = "          node tasks.mjs --groups test\n";
for (const hidden of ["node tasks.mjs || true", "node tasks.mjs | tee log", "node tasks.mjs; exit 0", "node tasks.mjs &", "! node tasks.mjs", "npm test || true", "npm test | tee test.log", "echo $(npm test)", "echo `npm test`", 'bash -c "npm test || true"', 'bash -ec "npm test; true"', 'pwsh -NoProfile -Command "npm test; exit 0"', "cmd /c npm-test.cmd", '/bin/bash -c "npm test || true"', 'bash -e -c "npm test | cat"', 'bash -o pipefail -c "npm test; true"', 'echo "$(npm test)"', "node tasks.mjs --list", '"C:\\\\out\\\\" | node "-v"', 'eval "npm test"', "npm test\n          echo done"]) {
  UNPROTECTED[`a judged step runs: ${hidden.replace(/\s+/g, " ")}`] = [TASKS_STEP, `          ${hidden}\n`, "hidden-failure"];
}
Object.assign(UNPROTECTED, {
  "a kit step may fail": [TASKS_STEP, `${TASKS_STEP}        continue-on-error: true\n`, "hidden-failure"],
  "a kit step has a condition of its own": ["      - name: Tests\n", "      - name: Tests\n        if: false\n", "hidden-failure"],
  "a shell that hides every failure": [TASKS_STEP, `${TASKS_STEP}        shell: bash -c "{0} || true"\n`, "hidden-failure"],
  "a default shell that hides every failure": ["permissions:\n  contents: read\n\n", 'permissions:\n  contents: read\n\ndefaults:\n  run:\n    shell: bash {0} || true\n\n', "hidden-failure"],
});
for (const [label, [from, to, rule]] of Object.entries(UNPROTECTED)) {
  test(`denied: ${label}`, async (t) => assertError(await audit(t, changed(from, to)), rule));
}

test("sound ways of writing that the audit must not refuse", async (t) => {
  assertSound(await audit(t, changed("    needs: [plan, test, docs]\n", "    needs: [plan,\n      test, docs]\n")));
  assertSound(await audit(t, changed("      - run: node docs.mjs\n", "      - run: node docs.mjs\n      - name: Note\n        env:\n          TEXT: |\n            { \"a\": 1 }\n            uses: actions/cache@v4\n        run: node note.mjs\n")));
});

test("commands that hide nothing pass", async (t) => {
  for (const plain of ["npm ci && npm test", 'npm test -- --grep "a|b; c"', "npm test 2>&1", "bash -e scripts/check.sh","set CI=1&& npm test", 'node -e "if (a || b) process.exit(1)"', "npm test -- ${{ matrix.part || '1' }}", "node tasks.mjs --groups test --jobs 4", "bash scripts/check.sh", "python -m unittest"]) {
    assertSound(await audit(t, changed(TASKS_STEP, `          ${plain}\n`)));
  }
  assertSound(await audit(t, changed("node gate.mjs\n", "node ci/gate.mjs --evidence fast-cicd-evidence.json\n        shell: bash\n")));
  // Without a configuration the workflow is not the kit's: only the general rules apply.
  assertSound(await audit(t, changed(TASKS_STEP, "          npm ci\n          npm test\n"), { config: null }));
});

test("a warning beside an error does not hide it", async (t) => {
  const result = await audit(t, changed(...WARNINGS["no-schedule"]).replace("    timeout-minutes: 15\n", ""));
  assert.equal(result.code, 1);
  assert.deepEqual([...result.data.rules].sort(), ["no-schedule", "no-timeout"]);
});

// ---------------------------------------------------------------- the same mistakes in other spellings
// All of these are valid YAML that GitHub accepts, and each one passed an earlier version of the audit.

errorCases("unreadable", {
  "paths filter in a mapping in braces": ["  push:\n    branches: [main]\n", '  push: { branches: [main], paths-ignore: ["**/*.md"] }\n'],
  "unpinned action in a mapping in braces": ["      - run: node docs.mjs\n", "      - { uses: actions/cache@v4 }\n"],
});

test("unreadable: queue: max with cancel-in-progress in a mapping in braces", async (t) => {
  const block = SOUND.slice(SOUND.indexOf("concurrency:\n"), SOUND.indexOf("\njobs:\n"));
  assertError(await audit(t, changed(block, "concurrency: { group: ci, queue: max, cancel-in-progress: true }\n")), "unreadable");
});

errorCases("unpinned-action", { "behind a quoted key": ["      - run: node docs.mjs\n", '      - "uses": actions/cache@v4\n'] });

errorCases("no-permissions", {
  "write-all in quotes": ["permissions:\n  contents: read\n\n", 'permissions: "write-all"\n\n'],
  "write-all for one job": ["    timeout-minutes: 15\n", "    timeout-minutes: 15\n    permissions: write-all\n"],
});

errorCases("no-gate", {
  "gate that never runs": [GATE, GATE.replace("always()", "${{ !always() }}")],
  "gate whose comment mentions always()": [GATE, GATE.replace("always()", "success() # don't use always()")],
});

errorCases("job-not-planned", {
  "a condition that turns the plan around": [PLANNED, "    if: ${{ !contains(needs.plan.outputs.run, ',test,') }}\n"],
  "a condition that narrows the plan": [PLANNED, PLANNED.replace("\n", " && github.event_name == 'push'\n")],
});

test("triggers written as a list get the same warnings", async (t) => {
  const triggers = SOUND.slice(SOUND.indexOf("on:\n"), SOUND.indexOf("permissions:\n"));
  for (const list of ["on:\n  - push\n  - pull_request_target\n\n", "on: [push, pull_request_target]\n\n"]) {
    const result = await audit(t, changed(triggers, list));
    assert.equal(result.code, 0);
    assert.deepEqual([...result.data.rules].sort(), ["no-schedule", "pull_request_target"], result.stdout);
  }
});

test("a list at the indentation of its key is read", async (t) => {
  const needs = (list) => changed("    needs: [plan, test, docs]\n", `    needs:\n${list.map((name) => `    - ${name}\n`).join("")}`);
  assertSound(await audit(t, needs(["plan", "test", "docs"])));
  assertError(await audit(t, needs(["plan", "test"])), "gate-needs");
});

test("persist-credentials is read from the checkout step itself, not from the next one", async (t) => {
  const next = CHECKOUT.replace("        with:\n          persist-credentials: false\n", "") + `      - uses: actions/checkout@${PIN}\n        with:\n          path: other\n          persist-credentials: false\n`;
  assertWarning(await audit(t, changed(CHECKOUT, next)), "persist-credentials");
});

// ---------------------------------------------------------------- found by these tests, then repaired

const MISSED = {
  "unpinned action in steps written as a list on one line": ["    steps:\n      - run: node docs.mjs\n", "    steps: [{ uses: actions/cache@v4 }]\n"],
  "queue: max with cancel-in-progress under quoted keys": ["  cancel-in-progress: true\n", '  "cancel-in-progress": true\n  "queue": max\n'],
};
for (const [label, [from, to]] of Object.entries(MISSED)) {
  test(`not passed: ${label}`, async (t) => {
    const result = await audit(t, changed(from, to));
    assert.equal(result.code, 1, result.stdout);
  });
}

test("braces in a script are no mapping", async (t) => {
  assertSound(await audit(t, changed("      - run: node docs.mjs\n", "      - run: |\n          { node docs.mjs; }\n"), { config: null }));
});
