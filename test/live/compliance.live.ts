import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { GRAPH_BETA_BASE, type SeedClient } from "../../scripts/seed-tenant/client.js";
import { assignCompliancePolicy, createCompliancePolicy, createTestGroup, type CreatedGroup } from "../../scripts/seed-tenant/objects.js";
import { pushToExistingPolicy, PushRefused } from "../../src/push/index.js";
import type { ScanReport } from "../../src/scan/report.js";
import { remove, scanUntil, writeClient, writeToken } from "./tenant.js";

// Compliance policies: two for one group asking for different password lengths — requirements add up,
// so that is no conflict — and a push that changes one property of one of them.

const LENGTH = "compliance.windows10.passwordMinimumLength";
let client: SeedClient;
let report: ScanReport;
let group: CreatedGroup | undefined;
const made: { baseline?: string; stricter?: string } = {};

const row = (r: ScanReport, definitionId: string) => r.settings.find((s) => s.definitionId === definitionId);
const valueIn = (r: ScanReport, definitionId: string, policyId: string | undefined) => row(r, definitionId)?.sources.find((s) => s.policyId === policyId);

before(async () => {
  client = await writeClient();
  group = await createTestGroup(client, "compliance live target");
  const policy = (name: string, properties: Record<string, unknown>) =>
    createCompliancePolicy(client, { name, odataType: "#microsoft.graph.windows10CompliancePolicy", properties, actions: [{ actionType: "block", gracePeriodHours: 0 }] });
  made.baseline = (await policy("compliance live baseline", { passwordRequired: true, passwordMinimumLength: 8, bitLockerEnabled: true, osMinimumVersion: "10.0.19045.0" })).id;
  made.stricter = (await policy("compliance live stricter", { passwordRequired: true, passwordMinimumLength: 14 })).id;
  for (const id of [made.baseline, made.stricter]) await assignCompliancePolicy(client, id, [{ kind: "group", groupId: group.id }]);

  report = await scanUntil((r) => ([made.baseline, made.stricter].every((id) => valueIn(r, LENGTH, id)?.deployed) ? undefined : "both compliance policies aren't in the scan, assigned"));
});

after(async () => {
  if (!client) return;
  await remove(client, [
    ...[made.baseline, made.stricter].filter(Boolean).map((id) => ({ path: `/deviceManagement/deviceCompliancePolicies/${id}`, base: GRAPH_BETA_BASE })),
    ...(group ? [{ path: `/groups/${group.id}` }] : []),
  ]);
});

test("live compliance: a policy's properties are settings, with the values it holds", () => {
  assert.equal(valueIn(report, LENGTH, made.baseline)!.value, "8");
  assert.equal(valueIn(report, LENGTH, made.stricter)!.value, "14");
  assert.equal(valueIn(report, "compliance.windows10.osMinimumVersion", made.baseline)!.value, "10.0.19045.0");
  assert.ok(valueIn(report, "compliance.windows10.bitLockerEnabled", made.baseline), "a switch that is on is a setting");
  assert.equal(valueIn(report, "compliance.windows10.bitLockerEnabled", made.stricter), undefined, "one left off is not");
  for (const id of [made.baseline, made.stricter]) {
    assert.equal(report.policies?.[id!]?.kind, "compliance");
    assert.ok(report.compliancePolicies.some((p) => p.id === id), "and the policy is on the Compliance page's list");
  }
});

test("live compliance: two policies for one group asking for different lengths are not a conflict", () => {
  const entry = row(report, LENGTH)!;
  assert.equal(entry.conflict, false);
  assert.notEqual(entry.state, "Conflict");
});

test("live compliance push: one property is changed, the rest of the policy and the other policy stay; a stale change is refused", async () => {
  const token = await writeToken();
  const before = valueIn(report, LENGTH, made.baseline)!;
  assert.equal(before.structured?.kind, "simple");
  const node = { ...before.structured!, value: 10 } as NonNullable<typeof before.structured>;
  const change = { policyId: made.baseline!, definitionId: LENGTH, node, schemas: row(report, LENGTH)!.schemas };

  await pushToExistingPolicy(token, { ...change, from: before.value });
  const after = await scanUntil((r) => (valueIn(r, LENGTH, made.baseline)?.value === "10" ? undefined : `the scan still shows ${valueIn(r, LENGTH, made.baseline)?.value}`));
  assert.equal(valueIn(after, LENGTH, made.stricter)!.value, "14");
  assert.equal(valueIn(after, "compliance.windows10.osMinimumVersion", made.baseline)!.value, "10.0.19045.0");
  assert.ok(valueIn(after, "compliance.windows10.bitLockerEnabled", made.baseline));
  assert.equal(valueIn(after, LENGTH, made.baseline)!.deployed, true, "still assigned");

  // Staged while it was still 8: the tenant has moved on.
  await assert.rejects(pushToExistingPolicy(token, { ...change, node: { ...node, value: 12 } as typeof node, from: before.value }), (err: unknown) => err instanceof PushRefused);
  const policy = await client.get<{ passwordMinimumLength: number }>(`/deviceManagement/deviceCompliancePolicies/${made.baseline}`, GRAPH_BETA_BASE);
  assert.equal(policy.passwordMinimumLength, 10);
});
