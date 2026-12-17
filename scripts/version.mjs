// The version, in every place it is written, changed with one command.
//
//   node scripts/version.mjs                 the current version (package.json's)
//   node scripts/version.mjs check           fails if the places disagree
//   node scripts/version.mjs set 0.7.0       a release: every place
//   node scripts/version.mjs set X --build   a build's own version (a nightly): only what the
//                                            binary reports — not the landing page
//   node scripts/version.mjs nightly [date]  the version a nightly built now would carry
//   node scripts/version.mjs notes [v0.7.0]  release notes: the commits since the stable release
//                                            before that tag (no tag: before what is checked out)
//
// Release notes are made of commit subjects, one line each, so a subject is written to be
// read there: what is different now, in plain words. Commits that change nothing for someone
// using the app start with one of INTERNAL's prefixes and are left out.
//
// The places: package.json and package-lock.json; src/cliMain.ts, because the packaged
// binary doesn't ship package.json to read it from; and the landing page (index.html),
// whose version is static.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const at = (file) => join(root, file);
const read = (file) => readFileSync(at(file), "utf8");
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const REPO = "https://github.com/jgeselle/intuneatlas";
/** Subjects left out of release notes: nothing in them changes the app for someone using it. */
const INTERNAL = /^((ci|test|tests|docs|readme|chore|refactor|build)(\([^)]*\))?:|bump version\b)/i;

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

/** The version as each place states it. */
function places() {
  const lock = JSON.parse(read("package-lock.json"));
  const html = read("index.html");
  return {
    "package.json": JSON.parse(read("package.json")).version,
    "package-lock.json": lock.version,
    "package-lock.json (root package)": lock.packages?.[""]?.version,
    "src/cliMain.ts": read("src/cliMain.ts").match(/\.version\("([^"]+)"\)/)?.[1],
    "index.html (live-version)": html.match(/id="live-version">v([^<]+)</)?.[1],
    "index.html (live-version-2)": html.match(/id="live-version-2">v([^<]+)</)?.[1],
  };
}

function replaceOnce(file, pattern, replacement) {
  const before = read(file);
  if (!pattern.test(before)) fail(`${file}: found nothing to change (${pattern}).`);
  writeFileSync(at(file), before.replace(pattern, replacement));
}

const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** The stable release before `ref`, by tag — undefined when there is none (or no tags were fetched). */
function releaseBefore(ref) {
  try {
    return git("describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", "--exclude", "*-*", ref);
  } catch {
    return undefined;
  }
}

/** Release notes for `tag` (or, without one, for what is checked out): a line per commit since the stable release before it. */
function notes(tag) {
  const to = tag ?? "HEAD";
  const from = releaseBefore(tag ? `${tag}^` : "HEAD");
  const log = git("log", "--reverse", "--no-merges", "--format=%h %s", from ? `${from}..${to}` : to);
  const changes = log
    .split("\n")
    .filter(Boolean)
    .map((line) => ({ sha: line.slice(0, line.indexOf(" ")), subject: line.slice(line.indexOf(" ") + 1) }))
    .filter(({ subject }) => !INTERNAL.test(subject));
  const lines = ["## What's Changed", ""];
  if (changes.length) for (const { sha, subject } of changes) lines.push(`* ${subject} (${sha})`);
  else lines.push("Nothing that changes how the app behaves.");
  if (from) lines.push("", `**Full Changelog**: ${REPO}/compare/${from}...${tag ?? git("rev-parse", "--short", "HEAD")}`);
  return lines.join("\n");
}

function set(version, buildOnly) {
  if (!SEMVER.test(version ?? "")) fail(`Not a version: ${version ?? "(none given)"}. Expected e.g. 0.7.0 or 0.7.0-rc.1.`);
  // npm writes package.json and both places in the lock file.
  execFileSync("npm", ["version", version, "--no-git-tag-version", "--allow-same-version"], { cwd: root, stdio: "ignore", shell: process.platform === "win32" });
  replaceOnce("src/cliMain.ts", /\.version\("[^"]+"\)/, `.version("${version}")`);
  if (buildOnly) return;
  replaceOnce("index.html", /(id="live-version">v)[^<]+</, `$1${version}<`);
  replaceOnce("index.html", /(id="live-version-2">v)[^<]+</, `$1${version}<`);
}

/** What a nightly built now reports: one patch past the last release, or the version itself while it's still unreleased. */
function nightly(date) {
  const current = JSON.parse(read("package.json")).version.replace(/-.*$/, "");
  let released = true;
  try {
    git("rev-parse", "--verify", "--quiet", `refs/tags/v${current}`);
  } catch {
    released = false;
  }
  const [major, minor, patch] = current.split(".").map(Number);
  const base = released ? `${major}.${minor}.${patch + 1}` : current;
  return `${base}-nightly.${date ?? new Date().toISOString().slice(0, 10).replace(/-/g, "")}`;
}

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.log(places()["package.json"]);
} else if (command === "check") {
  const found = places();
  const expected = found["package.json"];
  const off = Object.entries(found).filter(([, version]) => version !== expected);
  if (off.length) fail(`package.json says ${expected}, but:\n${off.map(([place, version]) => `  ${place}: ${version ?? "not found"}`).join("\n")}\nRun: npm run bump -- ${expected}`);
  console.log(expected);
} else if (command === "set") {
  set(args.find((a) => !a.startsWith("--")), args.includes("--build"));
} else if (command === "nightly") {
  console.log(nightly(args[0]));
} else if (command === "notes") {
  console.log(notes(args[0]));
} else {
  fail(`Unknown command: ${command}. See the top of scripts/version.mjs.`);
}
