import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeScans, policiesGone } from "../../src/scan/merge.js";
import type { ScanReport } from "../../src/scan/report.js";
import type { SettingIndexEntry } from "../../src/scan/types.js";
import type { PolicyKind } from "../../src/scan/visibility.js";

function entry(key: string, sources: Array<[policyId: string, value: string]>): SettingIndexEntry {
  return {
    key,
    name: key,
    cspPath: "",
    category: "C",
    platform: "windows10",
    values: sources.map(([, value]) => value),
    sources: sources.map(([policyId, value]) => ({ policyId, policyName: `Policy ${policyId}`, value, deployed: true, targets: [{ kind: "allDevices" }] })),
    conflict: false,
    state: "Not checked",
    definitionId: key,
    recs: [],
  };
}

function scan(scannedAt: string, settings: SettingIndexEntry[], policies: Record<string, PolicyKind>, extra: Partial<ScanReport> = {}): ScanReport {
  return {
    scannedAt,
    flow: "test",
    tenant: "contoso",
    policyCount: 0,
    legacyPolicyCount: 0,
    settingCount: settings.length,
    conflictCount: 0,
    belowBaselineCount: 0,
    settings,
    compliancePolicies: [],
    enrollmentConfigurations: [],
    policies: Object.fromEntries(Object.entries(policies).map(([id, kind]) => [id, { kind, seenAt: scannedAt }])),
    ...extra,
  };
}

const MONDAY = "2026-12-01T08:00:00.000Z";
const TUESDAY = "2026-12-02T08:00:00.000Z";

test("mergeScans: a scan of part of the tenant refreshes that part and keeps the rest as last seen", () => {
  // Monday, someone who sees everything: Berlin's and Munich's policies.
  const full = scan(MONDAY, [entry("camera", [["berlin", "Block"], ["munich", "Block"]]), entry("defer", [["munich", "7"]])], { berlin: "catalog", munich: "catalog" });
  // Tuesday, someone scoped to Berlin, which now allows the camera.
  const berlin = scan(TUESDAY, [entry("camera", [["berlin", "Allow"]])], { berlin: "catalog" });

  const merged = mergeScans(full, berlin, new Set());
  const camera = merged.settings.find((e) => e.key === "camera")!;
  assert.deepEqual(camera.sources.map((s) => [s.policyId, s.value]), [["berlin", "Allow"], ["munich", "Block"]]);
  assert.equal(camera.conflict, true, "worked out again across both: Berlin's new value against Munich's");
  assert.equal(camera.state, "Conflict");
  assert.deepEqual(merged.settings.find((e) => e.key === "defer")?.sources.map((s) => s.value), ["7"], "a setting only Munich sets is kept whole");
  assert.deepEqual(merged.policies, { berlin: { kind: "catalog", seenAt: TUESDAY }, munich: { kind: "catalog", seenAt: MONDAY } });
  assert.equal(merged.policyCount, 2);
  assert.equal(merged.conflictCount, 1);
});

test("mergeScans: a policy gone from Intune is dropped, and a setting nothing sets any more with it", () => {
  const full = scan(MONDAY, [entry("camera", [["berlin", "Block"]]), entry("defer", [["munich", "7"]])], { berlin: "catalog", munich: "catalog" });
  const berlin = scan(TUESDAY, [entry("camera", [["berlin", "Block"]])], { berlin: "catalog" });
  const merged = mergeScans(full, berlin, new Set(["munich"]));
  assert.deepEqual(merged.settings.map((e) => e.key), ["camera"]);
  assert.deepEqual(Object.keys(merged.policies!), ["berlin"]);
});

test("mergeScans: compliance and enrollment policies outside the scan are carried too", () => {
  const policy = (id: string) => ({ id, name: id, platform: "windows10", deployed: true });
  const full = scan(MONDAY, [], { c1: "compliance", e1: "enrollment" }, { compliancePolicies: [policy("c1")], enrollmentConfigurations: [policy("e1")] });
  // This scanner can't read enrollment at all.
  const partial = scan(TUESDAY, [], { c1: "compliance" }, { compliancePolicies: [policy("c1")], unreadable: ["enrollment"] });
  const merged = mergeScans(full, partial, new Set());
  assert.deepEqual(merged.enrollmentConfigurations.map((p) => p.id), ["e1"]);
  assert.deepEqual(merged.compliancePolicies.map((p) => p.id), ["c1"]);
  assert.deepEqual(merged.unreadable, ["enrollment"]);
});

function mockGraph(t: { after: (fn: () => void) => void }, answer: (path: string) => number | { status: number; code: string }): string[] {
  const asked: string[] = [];
  const original = global.fetch;
  t.after(() => {
    global.fetch = original;
  });
  global.fetch = (async (url: string | URL | Request) => {
    const path = String(url).split("/deviceManagement/")[1].split("?")[0];
    asked.push(path);
    const answered = answer(path);
    const { status, code } = typeof answered === "number" ? { status: answered, code: "" } : answered;
    return new Response(JSON.stringify(status === 200 ? { id: path } : { error: { code } }), { status, statusText: String(status), headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return asked;
}

test("policiesGone: gone only when every place it could be answers 404; forbidden keeps it; an unreadable kind isn't asked about", async (t) => {
  const asked = mockGraph(t, (path) => (path.endsWith("/out-of-scope") ? 403 : 404));
  const before = scan(MONDAY, [], { deleted: "catalog", "out-of-scope": "catalog", seen: "catalog", enrollment1: "enrollment" });
  const after = scan(TUESDAY, [], { seen: "catalog" }, { unreadable: ["enrollment"] });

  assert.deepEqual([...(await policiesGone("token", before, after))], ["deleted"]);
  // A Settings Catalog policy is looked for where a legacy one would be too, before it's called gone.
  assert.deepEqual(asked.sort(), ["configurationPolicies/deleted", "configurationPolicies/out-of-scope", "deviceConfigurations/deleted"]);
});

test("policiesGone: an Administrative Templates profile is looked for where those are, and gone when it isn't there", async (t) => {
  const asked = mockGraph(t, (path) => (path.endsWith("/kept") ? 200 : 404));
  const before = scan(MONDAY, [], { deleted: "adminTemplate", kept: "adminTemplate" });
  const after = scan(TUESDAY, [], {});

  assert.deepEqual([...(await policiesGone("token", before, after))], ["deleted"]);
  assert.deepEqual(asked.sort(), ["groupPolicyConfigurations/deleted", "groupPolicyConfigurations/kept"]);
});

test("policiesGone: as Intune answers live — a policy outside the scanner's scope tags is kept, one that doesn't exist is gone", async (t) => {
  mockGraph(t, (path) =>
    path.endsWith("/munich")
      ? { status: 400, code: "ConditionNotMet" }
      : path.startsWith("configurationPolicies/")
        ? { status: 400, code: "ResourceNotFound" }
        : 404,
  );
  const before = scan(MONDAY, [], { munich: "catalog", deleted: "catalog", berlin: "catalog" });
  const after = scan(TUESDAY, [], { berlin: "catalog" });
  assert.deepEqual([...(await policiesGone("token", before, after))], ["deleted"]);
});
