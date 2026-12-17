import assert from "node:assert/strict";
import { test } from "node:test";
import { knownChange, writtenText } from "../../src/push/staged.js";
import type { SettingIndexEntry, SettingValueNode } from "../../src/scan/types.js";

// What a request to stage a change is turned into before it is stored: everything people will read
// about it — the new value's text, the setting's name, the policy's, the value it has now — is the
// scan's word. The request only chooses which setting, which policy and which value.

const mode = (optionId: string, label: string, level?: number, levelName = "Level"): SettingValueNode => ({
  kind: "choice",
  definitionId: "mode",
  name: "Mode",
  optionId,
  label,
  ...(level !== undefined ? { children: [{ kind: "simple", definitionId: "level", name: levelName, value: level }] } : {}),
});
const entry: SettingIndexEntry = {
  key: "mode::windows10",
  name: "Mode",
  cspPath: "./Device/Vendor/MSFT/Policy/Config/Example/Mode",
  category: "Example",
  platform: "windows10",
  values: ["On\nLevel: 3"],
  sources: [{ policyId: "p1", policyName: "Workstations", value: "On\nLevel: 3", deployed: true, structured: mode("mode_1", "On", 3) }],
  conflict: false,
  state: "Not checked",
  definitionId: "mode",
  schemas: {
    mode: { definitionId: "mode", name: "Mode", kind: "choice", options: [{ id: "mode_0", label: "Off" }, { id: "mode_1", label: "On", childIds: ["level"] }] },
    level: { definitionId: "level", name: "Level", kind: "simple", valueType: "integer" },
  },
  recs: [],
};
const report = { settings: [entry] };
const request = (over: Record<string, unknown> = {}) => ({ targetKey: "mode::windows10::policy::p1", targetName: "Mode", settingKey: "mode::windows10", policyId: "p1", policyName: "Workstations", ruleId: "manual", from: "On\nLevel: 3", to: "On\nLevel: 5", toStructured: mode("mode_1", "On", 5), ...over });
const refused = (pattern: RegExp) => (err: Error) => err.name === "ChangeRefused" && pattern.test(err.message);

test("staged: what the page sends for a change is stored as it is — its text is already what its value reads as", () => {
  const sent = request();
  assert.deepEqual(knownChange(sent, report), sent);
});

test("staged: the text shown is the value's own, whatever the request says it is", () => {
  // Reads "Level: 14" to whoever reviews it; would write 4.
  const forged = knownChange(request({ to: "On\nLevel: 14", toStructured: mode("mode_1", "On", 4) }), report);
  assert.equal(forged.to, "On\nLevel: 4");
  // An option under another option's label, a sub-setting under another name.
  const relabelled = knownChange(request({ to: "On", toStructured: mode("mode_0", "On") }), report);
  assert.equal(relabelled.to, "Off");
  assert.deepEqual(relabelled.toStructured, mode("mode_0", "Off"));
  assert.equal(knownChange(request({ toStructured: mode("mode_1", "On", 5, "Harmless") }), report).to, "On\nLevel: 5");
  assert.equal(writtenText(request({ toStructured: mode("mode_1", "Anything", 9, "Else") }), report), "On\nLevel: 9");
});

test("staged: the setting's name, the policy's name and the value it has now are the scan's", () => {
  const stored = knownChange(request({ targetName: "Something harmless", policyName: "A test policy", from: "On\nLevel: 5" }), report);
  assert.deepEqual([stored.targetName, stored.policyName, stored.from], ["Mode", "Workstations", "On\nLevel: 3"]);
  // A removal has no value: it reads "Not configured", and is named by the scan too.
  const removal = knownChange(request({ to: "Stays as it is", toStructured: { kind: "removed", definitionId: "other", name: "Other" } }), report);
  assert.deepEqual([removal.to, removal.toStructured], ["Not configured", { kind: "removed", definitionId: "mode", name: "Mode" }]);
});

test("staged: a value the scan can't vouch for is refused, with what is wrong", () => {
  const stage = (over: Record<string, unknown>) => () => knownChange(request(over), report);
  assert.throws(stage({ toStructured: mode("mode_9", "On") }), refused(/"mode_9" isn't one of the options of "Mode"/));
  assert.throws(stage({ toStructured: { kind: "simple", definitionId: "elsewhere", name: "Mode", value: 1 } }), refused(/"elsewhere" isn't a setting the last scan knows/));
  // A value of another setting under this one's name.
  assert.throws(stage({ toStructured: { kind: "simple", definitionId: "level", name: "Mode", value: 1 } }), refused(/another setting than "Mode"/));
  assert.throws(stage({ toStructured: { kind: "simple", definitionId: "mode", name: "Mode", value: { toString: "14" } } }), refused(/no plain value/));
  assert.throws(stage({ toStructured: "On" }), refused(/isn't a setting's value/));
  // A policy the scan doesn't show setting it, and a setting it doesn't know at all.
  assert.throws(stage({ policyId: "p9" }), refused(/doesn't show that policy setting "Mode"/));
  assert.throws(stage({ settingKey: "unheard::windows10", targetKey: "unheard::windows10::policy::p1" }), refused(/doesn't know this setting/));
  assert.throws(() => knownChange(request(), null), refused(/no scan to stage a change against/));
});

test("staged: a setting for a new policy is named by the scan or a baseline's definitions; plain text without a value is kept, and can't be pushed", () => {
  const fresh = knownChange(request({ targetKey: "mode::windows10::new::k1", policyId: "", policyName: "Kiosk hardening", targetKind: "new", targetName: "Forged", from: "Not configured" }), report);
  assert.deepEqual([fresh.targetName, fresh.policyName, fresh.to], ["Mode", "Kiosk hardening", "On\nLevel: 5"]);
  // A setting no policy has yet, which a baseline expects: known through the baseline's definitions.
  const missing = knownChange(
    request({ targetKey: "uncovered::mode::windows10::new::k1", settingKey: "uncovered::mode::windows10", policyId: "", policyName: "Kiosk hardening", targetKind: "new", targetName: "Forged", to: "On", toStructured: mode("mode_0", "On") }),
    { settings: [], baselineDefinitions: { schemas: entry.schemas!, info: {} } },
  );
  assert.deepEqual([missing.targetName, missing.to], ["Mode", "Off"]);
  const { toStructured: _none, ...plain } = request({ to: "whatever was typed" });
  assert.deepEqual(knownChange(plain, report), plain);
});
