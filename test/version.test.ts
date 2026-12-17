import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = (...args: string[]) => execFileSync(process.execPath, [join(root, "scripts/version.mjs"), ...args], { cwd: root, encoding: "utf8" }).trim();

test("the version is the same in every place it is written", () => {
  // package.json, the lock file, the CLI and the landing page: `check` fails, naming the place, when one is off.
  assert.equal(run("check"), JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version);
});

test("a nightly's version sorts after the release it follows and names its day", () => {
  const [major, minor, patch] = run().split(".").map(Number);
  const nightly = run("nightly", "20270102");
  const [base, tail] = nightly.split("-");
  assert.equal(tail, "nightly.20270102");
  const [nMajor, nMinor, nPatch] = base.split(".").map(Number);
  assert.deepEqual([nMajor, nMinor], [major, minor]);
  // One patch on once this version is tagged; the version itself until then.
  assert.ok(nPatch === patch || nPatch === patch + 1, nightly);
});

test("release notes are a list under one heading, without the commits that change nothing for a user", () => {
  const notes = run("notes");
  assert.match(notes, /^## What's Changed\n/);
  assert.doesNotMatch(notes, /^\* (Bump version|ci:|test:|docs:|chore:|refactor:)/im);
});
