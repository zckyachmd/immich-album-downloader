import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

const name = "immich-album-downloader";
const repository = "zckyachmd/immich-album-downloader";
const packageFiles = [
  "CHANGELOG.md",
  "LICENSE.md",
  "README.md",
  "SECURITY.md",
  "USAGE.md",
  "dist/index.js",
  "dist/main.js",
  "dist/tui-worker.js",
  "docs/CLI-WALKTHROUGH.md",
  "docs/COMMANDS.md",
  "docs/IMMICH-CONTRACTS.md",
  "docs/durable-transfer-state.md",
  "docs/transfer-integrity.md",
  "package.json",
].sort();
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const requireStablePackage = () => {
  assert.equal(pkg.name, name);
  assert.match(pkg.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  assert.equal(pkg.private, false);
  assert.equal(pkg.repository.url, "git+https://github.com/" + repository + ".git");
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
};
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

function verifyRef() {
  requireStablePackage();
  const ref = "refs/tags/v" + pkg.version;
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(process.env.GITHUB_REPOSITORY, repository);
  assert.equal(process.env.GITHUB_REF, ref);
  assert.equal(process.env.GITHUB_WORKFLOW_REF, repository + "/.github/workflows/npm-publish.yml@" + ref);
  const commit = git("rev-parse", "HEAD");
  assert.equal(commit, git("rev-parse", ref + "^{commit}"), "Checkout must be the selected immutable release tag");
  assert.equal(commit, git("rev-parse", "refs/remotes/origin/main"), "Release tag must point to the reviewed main head");
  assert.equal(commit, git("rev-parse", process.env.GITHUB_SHA + "^{commit}"), "Workflow SHA must match the release commit");
  console.log("Verified v" + pkg.version + " at " + commit);
}

function verifyPack(jsonPath, directory, isDryRun) {
  requireStablePackage();
  const entries = JSON.parse(readFileSync(jsonPath, "utf8"));
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.name, name);
  assert.equal(entry.version, pkg.version);
  const filename = name + "-" + pkg.version + ".tgz";
  assert.equal(entry.filename, filename);
  assert.deepEqual(entry.files.map(({ path }) => path).sort(), packageFiles, "Unexpected npm package file list");
  if (isDryRun) {
    console.log("Verified dry-run pack: " + packageFiles.length + " allowlisted files");
    return;
  }
  const archive = resolve(directory, filename);
  assert(statSync(archive).isFile());
  const archiveBytes = readFileSync(archive);
  const integrity = "sha512-" + createHash("sha512").update(archiveBytes).digest("base64");
  assert.equal(integrity, entry.integrity, "npm tarball integrity mismatch");
  const names = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).trim().split("\n").sort();
  assert.deepEqual(names, packageFiles.map(path => "package/" + path).sort(), "Unexpected actual tarball entries");
  console.log("Verified tarball: " + packageFiles.length + " allowlisted files");
}

const [command, jsonPath, directory] = process.argv.slice(2);
if (command === "verify-ref") verifyRef();
else if (command === "verify-dry-pack") verifyPack(jsonPath, undefined, true);
else if (command === "verify-pack") verifyPack(jsonPath, directory, false);
else throw new Error("Unknown release verification command");
