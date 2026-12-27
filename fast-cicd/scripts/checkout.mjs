#!/usr/bin/env node
// Switches a workspace that survived to the commit of this run, without the checkout action.
//
//   node checkout.mjs [--keep <path>]...        writes done=true or done=false to GITHUB_OUTPUT
//
// Only for a self-hosted runner whose workspace is kept between jobs, and only as a shortcut: when an
// earlier job of the run has fetched the commit already, switching to it takes a second where the
// action takes about twenty. Whenever anything is not as expected the script changes to done=false
// and exits 0, and the next step runs the checkout action as the fallback. It never ends with a
// workspace it has not verified:
//   - the commit is missing, or this is no git work tree            -> done=false
//   - lock files left by a killed job                               -> removed (one job at a time
//     uses a workspace, so a lock found at the start is stale)
//   - changes to tracked files                                     -> done=false, nothing touched
//   - untracked and ignored files left by earlier jobs              -> cleaned; only the --keep paths
//     survive (dependency folders, build caches that are safe to keep)
//   - afterwards HEAD must be the commit and `git status` empty     -> otherwise done=false
// Submodules and LFS files are not handled: use the action for those.
// It switches commits and deletes untracked files, so it refuses to run outside GitHub Actions:
// started by hand in a working copy, a script like this once threw away uncommitted edits.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { die, git, machineLine, parseArgs, tryGit, writeOutput } from "./lib.mjs";

const { options } = parseArgs(process.argv.slice(2), ["keep", "sha"], []);
const sha = options.sha ?? process.env.GITHUB_SHA ?? "";
const keep = [].concat(options.keep ?? []);

function fallBack(reason) {
  console.log(`Fast checkout not used: ${reason}. The checkout action takes over.`);
  writeOutput({ done: "false" });
  machineLine("CHECKOUT", { done: false, reason });
  process.exit(0);
}

if (process.env.GITHUB_ACTIONS !== "true") die("checkout.mjs deletes local changes and untracked files; it runs only inside GitHub Actions");
if (!/^[0-9a-f]{40}$/.test(sha)) fallBack("no commit id");
const gitDir = tryGit(["rev-parse", "--absolute-git-dir"])?.trim();
if (!gitDir || tryGit(["rev-parse", "--is-inside-work-tree"])?.trim() !== "true") fallBack("this folder is no git work tree");
if (tryGit(["rev-parse", "--show-prefix"])?.trim() !== "") fallBack("not at the root of the work tree");
if (existsSync(join(gitDir, "modules")) || existsSync(".gitmodules")) fallBack("the repository has submodules");
// States in which `git status` is empty although the work tree is not the commit.
if (tryGit(["config", "--bool", "core.sparseCheckout"])?.trim() === "true") fallBack("the work tree is sparse");
const flagged = (tryGit(["ls-files", "-v"]) ?? "x").split("\n").filter((line) => /^[a-zS] /.test(line));
if (flagged.length > 0) fallBack(`${flagged.length} file(s) are marked skip-worktree or assume-unchanged`);

for (const name of ["index.lock", "HEAD.lock", "config.lock", "shallow.lock"]) {
  if (existsSync(join(gitDir, name))) {
    rmSync(join(gitDir, name), { force: true });
    console.log(`Removed a stale ${name}.`);
  }
}
if (tryGit(["cat-file", "-e", `${sha}^{commit}`]) === null) fallBack(`commit ${sha.slice(0, 10)} is not in this clone`);

const changed = tryGit(["status", "--porcelain", "--untracked-files=no"]);
if (changed === null) fallBack("git status failed");
if (changed.trim() !== "") fallBack(`tracked files have changes (${changed.trim().split("\n").length} path(s))`);

try {
  git(["checkout", "--detach", sha]);
  // A leading slash ties the pattern to the root, so `build` does not keep every folder of that name.
  git(["clean", "-ffdx", ...keep.flatMap((path) => ["-e", `/${String(path).replaceAll("\\", "/").replace(/^\.?\/+/, "")}`])]);
  if (existsSync(".gitmodules")) fallBack("this commit has submodules");
  const head = git(["rev-parse", "HEAD"]).trim();
  const dirty = git(["status", "--porcelain", "--untracked-files=all"]).trim();
  if (head !== sha) fallBack("HEAD is not the wanted commit after the switch");
  if (dirty !== "") fallBack(`the work tree is not clean after the switch (${dirty.split("\n").length} path(s))`);
} catch (error) {
  fallBack(String(error.stderr || error.message).trim().split("\n")[0]);
}
const kept = keep.filter((path) => existsSync(path));
console.log(`Switched to ${sha.slice(0, 10)}; ${readdirSync(".").length} entries in the root${kept.length ? `; kept ${kept.join(", ")}` : ""}.`);
writeOutput({ done: "true" });
machineLine("CHECKOUT", { done: true, commit: sha });
