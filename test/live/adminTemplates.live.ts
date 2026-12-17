import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { GRAPH_BETA_BASE, type SeedClient } from "../../scripts/seed-tenant/client.js";
import { seedAdminTemplates, type SeededAdminTemplates } from "../../scripts/seed-tenant/scenarios/adminTemplates.js";
import { pushToExistingPolicy, PushRefused } from "../../src/push/index.js";
import { summarizeSources } from "../../src/scan/index.js";
import type { ScanReport } from "../../src/scan/report.js";
import type { SettingSchema, SettingValueNode } from "../../src/scan/types.js";
import { remove, scanUntil, writeClient, writeToken } from "./tenant.js";

// Real Administrative Templates profiles: that the read-only app is handed their settings and options
// in the shape the scan expects, and that two profiles disagreeing are a conflict.

let client: SeedClient;
let report: ScanReport;
const seeded: SeededAdminTemplates = { profileIds: [], definitions: { autoplay: "", autorun: "", screenSaver: "", homePage: "", blockedExtensions: "" } };

/** The setting's row, with only the two profiles this test made: the tenant's other test profiles may set it too. */
const rowOf = (definition: keyof SeededAdminTemplates["definitions"]) => {
  const entry = report.settings.find((s) => s.key === `admx:${seeded.definitions[definition]}::windows10`);
  assert.ok(entry, `${definition} is in the scan`);
  return { entry, sources: entry.sources.filter((s) => seeded.profileIds.includes(s.policyId)) };
};

before(async () => {
  client = await writeClient();
  await seedAdminTemplates(client, seeded);
  report = await scanUntil((r) => {
    const sources = r.settings.flatMap((s) => s.sources).filter((s) => seeded.profileIds.includes(s.policyId));
    const absent = seeded.profileIds.filter((id) => !sources.some((s) => s.policyId === id));
    if (absent.length) return `${absent.length} of ${seeded.profileIds.length} profiles not in the scan`;
    const unassigned = sources.filter((s) => !s.deployed);
    return unassigned.length ? `${unassigned.length} settings of profiles not assigned yet` : undefined;
  });
});

after(async () => {
  if (!client) return;
  await remove(client, [
    ...seeded.profileIds.map((id) => ({ path: `/deviceManagement/groupPolicyConfigurations/${id}`, base: GRAPH_BETA_BASE })),
    ...(seeded.group ? [{ path: `/groups/${seeded.group.id}` }] : []),
  ]);
});

test("live admin templates: a setting reads as Enabled with what was picked, by name, and where it is in Group Policy", () => {
  const { entry, sources } = rowOf("autoplay");
  assert.equal(entry.name, "Turn off Autoplay");
  assert.equal(entry.cspPath, "Computer Configuration > Administrative Templates > Windows Components > AutoPlay Policies");
  assert.equal(entry.category, "AutoPlay Policies");
  assert.deepEqual(sources.map((s) => s.value).sort(), ["Enabled\nTurn off Autoplay on: All drives", "Enabled\nTurn off Autoplay on: CD-ROM and removable media drives"]);

  const screenSaver = rowOf("screenSaver");
  assert.equal(screenSaver.entry.name, "Screen saver timeout (User)");
  assert.equal(screenSaver.entry.cspPath, "User Configuration > Administrative Templates > Control Panel > Personalization");
  assert.deepEqual(screenSaver.sources.map((s) => s.value), ["Enabled\nSeconds: 600"]);
});

test("live admin templates: a disabled setting reads as Disabled, and the profiles come with who they are assigned to", () => {
  const { sources } = rowOf("autorun");
  assert.deepEqual(sources.map((s) => s.value).sort(), ["Disabled", "Enabled\nDefault AutoRun Behavior: Do not execute any autorun commands"]);
  for (const source of sources) {
    assert.match(source.policyName, /^\[intuneatlas-test\] admin templates [AB]$/);
    assert.deepEqual(source.targets?.map((t) => (t.kind === "group" ? t.groupId : t.kind)), [seeded.group!.id]);
  }
});

