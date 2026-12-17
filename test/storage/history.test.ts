import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { ScanReport } from "../../src/scan/report.js";
import type { SettingIndexEntry } from "../../src/scan/types.js";

// The database lives under the home directory, fixed when the storage module loads — so the home
// directory is pointed at a scratch folder first, and the modules are loaded only after that.
const home = mkdtempSync(join(tmpdir(), "intuneatlas-history-test-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
const { getDb } = await import("../../src/storage/db.js");
const { recordScan } = await import("../../src/storage/scans.js");
const { countRecentHistory, getRecentHistory, getSettingHistory, recordPushedChange } = await import("../../src/storage/history.js");
after(() => {
  getDb().close();
  rmSync(home, { recursive: true, force: true });
});

function entry(key: string, sources: Array<[policyId: string, value: string, deployed?: boolean]>): SettingIndexEntry {
  return {
    key,
    name: key,
    cspPath: "",
    category: "C",
    platform: "windows10",
    values: sources.map(([, value]) => value),
    sources: sources.map(([policyId, value, deployed = true]) => ({ policyId, policyName: `Policy ${policyId}`, value, deployed })),
    conflict: false,
    state: "Not checked",
    definitionId: key,
    recs: [],
  };
}
function scan(tenant: string, scannedAt: string, settings: SettingIndexEntry[]): ScanReport {
  return { scannedAt, flow: "test", tenant, policyCount: 1, legacyPolicyCount: 0, settingCount: settings.length, conflictCount: 0, belowBaselineCount: 0, settings, compliancePolicies: [], enrollmentConfigurations: [] };
}

test("history: scans stored before history existed are turned into it once, each tenant on its own", () => {
  const db = getDb();
  // Three scans of one tenant and one of another, recorded as an older version would have: no history rows, no marker.
  recordScan(scan("contoso", "2026-01-01T08:00:00.000Z", [entry("defer", [["p1", "14"]])]));
  recordScan(scan("fabrikam", "2026-01-02T08:00:00.000Z", [entry("defer", [["x1", "30"]])]));
  recordScan(scan("contoso", "2026-01-03T08:00:00.000Z", [entry("defer", [["p1", "7"]])]));
  recordScan(scan("contoso", "2026-01-05T08:00:00.000Z", [entry("defer", [["p1", "7"], ["p2", "0"]])]));
  db.exec("DELETE FROM setting_history; DELETE FROM config WHERE key = 'history_backfilled';");

  const history = getSettingHistory("contoso", "defer");

  assert.deepEqual(
    history.map((e) => [e.at, e.since, e.kind, e.policyName, e.from, e.to]),
    [
      ["2026-01-05T08:00:00.000Z", "2026-01-03T08:00:00.000Z", "added", "Policy p2", undefined, "0"],
      ["2026-01-03T08:00:00.000Z", "2026-01-01T08:00:00.000Z", "changed", "Policy p1", "14", "7"],
    ],
  );
  // The other tenant's single scan has nothing before it, and isn't compared with contoso's.
  assert.deepEqual(getSettingHistory("fabrikam", "defer"), []);
  // Asking again doesn't build it twice.
  assert.equal(getSettingHistory("contoso", "defer").length, 2);
});

test("history: each new scan adds what changed since the tenant's last one", () => {
  recordScan(scan("contoso", "2026-01-08T08:00:00.000Z", [entry("defer", [["p1", "7", false]]), entry("tamper", [["p3", "Enabled"]])]));

  assert.deepEqual(
    getSettingHistory("contoso", "defer").slice(0, 2).map((e) => [e.at, e.kind, e.policyName, e.from]),
    [
      ["2026-01-08T08:00:00.000Z", "removed", "Policy p2", "0"],
      ["2026-01-08T08:00:00.000Z", "unassigned", "Policy p1", undefined],
    ],
  );
  assert.deepEqual(
    getSettingHistory("contoso", "tamper").map((e) => [e.kind, e.to]),
    [["added", "Enabled"]],
  );

  // A scan with nothing different records nothing.
  recordScan(scan("contoso", "2026-01-09T08:00:00.000Z", [entry("defer", [["p1", "7", false]]), entry("tamper", [["p3", "Enabled"]])]));
  assert.equal(getSettingHistory("contoso", "defer").length, 4);
  assert.equal(getSettingHistory("contoso", "tamper").length, 1);
});

test("history: a pushed change is recorded first-hand with who and why, and the scan that sees it confirms it instead of repeating it", () => {
  // As the write action will call it, once Graph has accepted the change.
  recordPushedChange({
    tenant: "contoso",
    settingKey: "tamper",
    policyId: "p3",
    policyName: "Policy p3",
    from: "Enabled",
    to: "Disabled",
    pushedBy: "Alex Meyer",
    stagedBy: "Sam Okafor",
    reviewedBy: "Alex Meyer",
    reason: "Imaging project needs it off until Friday.",
    at: "2026-01-10T09:00:00.000Z",
  });

  // On record straight away — no scan needed.
  const [pushed] = getSettingHistory("contoso", "tamper");
  assert.deepEqual(
    { ...pushed, id: 0 },
    {
      id: 0,
      at: "2026-01-10T09:00:00.000Z",
      since: null,
      kind: "pushed",
      policyId: "p3",
      policyName: "Policy p3",
      from: "Enabled",
      to: "Disabled",
      pushedBy: "Alex Meyer",
      stagedBy: "Sam Okafor",
      reviewedBy: "Alex Meyer",
      reason: "Imaging project needs it off until Friday.",
    },
  );

  // The next scan sees the pushed value: that confirms the entry, it isn't a second change.
  recordScan(scan("contoso", "2026-01-10T12:00:00.000Z", [entry("defer", [["p1", "7", false]]), entry("tamper", [["p3", "Disabled"]])]));
  const afterScan = getSettingHistory("contoso", "tamper");
  assert.deepEqual(afterScan.map((e) => e.kind), ["pushed", "added"]);
  assert.equal(afterScan[0].confirmedAt, "2026-01-10T12:00:00.000Z");

  // Someone changing it back by hand afterwards is an observation like any other — no reason, nobody named.
  recordScan(scan("contoso", "2026-01-11T12:00:00.000Z", [entry("defer", [["p1", "7", false]]), entry("tamper", [["p3", "Enabled"]])]));
  const [changedBack] = getSettingHistory("contoso", "tamper");
  assert.deepEqual([changedBack.kind, changedBack.from, changedBack.to, changedBack.reason, changedBack.pushedBy], ["changed", "Disabled", "Enabled", undefined, undefined]);
});

test("history: a scan showing a different value than the one pushed doesn't confirm the push", () => {
  recordPushedChange({ tenant: "contoso", settingKey: "defer", policyId: "p1", policyName: "Policy p1", from: "7", to: "3", pushedBy: "Alex Meyer", stagedBy: "Alex Meyer", reviewedBy: "Sam Okafor", reason: "Faster patching.", at: "2026-01-12T09:00:00.000Z" });
  recordScan(scan("contoso", "2026-01-12T12:00:00.000Z", [entry("defer", [["p1", "5", false]]), entry("tamper", [["p3", "Enabled"]])]));

  const [observed, pushed] = getSettingHistory("contoso", "defer");
  assert.deepEqual([observed.kind, observed.from, observed.to], ["changed", "7", "5"]);
  assert.equal(pushed.kind, "pushed");
  assert.equal(pushed.confirmedAt, undefined);
});

test("history: a pushed removal is confirmed by the scan that finds the policy no longer setting it", () => {
  recordPushedChange({ tenant: "contoso", settingKey: "tamper", policyId: "p3", policyName: "Policy p3", from: "Enabled", to: "Not configured", pushedBy: "Alex Meyer", stagedBy: "Alex Meyer", reviewedBy: "Sam Okafor", reason: "Moved to the baseline policy.", at: "2026-01-13T09:00:00.000Z" });
  recordScan(scan("contoso", "2026-01-13T12:00:00.000Z", [entry("defer", [["p1", "5", false]])]));

  const [latest] = getSettingHistory("contoso", "tamper");
  // One entry for it — the push, now confirmed — not a second, anonymous "no longer sets it".
  assert.deepEqual([latest.kind, latest.to, latest.confirmedAt], ["pushed", "Not configured", "2026-01-13T12:00:00.000Z"]);
  assert.equal(getSettingHistory("contoso", "tamper").filter((e) => e.kind === "removed").length, 0);
});

test("history: the whole tenant's in one list, newest first, each event named by its setting", () => {
  recordScan(scan("northwind", "2026-02-01T08:00:00.000Z", [{ ...entry("cam::windows10", [["n1", "Block"]]), name: "Allow Camera" }]));
  recordScan(scan("northwind", "2026-02-02T08:00:00.000Z", [{ ...entry("cam::windows10", [["n1", "Allow"]]), name: "Allow Camera" }, { ...entry("bt::windows10", [["n2", "Off"]]), name: "Bluetooth" }]));
  // A setting no longer in the tenant keeps the name it had in the last scan that had it.
  recordScan(scan("northwind", "2026-02-03T08:00:00.000Z", [{ ...entry("cam::windows10", [["n1", "Allow"]]), name: "Allow Camera" }]));

  const log = getRecentHistory("northwind");
  assert.deepEqual(
    log.map((e) => [e.at.slice(0, 10), e.settingKey, e.settingName, e.kind]),
    [
      ["2026-02-03", "bt::windows10", "Bluetooth", "removed"],
      ["2026-02-02", "bt::windows10", "Bluetooth", "added"],
      ["2026-02-02", "cam::windows10", "Allow Camera", "changed"],
    ],
  );
  assert.equal(getRecentHistory("northwind", { limit: 1 }).length, 1);
  // A page further on starts where the one before ended.
  assert.deepEqual(getRecentHistory("northwind", { limit: 2, offset: 1 }).map((e) => e.kind), ["added", "changed"]);
  // Another tenant's history isn't in it.
  assert.ok(log.every((e) => !e.policyName.includes("p1")));
});

test("history: long values are cut short in the tenant-wide log, and kept whole in the setting's own", () => {
  const long = "x".repeat(500);
  recordScan(scan("tailspin", "2026-03-01T08:00:00.000Z", [entry("blob::windows10", [["t1", "short"]])]));
  recordScan(scan("tailspin", "2026-03-02T08:00:00.000Z", [entry("blob::windows10", [["t1", long]])]));
  const [logged] = getRecentHistory("tailspin");
  assert.equal(logged.to!.length, 201);
  assert.ok(logged.to!.endsWith("…"));
  assert.equal(getSettingHistory("tailspin", "blob::windows10")[0].to, long);
});

test("history: the tenant-wide log is searched, filtered and narrowed to a viewer's policies in the query, with counts to match", () => {
  recordScan(scan("woodgrove", "2026-04-01T08:00:00.000Z", [{ ...entry("cam::windows10", [["w1", "Block"]]), name: "Allow Camera" }, { ...entry("bt::windows10", [["w2", "Off"]]), name: "Bluetooth" }]));
  recordScan(scan("woodgrove", "2026-04-02T08:00:00.000Z", [{ ...entry("cam::windows10", [["w1", "Allow"]]), name: "Allow Camera" }, { ...entry("bt::windows10", [["w2", "On_100%"]]), name: "Bluetooth" }]));
  recordPushedChange({ tenant: "woodgrove", settingKey: "cam::windows10", policyId: "w1", policyName: "Policy w1", from: "Allow", to: "Block", pushedBy: "Sam", stagedBy: "Sam", reviewedBy: "Kim", reason: "Kiosks again" });

  const names = (q: Parameters<typeof getRecentHistory>[1]) => getRecentHistory("woodgrove", q).map((e) => `${e.settingName}:${e.kind}`);
  assert.deepEqual(names({ kind: "pushed" }), ["Allow Camera:pushed"]);
  assert.deepEqual(names({ kind: "seen" }).sort(), ["Allow Camera:changed", "Bluetooth:changed"]);
  // Every word has to be found somewhere: the setting's name, the policy, a value, the reason or a person.
  assert.deepEqual(names({ words: ["camera", "kiosks"] }), ["Allow Camera:pushed"]);
  assert.deepEqual(names({ words: ["kim"] }), ["Allow Camera:pushed"]);
  // What's typed means itself — % and _ aren't wildcards.
  assert.deepEqual(names({ words: ["on_100%"] }), ["Bluetooth:changed"]);
  assert.deepEqual(names({ words: ["o%f"] }), []);
  // A viewer who may see only w2 sees only its events — on the page and in the counts.
  assert.deepEqual(names({ policyIds: ["w2"] }), ["Bluetooth:changed"]);
  assert.deepEqual(countRecentHistory("woodgrove", { policyIds: ["w2"] }), { pushed: 0, seen: 1 });
  assert.deepEqual(countRecentHistory("woodgrove", {}), { pushed: 1, seen: 2 });
  assert.deepEqual(countRecentHistory("woodgrove", { words: ["camera"] }), { pushed: 1, seen: 1 });
});

test("history: a scan of part of the tenant, set into the stored one, records nothing about the part it couldn't see", async () => {
  const { mergeScans } = await import("../../src/scan/merge.js");
  const { getLatestScan } = await import("../../src/storage/scans.js");
  const tenant = "scoped-tenant";
  const seen = (at: string, ids: string[]) => Object.fromEntries(ids.map((id) => [id, { kind: "catalog" as const, seenAt: at }]));

  // Someone who sees everything.
  recordScan({ ...scan(tenant, "2026-12-01T08:00:00.000Z", [entry("camera", [["berlin", "Block"]]), entry("defer", [["munich", "7"]])]), policies: seen("2026-12-01T08:00:00.000Z", ["berlin", "munich"]) });
  // Someone scoped to Berlin, which changes its camera setting.
  const berlin = { ...scan(tenant, "2026-12-02T08:00:00.000Z", [entry("camera", [["berlin", "Allow"]])]), policies: seen("2026-12-02T08:00:00.000Z", ["berlin"]) };
  recordScan(mergeScans(getLatestScan(tenant)!, berlin, new Set()));

  assert.deepEqual(getSettingHistory(tenant, "defer"), [], "Munich's setting isn't recorded as removed");
  assert.deepEqual(getSettingHistory(tenant, "camera").map((e) => [e.kind, e.policyId, e.from, e.to]), [["changed", "berlin", "Block", "Allow"]]);
  // Kept with the scan: Munich last seen on the first day.
  assert.deepEqual(getLatestScan(tenant)?.policies?.munich, { kind: "catalog", seenAt: "2026-12-01T08:00:00.000Z" });

  // Munich's policy is deleted, and Berlin's scanner finds it gone.
  const later = { ...scan(tenant, "2026-12-03T08:00:00.000Z", [entry("camera", [["berlin", "Allow"]])]), policies: seen("2026-12-03T08:00:00.000Z", ["berlin"]) };
  recordScan(mergeScans(getLatestScan(tenant)!, later, new Set(["munich"])));
  // Recorded as what it is: the policy is gone, not a setting taken out of it.
  assert.deepEqual(getSettingHistory(tenant, "defer").map((e) => [e.kind, e.policyId]), [["deleted", "munich"]]);
});

test("history: where the audit log was read, an entry names who wrote to its policy between the two scans, and who deleted it", () => {
  const tenant = "audited-tenant";
  const seen = (at: string, ids: string[]) => Object.fromEntries(ids.map((id) => [id, { kind: "catalog" as const, seenAt: at }]));
  const audit = (at: string, policyId: string, by: string, deleted = false) => ({ at, policyId, by, deleted });
  recordScan({ ...scan(tenant, "2026-12-01T08:00:00.000Z", [entry("camera", [["a", "Block"]]), entry("usb", [["a", "Block"], ["b", "Allow"]]), entry("wifi", [["c", "On"]])]), policies: seen("2026-12-01T08:00:00.000Z", ["a", "b", "c"]) });
  recordScan(
    { ...scan(tenant, "2026-12-02T08:00:00.000Z", [entry("camera", [["a", "Allow"]]), entry("usb", [["a", "Block"], ["b", "Block"]])]), policies: seen("2026-12-02T08:00:00.000Z", ["a", "b"]) },
    [
      // Before the earlier scan: part of what that scan already saw.
      audit("2026-12-01T07:00:00Z", "a", "early@contoso.com"),
      audit("2026-12-01T09:00:00Z", "a", "kim@contoso.com"),
      audit("2026-12-01T10:00:00Z", "a", "Automation app"),
      audit("2026-12-01T11:00:00Z", "a", "kim@contoso.com"),
      // Created it once upon a time is not who deleted it.
      audit("2026-12-01T09:30:00Z", "c", "kim@contoso.com"),
      audit("2026-12-01T12:00:00Z", "c", "sam@contoso.com", true),
    ],
  );
  const of = (key: string) => getSettingHistory(tenant, key).map((e) => [e.kind, e.policyId, e.changedBy, e.pushedBy]);
  assert.deepEqual(of("camera"), [["changed", "a", "kim@contoso.com, Automation app", undefined]]);
  assert.deepEqual(of("usb"), [["changed", "b", undefined, undefined]], "nobody in the log for that policy: no name");
  assert.deepEqual(of("wifi"), [["deleted", "c", "sam@contoso.com", undefined]]);
  // Found by name in the log on the Changes page.
  assert.deepEqual(getRecentHistory(tenant, { words: ["kim@contoso"] }).map((e) => e.settingKey), ["camera"]);

  // A scan without the log, as before: entries without a name.
  recordScan({ ...scan(tenant, "2026-12-03T08:00:00.000Z", [entry("camera", [["a", "Block"]]), entry("usb", [["a", "Block"], ["b", "Block"]])]), policies: seen("2026-12-03T08:00:00.000Z", ["a", "b"]) });
  assert.equal(getSettingHistory(tenant, "camera")[0].changedBy, undefined);
});
