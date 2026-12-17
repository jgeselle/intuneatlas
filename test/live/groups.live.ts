import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { GRAPH_BETA_BASE, type SeedClient } from "../../scripts/seed-tenant/client.js";
import { assignPolicy, createConfigurationPolicy, createTestGroup, type CreatedGroup } from "../../scripts/seed-tenant/objects.js";
import { choiceSettingInstance, findFirstSimpleOrChoice, isChoice } from "../../scripts/seed-tenant/settingsCatalog.js";
import { summarizeSources } from "../../src/scan/index.js";
import type { ScanReport } from "../../src/scan/report.js";
import { remove, scanUntil, writeClient } from "./tenant.js";

// Groups inside groups: a policy for a parent reaches the child's devices, so it can conflict with the
// child's own policy; a policy for an unrelated group can't. And the enrollment configurations every
// tenant has, which the scan lists without anything being created.

let client: SeedClient;
let report: ScanReport;
let definitionId = "";
const groups: { parent?: CreatedGroup; child?: CreatedGroup; other?: CreatedGroup } = {};
const made: { parent?: string; child?: string; other?: string } = {};

const sources = (...ids: Array<string | undefined>) =>
  (report.settings.find((s) => s.definitionId === definitionId)?.sources ?? []).filter((s) => ids.includes(s.policyId));

before(async () => {
  client = await writeClient();
  const camera = await findFirstSimpleOrChoice(client, "Allow Camera", "windows10");
  assert.ok(isChoice(camera) && (camera.options?.length ?? 0) >= 2);
  definitionId = camera.id;
  const [first, second] = camera.options!;

  groups.parent = await createTestGroup(client, "nesting live parent");
  groups.child = await createTestGroup(client, "nesting live child");
  groups.other = await createTestGroup(client, "nesting live unrelated");
  // A group made a moment ago may not be found yet.
  for (let attempt = 1; ; attempt++) {
    try {
      await client.post(`/groups/${groups.parent.id}/members/$ref`, { "@odata.id": `https://graph.microsoft.com/v1.0/directoryObjects/${groups.child.id}` });
      break;
    } catch (err) {
      if (!(err instanceof Error && /failed: 404\b/.test(err.message)) || attempt === 12) throw err;
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  const policy = async (name: string, itemId: string, group: CreatedGroup) => {
    const created = await createConfigurationPolicy(client, { name, platforms: "windows10", settings: [choiceSettingInstance(camera.id, itemId)] });
    return { id: created.id, group };
  };
  const parent = await policy("nesting live parent policy", first!.itemId, groups.parent);
  made.parent = parent.id;
  const child = await policy("nesting live child policy", second!.itemId, groups.child);
  made.child = child.id;
  const other = await policy("nesting live unrelated policy", first!.itemId, groups.other);
  made.other = other.id;
  for (const p of [parent, child, other]) await assignPolicy(client, p.id, [{ kind: "group", groupId: p.group.id }]);

  report = await scanUntil((r) => {
    const found = (r.settings.find((s) => s.definitionId === definitionId)?.sources ?? []).filter((s) => [made.parent, made.child, made.other].includes(s.policyId) && s.deployed);
    if (found.length < 3) return `${3 - found.length} of the three policies not in the scan, assigned`;
    return r.groups?.contains[groups.parent!.id]?.includes(groups.child!.id) ? undefined : "the parent isn't read as containing the child yet";
  });
});

after(async () => {
  if (!client) return;
  await remove(client, [
    ...[made.parent, made.child, made.other].filter(Boolean).map((id) => ({ path: `/deviceManagement/configurationPolicies/${id}`, base: GRAPH_BETA_BASE })),
    ...[groups.child, groups.other, groups.parent].filter(Boolean).map((g) => ({ path: `/groups/${g!.id}` })),
  ]);
});

test("live groups: the scan reads the groups' names and which group is inside which, with the read-only app", () => {
  assert.equal(report.groups?.available, true);
  for (const group of [groups.parent!, groups.child!, groups.other!]) assert.equal(report.groups!.names[group.id], group.displayName);
  assert.deepEqual(report.groups!.contains[groups.parent!.id], [groups.child!.id]);
  assert.equal(report.groups!.contains[groups.other!.id], undefined);
});

test("live groups: a parent's policy and its child's disagreeing are a conflict; the child's and an unrelated group's are not", () => {
  assert.equal(summarizeSources(sources(made.parent, made.child), report.groups).conflict, true, "the parent's policy reaches the child's devices");
  assert.equal(summarizeSources(sources(made.child, made.other), report.groups).conflict, false, "nothing says a device is in both");
  // Without the nesting nothing would connect the two: that is what makes it a conflict.
  assert.equal(summarizeSources(sources(made.parent, made.child), { ...report.groups!, contains: {} }).conflict, false);
});

test("live enrollment: the configurations every tenant has are listed, each with its name and whether it is assigned", () => {
  assert.ok(report.enrollmentConfigurations.length >= 1);
  for (const configuration of report.enrollmentConfigurations) {
    assert.ok(configuration.id);
    assert.ok(configuration.name, "has a name");
    assert.equal(report.policies?.[configuration.id]?.kind, "enrollment");
  }
});