test("live admin templates: two profiles for one group that disagree are a conflict; a setting only one has is not", () => {
  assert.equal(summarizeSources(rowOf("autoplay").sources, report.groups).conflict, true, "different choices");
  assert.equal(summarizeSources(rowOf("autorun").sources, report.groups).conflict, true, "enabled and disabled");
  assert.equal(summarizeSources(rowOf("screenSaver").sources, report.groups).conflict, false);
});

test("live admin templates: the profiles are counted as read, not among what the scan doesn't read", () => {
  for (const id of seeded.profileIds) assert.equal(report.policies?.[id]?.kind, "adminTemplate");
  assert.equal(report.notScanned?.administrativeTemplates, undefined);
  assert.equal(report.unreadable?.includes("adminTemplate") ?? false, false);
});

// ── Push: the tests below run in order, each on the tenant as the one before left it ──

type Definition = keyof SeededAdminTemplates["definitions"];
const keyOf = (definition: Definition) => `admx:${seeded.definitions[definition]}`;
const inProfile = (r: ScanReport, definition: Definition, profile: number) => r.settings.find((s) => s.key === `${keyOf(definition)}::windows10`)?.sources.find((s) => s.policyId === seeded.profileIds[profile]);
const A = 0;
const B = 1;

test("live admin templates push: the scan gives a setting the editor's shape, with the choices and ranges Graph describes", () => {
  const { entry, sources } = rowOf("autoplay");
  const dropdown = Object.values(entry.schemas ?? {}).find((schema) => schema.name === "Turn off Autoplay on");
  assert.deepEqual(dropdown?.options?.map((option) => option.label), ["CD-ROM and removable media drives", "All drives"]);
  assert.equal(dropdown?.required, true);
  assert.equal(sources.every((source) => source.structured?.kind === "choice"), true);

  const seconds = Object.values(rowOf("screenSaver").entry.schemas ?? {}).find((schema) => schema.name === "Seconds");
  assert.deepEqual([seconds?.valueType, seconds?.min, seconds?.max], ["integer", 0, 599940]);
});

test("live admin templates push: a drop-down choice is changed in one profile, and the conflict with the other is gone", async () => {
  const token = await writeToken();
  const { entry } = rowOf("autoplay");
  const from = inProfile(report, "autoplay", B)!;
  const to = inProfile(report, "autoplay", A)!;
  assert.notEqual(from.value, to.value);

  await pushToExistingPolicy(token, { policyId: seeded.profileIds[B]!, definitionId: keyOf("autoplay"), node: to.structured!, schemas: entry.schemas, from: from.value });

  report = await scanUntil((r) => (inProfile(r, "autoplay", B)?.value === to.value ? undefined : `profile B still shows "${inProfile(r, "autoplay", B)?.value}"`));
  assert.equal(summarizeSources(rowOf("autoplay").sources, report.groups).conflict, false);
  // The rest of the profile is as it was, and it is still assigned.
  assert.equal(inProfile(report, "autorun", B)!.value, "Disabled");
  assert.equal(inProfile(report, "autoplay", B)!.deployed, true);

  // Staged while it was still CD-ROM: refused, and nothing written.
  await assert.rejects(pushToExistingPolicy(token, { policyId: seeded.profileIds[B]!, definitionId: keyOf("autoplay"), node: from.structured!, schemas: entry.schemas, from: from.value }), (err: unknown) => err instanceof PushRefused && /no longer what it was/.test(err.message));
});

