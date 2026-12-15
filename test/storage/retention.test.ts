import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { ScanReport } from "../../src/scan/report.js";
import type { SettingIndexEntry } from "../../src/scan/types.js";

// The database lives under HOME — a scratch one, set before anything opens it.
const home = mkdtempSync(join(tmpdir(), "intuneatlas-retention-"));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { getDb } = await import("../../src/storage/db.js");
const { getLatestScan, recordScan } = await import("../../src/storage/scans.js");
const { getRecentHistory, getSettingHistory } = await import("../../src/storage/history.js");
const { ALL_SCANS, DEFAULT_SCANS_KEPT, getScansKept, setScansKept } = await import("../../src/storage/retention.js");

after(() => {
  getDb().close();
  rmSync(home, { recursive: true, force: true });
});

function entry(key: string, name: string, value: string): SettingIndexEntry {
  return {
    key,
    name,
    cspPath: "",
    category: "C",
    platform: "windows10",
    values: [value],
    sources: [{ policyId: "p1", policyName: "Policy p1", value, deployed: true }],
    conflict: false,
    state: "Not checked",
    definitionId: key,
    recs: [],
  };
}
function scan(tenant: string, day: number, settings: SettingIndexEntry[]): ScanReport {
  return {
    scannedAt: `2026-01-${String(day).padStart(2, "0")}T08:00:00.000Z`,
    flow: "test",
    tenant,
    policyCount: 1,
    legacyPolicyCount: 0,
    settingCount: settings.length,
    conflictCount: 0,
    belowBaselineCount: 0,
    settings,
    compliancePolicies: [{ id: "c1", name: "Compliance", platform: "windows10", deployed: true }],
    enrollmentConfigurations: [],
    policies: { p1: { kind: "catalog", seenAt: `2026-01-${String(day).padStart(2, "0")}T08:00:00.000Z` } },
    groups: { available: true, names: { g1: "Group" }, contains: {} },
  };
}

/** Each of a tenant's scans, oldest first: how many settings and policies it still has, and whether its own line still carries the tenant. */
function stored(tenant: string): Array<{ day: string; settings: number; policies: number; carries: boolean }> {
  const rows = getDb()
    .prepare(
      `SELECT scanned_at, policies_json, groups_json,
              (SELECT COUNT(*) FROM settings_snapshot WHERE scan_id = s.id) AS settings,
              (SELECT COUNT(*) FROM policy_snapshot WHERE scan_id = s.id) AS policies
       FROM scans s WHERE tenant = ? ORDER BY scanned_at`,
    )
    .all(tenant) as Array<{ scanned_at: string; policies_json: string | null; groups_json: string | null; settings: number; policies: number }>;
  return rows.map((row) => ({ day: row.scanned_at.slice(8, 10), settings: row.settings, policies: row.policies, carries: row.policies_json !== null || row.groups_json !== null }));
}

test("scans kept: ten unless chosen otherwise, per tenant; nonsense is refused", () => {
  assert.equal(getScansKept("contoso"), DEFAULT_SCANS_KEPT);
  assert.equal(DEFAULT_SCANS_KEPT, 10);

  assert.equal(setScansKept("contoso", 5), 5);
  assert.equal(getScansKept("contoso"), 5);
  assert.equal(getScansKept("fabrikam"), 10, "another tenant keeps its own number");
  assert.equal(setScansKept("contoso", ALL_SCANS), ALL_SCANS);
  assert.equal(getScansKept("contoso"), ALL_SCANS);

  for (const bad of [-1, 2.5, NaN, Infinity, 10_001, "5", null]) assert.throws(() => setScansKept("contoso", bad as number), /whole number/);
  assert.equal(getScansKept("contoso"), ALL_SCANS, "a refused number changes nothing");
});

