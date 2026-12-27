#!/usr/bin/env node
// Splits a slow test suite into parts by measured time, and proves afterwards that nothing fell out.
//
//   node shards.mjs split   --files <list> --times <times.json> --shards N [--index I]
//       whole files, longest first into the emptiest part. With --index (1..N) prints the files of
//       that part, one per line, for the test command; without it prints the whole division as JSON.
//   node shards.mjs suggest --files <list> --times <times.json> [--max 12]
//       the longest part for each number of parts, and where more parts stop helping.
//   node shards.mjs verify  --files <list> --ran <file>...
//       each --ran file lists the test files one part really ran (taken from its report). Fails
//       unless every test file ran in exactly one part.
//
// <list> is a text file with one test file per line ("-" reads standard input), for example from
// `git ls-files "tests/**/test_*.py"`. <times.json> is { "path": seconds }; keep it in the repository
// and refresh it from the reports of recorded runs. A file without a recorded time gets the median,
// so a new test is never dropped. The division depends only on the list and the times: every part
// of a run computes the same one.
import { readFileSync } from "node:fs";
import { die, machineLine, parseArgs } from "./lib.mjs";

const { options, rest } = parseArgs(process.argv.slice(2), ["files", "times", "shards", "index", "max", "ran"], []);
const command = rest[0];

function readList(path) {
  if (typeof path !== "string") die("--files <list> is needed");
  let text;
  try {
    text = readFileSync(path === "-" ? 0 : path, "utf8");
  } catch (error) {
    die(`cannot read ${path}: ${error.message}`);
  }
  return text.split(/\r?\n/).map((line) => line.trim().replaceAll("\\", "/")).filter(Boolean);
}

function readTimes() {
  if (typeof options.times !== "string") return {};
  try {
    const times = JSON.parse(readFileSync(options.times, "utf8"));
    for (const [file, seconds] of Object.entries(times)) if (typeof seconds !== "number" || !(seconds >= 0)) throw new Error(`time of ${file} is not a number of seconds`);
    return times;
  } catch (error) {
    die(`cannot read ${options.times}: ${error.message}`);
  }
}

function uniqueFiles() {
  const files = readList(options.files);
  const twice = files.filter((file, index) => files.indexOf(file) !== index);
  if (twice.length > 0) die(`the list names a file twice: ${[...new Set(twice)].slice(0, 5).join(", ")}`);
  if (files.length === 0) die("the list of test files is empty; a suite without tests would be a green run");
  return files;
}

function weigh(files) {
  const times = readTimes();
  const known = files.map((file) => times[file]).filter((seconds) => seconds !== undefined).sort((a, b) => a - b);
  const median = known.length > 0 ? known[Math.floor(known.length / 2)] : 1;
  return files.map((file) => ({ file, seconds: times[file] ?? median, measured: times[file] !== undefined }));
}

function divide(weighted, count) {
  const parts = Array.from({ length: count }, () => ({ seconds: 0, files: [] }));
  // Ties are broken by name, so the result does not depend on the order of the list.
  const order = [...weighted].sort((a, b) => b.seconds - a.seconds || (a.file < b.file ? -1 : 1));
  for (const item of order) {
    const emptiest = parts.reduce((best, part) => (part.seconds < best.seconds ? part : best));
    emptiest.files.push(item.file);
    emptiest.seconds += item.seconds;
  }
  return parts;
}

const round = (seconds) => Math.round(seconds * 10) / 10;

if (command === "split") {
  const count = Number(options.shards);
  if (!Number.isInteger(count) || count < 1) die("--shards must be a whole number of at least 1");
  const weighted = weigh(uniqueFiles());
  const parts = divide(weighted, count);
  if (options.index !== undefined) {
    const index = Number(options.index);
    if (!Number.isInteger(index) || index < 1 || index > count) die(`--index must be between 1 and ${count}`);
    // An empty part prints nothing; the test command must then run no test instead of all of them.
    if (parts[index - 1].files.length > 0) console.log(parts[index - 1].files.join("\n"));
  } else {
    const longest = weighted.reduce((best, item) => (item.seconds > best.seconds ? item : best));
    console.log(JSON.stringify({ shards: parts.map((part) => ({ seconds: round(part.seconds), files: part.files })), longestFile: { file: longest.file, seconds: longest.seconds }, withoutTime: weighted.filter((item) => !item.measured).map((item) => item.file) }, null, 1));
  }
} else if (command === "suggest") {
  const weighted = weigh(uniqueFiles());
  const limit = Number(options.max ?? 12);
  if (!Number.isInteger(limit) || limit < 1) die("--max must be a whole number of at least 1");
  const most = Math.min(limit, weighted.length);
  const longest = weighted.reduce((best, item) => (item.seconds > best.seconds ? item : best));
  const total = weighted.reduce((sum, item) => sum + item.seconds, 0);
  console.log(`${weighted.length} files, ${round(total)}s of tests; the longest file is ${longest.file} with ${round(longest.seconds)}s. No number of parts gets below that.`);
  let enough = null;
  const table = [];
  for (let count = 1; count <= most; count += 1) {
    const worst = Math.max(...divide(weighted, count).map((part) => part.seconds));
    table.push({ shards: count, longestPartSeconds: round(worst) });
    console.log(`  ${String(count).padStart(2)} part(s): longest ${round(worst)}s`);
    // Within a tenth of the floor: one more part costs a runner and its set-up and buys nothing.
    if (enough === null && worst <= longest.seconds * 1.1) enough = count;
  }
  if (enough !== null) console.log(`More than ${enough} part(s) no longer shorten the longest one by much. Each part also pays its own set-up.`);
  else console.log(`Up to ${most} part(s) the longest part is still more than a tenth above the longest file; raise --max to see where it ends.`);
  machineLine("SHARDS", { longestFile: longest, totalSeconds: round(total), enough, table });
} else if (command === "verify") {
  const expected = uniqueFiles();
  // `--ran a b c` and `--ran a --ran b` both name three reports.
  const reports = [].concat(options.ran ?? [], rest.slice(1));
  if (reports.length === 0) die("verify needs at least one --ran <file>");
  const seen = new Map();
  for (const report of reports) for (const file of new Set(readList(report))) seen.set(file, [...(seen.get(file) ?? []), report]);
  const missing = expected.filter((file) => !seen.has(file));
  const twice = expected.filter((file) => (seen.get(file) ?? []).length > 1);
  const unexpected = [...seen.keys()].filter((file) => !expected.includes(file));
  const ok = missing.length === 0 && twice.length === 0 && unexpected.length === 0;
  for (const file of missing.slice(0, 30)) console.log(`::error::no part ran ${file}`);
  for (const file of twice.slice(0, 30)) console.log(`::error::${file} ran in ${seen.get(file).length} parts: ${seen.get(file).join(", ")}`);
  for (const file of unexpected.slice(0, 30)) console.log(`::error::${file} ran but is not in the list of test files`);
  console.log(ok ? `Every one of the ${expected.length} test files ran in exactly one of ${reports.length} part(s).` : `Not every test file ran exactly once: ${missing.length} missing, ${twice.length} more than once, ${unexpected.length} not in the list.`);
  machineLine("SHARDS", { ok, files: expected.length, parts: reports.length, missing, twice, unexpected });
  process.exit(ok ? 0 : 1);
} else die("usage: shards.mjs split|suggest|verify; see the first lines of the file");
