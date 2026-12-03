import assert from "node:assert/strict";
import { test } from "node:test";
import { applyBaselines } from "../../src/baselines/evaluate.js";
import type { BaselineRule } from "../../src/baselines/types.js";
import { summarizeSources } from "../../src/scan/index.js";
import type { AssignmentTarget, SettingIndexEntry, SettingIndexSource, SettingValueNode } from "../../src/scan/types.js";

// Windows Hello for Business, as tenants set it: one group of sub-settings (PassportForWork/{tenant}),
// split between policies — each sets some of them.
const WHFB = "device_vendor_msft_passportforwork_{tenantid}";
const sub = (id: string, value: string | number | boolean): SettingValueNode => ({ kind: "simple", definitionId: `${WHFB}_${id}`, name: id, value });
const whfb = (...children: SettingValueNode[]): SettingValueNode => ({ kind: "groupCollection", definitionId: WHFB, name: "Device-scoped settings", groups: [children] });
const to = (groupId: string): AssignmentTarget[] => [{ kind: "group", groupId, excluded: false }];
const source = (policyId: string, structured: SettingValueNode, targets = to("base")): SettingIndexSource => ({
  policyId,
  policyName: policyId,
  value: JSON.stringify(structured),
  deployed: true,
  structured,
  targets,
});

const devicePolicy = whfb(sub("pinrecovery", true), sub("usewhfb", true));
const oibPolicy = (pin: number) => whfb(sub("requiresecuritydevice", true), sub("usewhfb", true), sub("minpin", pin), sub("pinrecovery", true));
const cloudTrust = whfb(sub("cloudtrust", true));

test("a group split between policies conflicts only where two of them set one sub-setting differently", () => {
  assert.equal(summarizeSources([source("device", devicePolicy), source("oib", oibPolicy(8)), source("cloud", cloudTrust)]).conflict, false);
  assert.equal(summarizeSources([source("oib", oibPolicy(8)), source("other", whfb(sub("minpin", 6)))]).conflict, true);
  // Several instances of a collection are one list: different lists still conflict.
  const twoRules = (port: number): SettingValueNode => ({ kind: "groupCollection", definitionId: "fw", name: "Rules", groups: [[sub("port", port)], [sub("port", 443)]] });
  assert.equal(summarizeSources([source("a", twoRules(80)), source("b", twoRules(8080))]).conflict, true);
});

test("each policy is judged by the group its devices end up with: its own sub-settings and those of the others they get", () => {
  const rule: BaselineRule = { id: "oib::whfb", pack: "oib/windows-4.0.1", source: "OIB Windows 4.0.1", policyName: "WHfB", definitionId: WHFB, platform: "windows10", expected: oibPolicy(6), compare: "exact" };
  const entry = (...sources: SettingIndexSource[]): SettingIndexEntry => ({
    key: `${WHFB}::windows10`,
    name: "Device-scoped settings",
    cspPath: "./Device/Vendor/MSFT/PassportForWork/{0}",
    category: "Windows Hello For Business",
    platform: "windows10",
    values: sources.map((s) => s.value),
    sources,
    conflict: false,
    state: "Not checked",
    definitionId: WHFB,
    recs: [],
  });

  // Together they set what the baseline asks — the device policy alone doesn't, but no device gets it alone.
  // (A sub-setting the baseline doesn't mention, Cloud Trust's, is no shortfall.)
  const [together] = applyBaselines([entry(source("device", devicePolicy), source("oib", oibPolicy(6)), source("cloud", cloudTrust))], [rule]);
  assert.equal(together.state, "Meets baseline");

  // The PIN the baseline asks for is a different one: below it, whichever policy is looked at.
  const [shortPin] = applyBaselines([entry(source("device", devicePolicy), source("oib", oibPolicy(8)))], [rule]);
  assert.equal(shortPin.state, "Differs from baseline");

  // Policies for groups that never meet: each group gets only its own, and the device policy's falls short.
  const [apart] = applyBaselines([entry(source("device", devicePolicy, to("kiosks")), source("oib", oibPolicy(6), to("laptops")))], [rule]);
  assert.equal(apart.state, "Differs from baseline");
});
