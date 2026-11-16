import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadBaselines } from "../../src/baselines/loader.js";
import { baselineReleaseChanges } from "../../src/knowledge/baselineReleases.js";

async function withBaselines(files: Record<string, string>, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "intuneatlas-releases-test-"));
  try {
    for (const [relPath, contents] of Object.entries(files)) {
      const full = join(dir, relPath);
      await mkdir(join(full, ".."), { recursive: true });
      await writeFile(full, contents);
    }
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** One exported Settings Catalog policy setting each choice setting to an option. */
const policy = (name: string, choices: Record<string, string>) =>
  JSON.stringify({
    "@odata.type": "#microsoft.graph.deviceManagementConfigurationPolicy",
    name,
    platforms: "windows10",
    settings: Object.entries(choices).map(([id, option], i) => ({
      id: String(i),
      settingInstance: {
        "@odata.type": "#microsoft.graph.deviceManagementConfigurationChoiceSettingInstance",
        settingDefinitionId: id,
        choiceSettingValue: { value: `${id}_${option}`, children: [] },
      },
    })),
  });
const release = (baseline: string, version: string, released: string, name?: string) =>
  `${name ? `name: ${name}\n` : ""}baseline: ${baseline}\nversion: "${version}"\nreleased: ${released}\n`;

const UAC = "uac_mode";

test("baselineReleaseChanges: each release against the one before it, in order of release date, newest first", async () => {
  await withBaselines(
    {
      // Released in the order 9.0, 10.0, 10.1 — sorting the version strings would put 10.0 first.
      "oib/windows-10.0/baseline.yml": release("windows", "10.0", "2026-09-30", "OIB Windows 10.0"),
      "oib/windows-10.0/p.json": policy("Security", { [UAC]: "1", other: "1" }),
      "oib/windows-9.0/baseline.yml": release("windows", "9.0", "2026-05-08"),
      "oib/windows-9.0/p.json": policy("Security", { [UAC]: "0", other: "1" }),
      "oib/windows-10.1/baseline.yml": release("windows", "10.1", "2026-11-05", "OIB Windows 10.1"),
      "oib/windows-10.1/p.json": policy("Security", { [UAC]: "0", other: "1" }),
    },
    async (dir) => {
      const schemas = { [UAC]: { name: "Admin Approval Mode", options: [{ id: `${UAC}_0`, label: "Legacy Admin Approval Mode" }, { id: `${UAC}_1`, label: "Administrator protection" }] } };
      const changes = baselineReleaseChanges(await loadBaselines(dir), UAC, schemas as never);
      assert.deepEqual(changes, [
        { pack: "oib/windows-10.1", name: "OIB Windows 10.1", version: "10.1", released: "2026-11-05", previousVersion: "10.0", kind: "changed", from: "Administrator protection", to: "Legacy Admin Approval Mode" },
        { pack: "oib/windows-10.0", name: "OIB Windows 10.0", version: "10.0", released: "2026-09-30", previousVersion: "9.0", kind: "changed", from: "Legacy Admin Approval Mode", to: "Administrator protection" },
      ]);
      assert.deepEqual(baselineReleaseChanges(await loadBaselines(dir), "other"), [], "a setting no release changed has nothing to show");
    },
  );
});

test("baselineReleaseChanges: a setting coming into a baseline, or leaving it, is a change too", async () => {
  await withBaselines(
    {
      "cis/win-1/baseline.yml": release("Win", "1", "2026-01-01"),
      "cis/win-1/p.json": policy("A", { kept: "1", leaving: "1" }),
      "cis/win-2/baseline.yml": release("win", "2", "2026-02-01"),
      "cis/win-2/p.json": policy("A", { kept: "1", arriving: "1" }),
    },
    async (dir) => {
      const rules = await loadBaselines(dir);
      // "Win" and "win" are one baseline.
      assert.deepEqual(
        baselineReleaseChanges(rules, "arriving").map((c) => [c.kind, c.from, c.to]),
        [["added", undefined, "arriving_1"]],
      );
      assert.deepEqual(
        baselineReleaseChanges(rules, "leaving").map((c) => [c.kind, c.from, c.to]),
        [["removed", "leaving_1", undefined]],
      );
    },
  );
});

test("baselineReleaseChanges: only releases of the same baseline are compared; packs that are no release take no part", async () => {
  await withBaselines(
    {
      "oib/windows-1/baseline.yml": release("windows", "1", "2026-01-01"),
      "oib/windows-1/p.json": policy("A", { s: "0" }),
      // Another baseline of the same source, and the same baseline name under another source.
      "oib/macos-1/baseline.yml": release("macos", "1", "2026-02-01"),
      "oib/macos-1/p.json": policy("A", { s: "1" }),
      "cis/windows-1/baseline.yml": release("windows", "1", "2026-03-01"),
      "cis/windows-1/p.json": policy("A", { s: "2" }),
      // No release at all: a baseline.yml without one, and none.
      "oib/old/baseline.yml": "name: Old\n",
      "oib/old/p.json": policy("A", { s: "3" }),
      "oib/older/p.json": policy("A", { s: "4" }),
    },
    async (dir) => {
      assert.deepEqual(baselineReleaseChanges(await loadBaselines(dir), "s"), []);
    },
  );
});

test("baselineReleaseChanges: a release's value is every policy's value for the setting together", async () => {
  await withBaselines(
    {
      "oib/windows-1/baseline.yml": release("windows", "1", "2026-01-01"),
      "oib/windows-1/pilot.json": policy("Pilot ring", { defer: "7" }),
      "oib/windows-1/broad.json": policy("Broad ring", { defer: "14" }),
      // Same two values, in policies named otherwise: no change.
      "oib/windows-2/baseline.yml": release("windows", "2", "2026-02-01"),
      "oib/windows-2/a.json": policy("Ring A", { defer: "14" }),
      "oib/windows-2/b.json": policy("Ring B", { defer: "7" }),
      // One of them moves: a change.
      "oib/windows-3/baseline.yml": release("windows", "3", "2026-03-01"),
      "oib/windows-3/a.json": policy("Ring A", { defer: "14" }),
      "oib/windows-3/b.json": policy("Ring B", { defer: "3" }),
    },
    async (dir) => {
      const changes = baselineReleaseChanges(await loadBaselines(dir), "defer");
      assert.deepEqual(
        changes.map((c) => [c.version, c.from, c.to]),
        [["3", "defer_14\ndefer_7", "defer_14\ndefer_3"]],
      );
    },
  );
});
