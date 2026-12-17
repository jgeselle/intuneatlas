import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { GRAPH_BETA_BASE, type SeedClient } from "../../scripts/seed-tenant/client.js";
import { seedAdminTemplates, type SeededAdminTemplates } from "../../scripts/seed-tenant/scenarios/adminTemplates.js";
import { summarizeSources } from "../../src/scan/index.js";
import type { ScanReport } from "../../src/scan/report.js";
import { remove, scanUntil, writeClient } from "./tenant.js";

// Real Administrative Templates profiles: that the read-only app is handed their settings and options
// in the shape the scan expects, and that two profiles disagreeing are a conflict.

let client: SeedClient;
let report: ScanReport;
const seeded: SeededAdminTemplates = { profileIds: [], definitions: { autoplay: "", autorun: "", screenSaver: "" } };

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