test("scans kept: storing a scan empties the tenant's scans beyond the number kept, and nothing else", () => {
  setScansKept("contoso", 2);
  setScansKept("fabrikam", ALL_SCANS);
  for (let day = 1; day <= 4; day++) {
    recordScan(scan("contoso", day, [entry("defer", "Defer updates", String(day)), entry("steady", "Steady", "on")]));
    recordScan(scan("fabrikam", day, [entry("defer", "Defer updates", String(day))]));
  }

  assert.deepEqual(stored("contoso"), [
    { day: "01", settings: 0, policies: 0, carries: false },
    { day: "02", settings: 0, policies: 0, carries: false },
    { day: "03", settings: 2, policies: 1, carries: true },
    { day: "04", settings: 2, policies: 1, carries: true },
  ]);
  // A tenant that keeps every scan, and its neighbour's number, are left alone.
  assert.deepEqual(
    stored("fabrikam").map((s) => s.settings),
    [1, 1, 1, 1],
  );

  // What the app shows is the latest scan, whole.
  const latest = getLatestScan("contoso");
  assert.equal(latest?.scannedAt, "2026-01-04T08:00:00.000Z");
  assert.deepEqual(latest?.settings.map((s) => [s.key, s.values[0]]), [["defer", "4"], ["steady", "on"]]);
  assert.equal(latest?.compliancePolicies.length, 1);
  assert.deepEqual(latest?.groups?.names, { g1: "Group" });
});

test("scans kept: the history of scans that were emptied is all still there", () => {
  assert.deepEqual(
    getSettingHistory("contoso", "defer").map((e) => [e.at.slice(8, 10), e.since?.slice(8, 10), e.kind, e.from, e.to]),
    [
      ["04", "03", "changed", "3", "4"],
      ["03", "02", "changed", "2", "3"],
      ["02", "01", "changed", "1", "2"],
    ],
  );
});

test("scans kept: a scan after some were emptied is compared with the one before it, not with an emptied one", () => {
  recordScan(scan("contoso", 5, [entry("defer", "Defer updates", "5"), entry("steady", "Steady", "on")]));

  const history = getSettingHistory("contoso", "defer");
  assert.deepEqual([history[0].at.slice(8, 10), history[0].since?.slice(8, 10), history[0].from, history[0].to], ["05", "04", "4", "5"]);
  assert.equal(history.length, 4);
  // Nothing was "added": the setting that never changed has no history at all.
  assert.deepEqual(getSettingHistory("contoso", "steady"), []);
  assert.deepEqual(
    stored("contoso").map((s) => s.settings),
    [0, 0, 0, 2, 2],
  );
});

test("scans kept: the log still names a setting no scan that is kept has any more", () => {
  setScansKept("contoso", 1);
  // The setting goes from every policy, then two more scans push the last one that had it out of what is kept.
  recordScan(scan("contoso", 6, [entry("steady", "Steady", "on")]));
  recordScan(scan("contoso", 7, [entry("steady", "Steady", "on")]));
  recordScan(scan("contoso", 8, [entry("steady", "Steady", "on")]));
  assert.deepEqual(
    stored("contoso").map((s) => s.settings),
    [0, 0, 0, 0, 0, 0, 0, 1],
  );

  const removed = getRecentHistory("contoso").find((e) => e.kind === "removed");
  assert.equal(removed?.settingKey, "defer");
  assert.equal(removed?.settingName, "Defer updates");
  // And by its name it can still be searched for.
  assert.equal(getRecentHistory("contoso", { words: ["defer updates"] }).length, 5);
});

test("scans kept: a number set below one still keeps the latest scan", async () => {
  const { pruneScans } = await import("../../src/storage/retention.js");
  assert.equal(pruneScans(getDb(), "fabrikam", 1), 3);
  assert.equal(pruneScans(getDb(), "fabrikam", 1), 0, "nothing left to empty the second time");
  assert.deepEqual(
    stored("fabrikam").map((s) => s.settings),
    [0, 0, 0, 1],
  );
});

test("scans kept: a database from before settings had names of their own gets them from its scans", async () => {
  getDb().exec("DELETE FROM setting_names");
  // Opened again, as the next start of the app would: a second copy of the module, with a connection of its own.
  const copy: string = "../../src/storage/db.js?reopened";
  const again = (await import(copy)) as typeof import("../../src/storage/db.js");
  const reopened = again.getDb();
  try {
    const names = reopened.prepare("SELECT key, name FROM setting_names ORDER BY key").all() as Array<{ key: string; name: string }>;
    assert.deepEqual(names.map((n) => [n.key, n.name]), [["defer", "Defer updates"], ["steady", "Steady"]]);
  } finally {
    reopened.close();
  }
});