test("live admin templates push: a setting is disabled, then enabled again with a number", async () => {
  const token = await writeToken();
  const { entry } = rowOf("screenSaver");
  const change = { policyId: seeded.profileIds[A]!, definitionId: keyOf("screenSaver"), schemas: entry.schemas };
  const was = inProfile(report, "screenSaver", A)!;
  const root = entry.schemas![keyOf("screenSaver")]!;
  const disabled: SettingValueNode = { kind: "choice", definitionId: root.definitionId, name: root.name, optionId: root.options![1]!.id, label: "Disabled" };

  await pushToExistingPolicy(token, { ...change, node: disabled, from: was.value });
  report = await scanUntil((r) => (inProfile(r, "screenSaver", A)?.value === "Disabled" ? undefined : "still enabled"));

  const seconds = (was.structured as { children: SettingValueNode[] }).children[0]!;
  const enabled = { ...was.structured!, children: [{ ...seconds, value: 300 }] } as SettingValueNode;
  await pushToExistingPolicy(token, { ...change, node: enabled, from: "Disabled" });
  report = await scanUntil((r) => (inProfile(r, "screenSaver", A)?.value === "Enabled\nSeconds: 300" ? undefined : `shows "${inProfile(r, "screenSaver", A)?.value}"`));

  // Outside the range Graph gives for it: refused here, before anything is sent.
  await assert.rejects(pushToExistingPolicy(token, { ...change, node: { ...enabled, children: [{ ...seconds, value: 600000 }] } as SettingValueNode, from: "Enabled\nSeconds: 300" }), (err: unknown) => err instanceof PushRefused && /599940 or less/.test(err.message));
  assert.equal(inProfile(report, "autoplay", A)!.value, "Enabled\nTurn off Autoplay on: All drives", "the profile's other settings are untouched");
});

test("live admin templates push: a setting is taken out of a profile, and the rest of the profile stays", async () => {
  const token = await writeToken();
  const { entry } = rowOf("autorun");
  const was = inProfile(report, "autorun", B)!;
  await pushToExistingPolicy(token, { policyId: seeded.profileIds[B]!, definitionId: keyOf("autorun"), node: was.structured!, schemas: entry.schemas, from: was.value, remove: true });

  report = await scanUntil((r) => (inProfile(r, "autorun", B) ? "profile B still sets it" : undefined));
  assert.ok(inProfile(report, "autorun", A), "profile A still sets it");
  assert.equal(inProfile(report, "autoplay", B)!.value, "Enabled\nTurn off Autoplay on: All drives");
});

test("live admin templates push: settings of an imported template (Microsoft Edge) are enabled with a text and with a list", async () => {
  const token = await writeToken();
  const enable = async (definition: Definition, value: (schema: SettingSchema) => SettingValueNode) => {
    const { entry } = rowOf(definition);
    const root = entry.schemas![keyOf(definition)]!;
    const option = entry.schemas![root.options![0]!.childIds![0]!]!;
    const node: SettingValueNode = { kind: "choice", definitionId: root.definitionId, name: root.name, optionId: root.options![0]!.id, label: "Enabled", children: [value(option)] };
    await pushToExistingPolicy(token, { policyId: seeded.profileIds[A]!, definitionId: keyOf(definition), node, schemas: entry.schemas, from: "Disabled" });
    return option.name;
  };
  const url = await enable("homePage", (o) => ({ kind: "simple", definitionId: o.definitionId, name: o.name, value: "https://intranet.example" }));
  const list = await enable("blockedExtensions", (o) => ({ kind: "simpleCollection", definitionId: o.definitionId, name: o.name, items: ["aaaabbbbccccddddeeeeffffgggghhhh", "*"] }));

  const expected = { homePage: `Enabled\n${url}: https://intranet.example`, blockedExtensions: `Enabled\n${list}: aaaabbbbccccddddeeeeffffgggghhhh\n${list}: *` };
  report = await scanUntil((r) => (["homePage", "blockedExtensions"] as const).map((d) => (inProfile(r, d, A)?.value === expected[d] ? undefined : `${d} shows "${inProfile(r, d, A)?.value}"`)).find(Boolean));
  // Read back with their shape, so they can be changed again.
  assert.equal(inProfile(report, "blockedExtensions", A)!.structured?.kind, "choice");
});
