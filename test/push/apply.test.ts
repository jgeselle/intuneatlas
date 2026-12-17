import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { ViewerIdentity } from "../../src/auth/webSession.js";
import type { SettingIndexEntry } from "../../src/scan/types.js";

// Storage lives under the home directory, fixed when its module loads — point that at a scratch folder first.
const home = mkdtempSync(join(tmpdir(), "intuneatlas-push-test-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
const { getDb } = await import("../../src/storage/db.js");
const { stageChange, updateReviewer, getAllChanges } = await import("../../src/storage/changes.js");
const { getSettingHistory } = await import("../../src/storage/history.js");
const { applyPush } = await import("../../src/push/apply.js");
const { PushRefused } = await import("../../src/push/values.js");
const { complianceSettingsOf } = await import("../../src/scan/complianceSettings.js");
after(() => {
  getDb().close();
  rmSync(home, { recursive: true, force: true });
});

const WINDOWS = "#microsoft.graph.windows10CompliancePolicy";
const LEN = "compliance.windows10.passwordMinimumLength";
const admin: ViewerIdentity = { id: "oid-alex", name: "Alex Meyer", email: "alex@x.com", role: "admin" };
const lengthNode = (n: number) => complianceSettingsOf({ "@odata.type": WINDOWS, passwordMinimumLength: n })[0].structured!;

/** A tenant with one compliance policy; records what is written to it. */
function fakeTenant(t: { after: (fn: () => void) => void }, policy: Record<string, unknown>) {
  const original = global.fetch;
  t.after(() => {
    global.fetch = original;
  });
  const writes: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  global.fetch = (async (input: string | URL, init?: RequestInit) => {
    const path = decodeURIComponent(String(input)).replace("https://graph.microsoft.com/beta", "");
    const json = (status: number, body: unknown) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (init?.method && init.method !== "GET") {
      writes.push({ method: init.method, path, body: JSON.parse(String(init.body)) });
      return init.method === "POST" ? json(201, { id: "created-id" }) : json(204, null);
    }
    return path.startsWith("/deviceManagement/deviceCompliancePolicies/c1") ? json(200, policy) : json(404, {});
  }) as typeof fetch;
  return writes;
}

function reportWith(value: number): { settings: SettingIndexEntry[] } {
  return {
    settings: [
      {
        key: `${LEN}::windows10`,
        name: "Minimum password length",
        cspPath: "",
        category: "System Security",
        platform: "windows10",
        values: [String(value)],
        sources: [{ policyId: "c1", policyName: "Windows compliance", value: String(value), deployed: true, structured: lengthNode(value) }],
        conflict: false,
        state: "Not checked",
        definitionId: LEN,
        recs: [],
      },
    ],
  };
}

test("applyPush: writes the change, records who and why in the setting's history, closes the staged change, and brings the report up to date", async (t) => {
  const writes = fakeTenant(t, { "@odata.type": WINDOWS, id: "c1", displayName: "Windows compliance", passwordMinimumLength: 8 });
  const staged = stageChange(
    "contoso",
    { targetKey: `${LEN}::windows10::c1`, targetName: "Minimum password length", settingKey: `${LEN}::windows10`, policyId: "c1", policyName: "Windows compliance", ruleId: "r", from: "8", to: "14", toStructured: lengthNode(14), reason: "Baseline asks for 14." },
    "oid-sam",
    "Sam Okafor",
  );

  // Staged with a reason but not reviewed: not ready, nothing is written.
  await assert.rejects(applyPush(staged.id, "write-token", admin, reportWith(8), "contoso"), PushRefused);
  assert.deepEqual(writes, []);

  updateReviewer("contoso", staged.id, "Alex Meyer");
  const result = await applyPush(staged.id, "write-token", admin, reportWith(8), "contoso");

  assert.deepEqual(writes, [{ method: "PATCH", path: "/deviceManagement/deviceCompliancePolicies/c1", body: { "@odata.type": WINDOWS, passwordMinimumLength: 14 } }]);
  assert.deepEqual([result.closed.map((c) => c.id), result.policyName, result.created], [[staged.id], "Windows compliance", false]);
  assert.deepEqual(getAllChanges("contoso"), {});

  const [entry] = getSettingHistory("contoso", `${LEN}::windows10`);
  assert.deepEqual(
    [entry.kind, entry.policyId, entry.from, entry.to, entry.pushedBy, entry.stagedBy, entry.reviewedBy, entry.reason],
    ["pushed", "c1", "8", "14", "Alex Meyer", "Sam Okafor", "Alex Meyer", "Baseline asks for 14."],
  );

  const [setting] = (result.report as { settings: SettingIndexEntry[] }).settings;
  assert.deepEqual([setting.values, setting.sources[0].value, setting.sources[0].structured], [["14"], "14", lengthNode(14)]);
});

test("applyPush: where a second person is asked for, a change isn't pushed by who staged it — by id, and only where asked", async (t) => {
  const writes = fakeTenant(t, { "@odata.type": WINDOWS, id: "c1", displayName: "Windows compliance", passwordMinimumLength: 8 });
  const stage = (tenant: string) => {
    const staged = stageChange(
      tenant,
      { targetKey: `${LEN}::windows10::c1`, targetName: "Minimum password length", settingKey: `${LEN}::windows10`, policyId: "c1", policyName: "Windows compliance", ruleId: "r", from: "8", to: "14", toStructured: lengthNode(14), reason: "Baseline asks for 14." },
      "oid-sam",
      "Sam Okafor",
    );
    updateReviewer(tenant, staged.id, "Sam Okafor");
    return staged;
  };
  const sam: ViewerIdentity = { id: "oid-sam", name: "Sam Okafor", email: "sam@x.com", role: "member" };
  // Someone else with the same name is someone else.
  const namesake: ViewerIdentity = { ...sam, id: "oid-other-sam" };

  const staged = stage("fabrikam");
  await assert.rejects(applyPush(staged.id, "write-token", sam, reportWith(8), "fabrikam", { secondPerson: true }), (err: Error) => err instanceof PushRefused && /someone other than who staged it/.test(err.message));
  assert.deepEqual(writes, [], "nothing written");
  assert.equal(Object.keys(getAllChanges("fabrikam")).length, 1, "still staged");

  await applyPush(staged.id, "write-token", namesake, reportWith(8), "fabrikam", { secondPerson: true });
  assert.equal(writes.length, 1);
  assert.deepEqual(getAllChanges("fabrikam"), {});

  // Not asked for, as on any instance started without it: whoever staged it pushes it.
  const again = stage("fabrikam");
  await applyPush(again.id, "write-token", sam, reportWith(8), "fabrikam");
  assert.equal(writes.length, 2);
});

test("applyPush: where a second person is asked for, a new policy isn't created by anyone who staged one of its settings", async (t) => {
  const writes = fakeTenant(t, {});
  const stage = (key: string, by: string) => {
    const staged = stageChange(
      "tailspin",
      { targetKey: `${key}::windows10::new::Fresh`, targetName: key, settingKey: `${key}::windows10`, policyId: "", policyName: "Fresh", targetKind: "new", ruleId: "r", from: "", to: "14", toStructured: lengthNode(14), reason: "Wanted." },
      by,
      by,
    );
    updateReviewer("tailspin", staged.id, "Someone");
    return staged;
  };
  const first = stage(LEN, "oid-sam");
  stage("compliance.windows10.passwordMinimumCharacterSetCount", "oid-kim");
  const viewer = (id: string): ViewerIdentity => ({ id, name: id, email: id + "@x.com", role: "member" });

  for (const id of ["oid-sam", "oid-kim"]) {
    await assert.rejects(applyPush(first.id, "write-token", viewer(id), null, "tailspin", { secondPerson: true }), (err: Error) => err instanceof PushRefused && /at least one of the settings of "Fresh"/.test(err.message));
  }
  assert.deepEqual(writes, []);
  assert.equal(Object.keys(getAllChanges("tailspin")).length, 2);
});

test("applyPush: a change whose text isn't what its value reads as is not written — what was reviewed is what is pushed", async (t) => {
  const writes = fakeTenant(t, { "@odata.type": WINDOWS, id: "c1", displayName: "Windows compliance", passwordMinimumLength: 8 });
  // As a hand-made request could have stored it before staging held the two together: reads 14, would write 4.
  const staged = stageChange(
    "wingtip",
    { targetKey: `${LEN}::windows10::c1`, targetName: "Minimum password length", settingKey: `${LEN}::windows10`, policyId: "c1", policyName: "Windows compliance", ruleId: "r", from: "8", to: "14", toStructured: lengthNode(4), reason: "Baseline asks for 14." },
    "oid-sam",
    "Sam Okafor",
  );
  updateReviewer("wingtip", staged.id, "Alex Meyer");
  await assert.rejects(applyPush(staged.id, "write-token", admin, reportWith(8), "wingtip"), (err: Error) => err instanceof PushRefused && /doesn't read as what would be written/.test(err.message));
  assert.deepEqual(writes, []);
  assert.equal(Object.keys(getAllChanges("wingtip")).length, 1, "still staged");
  assert.deepEqual(getSettingHistory("wingtip", `${LEN}::windows10`), [], "and nothing in the history");
});

test("applyPush: a change edited after the page showed it is not pushed; as the page showed it, it is", async (t) => {
  const writes = fakeTenant(t, { "@odata.type": WINDOWS, id: "c1", displayName: "Windows compliance", passwordMinimumLength: 8 });
  const stage = (to: number) =>
    stageChange(
      "adatum",
      { targetKey: `${LEN}::windows10::c1`, targetName: "Minimum password length", settingKey: `${LEN}::windows10`, policyId: "c1", policyName: "Windows compliance", ruleId: "r", from: "8", to: String(to), toStructured: lengthNode(to), reason: "Baseline asks for it." },
      "oid-sam",
      "Sam Okafor",
    );
  const shown = updateReviewer("adatum", stage(14).id, "Alex Meyer");
  // Someone stages another value over it and has it reviewed again: the same change by id, another change in fact.
  await new Promise((resolve) => setTimeout(resolve, 5));
  const now = updateReviewer("adatum", stage(4).id, "Kim Lee");
  assert.equal(now.id, shown.id);
  assert.notEqual(now.updatedAt, shown.updatedAt);

  const stale = { seen: { [shown.id]: shown.updatedAt } };
  await assert.rejects(applyPush(shown.id, "write-token", admin, reportWith(8), "adatum", stale), (err: Error) => err instanceof PushRefused && /edited after the page you are pushing from loaded it/.test(err.message));
  // A page that names nothing it saw has seen nothing.
  await assert.rejects(applyPush(shown.id, "write-token", admin, reportWith(8), "adatum", { seen: {} }), PushRefused);
  assert.deepEqual(writes, []);

  await applyPush(now.id, "write-token", admin, reportWith(8), "adatum", { seen: { [now.id]: now.updatedAt } });
  assert.equal(writes.length, 1);
});

test("applyPush: a new policy that gained a setting the page didn't show is not created", async (t) => {
  const writes = fakeTenant(t, {});
  const stage = (key: string) => {
    const staged = stageChange(
      "proseware",
      { targetKey: `${key}::windows10::new::Fresh`, targetName: key, settingKey: `${key}::windows10`, policyId: "", policyName: "Fresh", targetKind: "new", ruleId: "r", from: "", to: "14", toStructured: lengthNode(14), reason: "Wanted." },
      "oid-sam",
      "Sam Okafor",
    );
    return updateReviewer("proseware", staged.id, "Alex Meyer");
  };
  const first = stage(LEN);
  stage("compliance.windows10.passwordMinimumCharacterSetCount");
  await assert.rejects(
    applyPush(first.id, "write-token", admin, null, "proseware", { seen: { [first.id]: first.updatedAt } }),
    (err: Error) => err instanceof PushRefused && /settings staged for "Fresh" changed after the page/.test(err.message),
  );
  assert.deepEqual(writes, []);
});

test("applyPush: when the tenant refuses or the value has moved on, the change stays staged and nothing is recorded", async (t) => {
  const writes = fakeTenant(t, { "@odata.type": WINDOWS, id: "c1", displayName: "Windows compliance", passwordMinimumLength: 10 });
  const staged = stageChange(
    "contoso",
    { targetKey: `${LEN}::windows10::c1`, targetName: "Minimum password length", settingKey: `${LEN}::windows10`, policyId: "c1", policyName: "Windows compliance", ruleId: "r", from: "14", to: "16", toStructured: lengthNode(16), reason: "More." },
    "oid-sam",
    "Sam Okafor",
  );
  updateReviewer("contoso", staged.id, "Alex Meyer");
  const historyBefore = getSettingHistory("contoso", `${LEN}::windows10`).length;

  await assert.rejects(applyPush(staged.id, "write-token", admin, reportWith(14), "contoso"), (err: Error) => err instanceof PushRefused && /it is now "10"/.test(err.message));

  assert.deepEqual(writes, []);
  assert.equal(Object.keys(getAllChanges("contoso")).length, 1);
  assert.equal(getSettingHistory("contoso", `${LEN}::windows10`).length, historyBefore);
});

test("applyPush: a new policy is created from every setting staged under its name — none of them is pushed alone", async (t) => {
  for (const change of Object.values(getAllChanges("contoso"))) (await import("../../src/storage/changes.js")).revertChange("contoso", change.id);
  const writes = fakeTenant(t, {});
  const stageNew = (property: string, value: unknown) => {
    const [setting] = complianceSettingsOf({ "@odata.type": WINDOWS, [property]: value });
    // Staged from Missing settings: their key says so, and there is no policy yet.
    return stageChange(
      "contoso",
      { targetKey: `uncovered::${setting.settingDefinitionId}::windows10::new::x`, targetName: setting.name, settingKey: `uncovered::${setting.settingDefinitionId}::windows10`, policyName: "Baseline – Compliance", targetKind: "new", ruleId: "r", from: "Not configured", to: setting.value, toStructured: setting.structured, reason: "Baseline." },
      "oid-sam",
      "Sam Okafor",
    );
  };
  const bitLocker = stageNew("bitLockerEnabled", true);
  const tpm = stageNew("tpmRequired", true);
  updateReviewer("contoso", bitLocker.id, "Alex Meyer");

  // One of the two isn't reviewed yet: the policy isn't created with half its settings.
  await assert.rejects(applyPush(bitLocker.id, "write-token", admin, { settings: [] }, "contoso"), (err: Error) => err instanceof PushRefused && /1 of them still needs/.test(err.message));
  assert.equal(writes.length, 0);

  updateReviewer("contoso", tpm.id, "Alex Meyer");
  const result = await applyPush(tpm.id, "write-token", admin, { settings: [] }, "contoso");

  assert.equal(writes.length, 1);
  assert.deepEqual([writes[0].method, writes[0].path, writes[0].body.displayName, writes[0].body.bitLockerEnabled, writes[0].body.tpmRequired], ["POST", "/deviceManagement/deviceCompliancePolicies", "Baseline – Compliance", true, true]);
  assert.deepEqual([result.created, result.closed.length, result.report], [true, 2, undefined]);
  assert.deepEqual(getAllChanges("contoso"), {});
  // Recorded under the key the setting will have once a scan finds it in the new policy, with the id Intune gave that policy.
  const [entry] = getSettingHistory("contoso", "compliance.windows10.tpmRequired::windows10");
  assert.deepEqual([entry.kind, entry.policyId, entry.policyName, entry.from, entry.to], ["pushed", "created-id", "Baseline – Compliance", undefined, "Require"]);
});

test("applyPush: a staged removal takes the setting out, records it as now not configured, and drops it from the report", async (t) => {
  const writes = fakeTenant(t, { "@odata.type": WINDOWS, id: "c1", displayName: "Windows compliance", passwordMinimumLength: 14 });
  const staged = stageChange(
    "contoso",
    { targetKey: `${LEN}::windows10::c1`, targetName: "Minimum password length", settingKey: `${LEN}::windows10`, policyId: "c1", policyName: "Windows compliance", ruleId: "manual", from: "14", to: "Not configured", toStructured: { kind: "removed", definitionId: LEN, name: "Minimum password length" }, reason: "Covered by the new baseline policy." },
    "oid-sam",
    "Sam Okafor",
  );
  updateReviewer("contoso", staged.id, "Alex Meyer");

  const result = await applyPush(staged.id, "write-token", admin, reportWith(14), "contoso");

  assert.deepEqual(writes, [{ method: "PATCH", path: "/deviceManagement/deviceCompliancePolicies/c1", body: { "@odata.type": WINDOWS, passwordMinimumLength: null } }]);
  // No policy sets it any more: it is no longer in the list.
  assert.deepEqual((result.report as { settings: unknown[] }).settings, []);
  const [entry] = getSettingHistory("contoso", `${LEN}::windows10`);
  assert.deepEqual([entry.kind, entry.from, entry.to, entry.reason], ["pushed", "14", "Not configured", "Covered by the new baseline policy."]);
});
