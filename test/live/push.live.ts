import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { GRAPH_BETA_BASE, type SeedClient } from "../../scripts/seed-tenant/client.js";
import { createConfigurationPolicy } from "../../scripts/seed-tenant/objects.js";
import { choiceSettingInstance, findFirstSimpleOrChoice, isChoice } from "../../scripts/seed-tenant/settingsCatalog.js";
import { pushNewPolicy, pushToExistingPolicy, PushRefused } from "../../src/push/index.js";
import type { ScanReport } from "../../src/scan/report.js";
import type { SettingIndexEntry, SettingValueNode } from "../../src/scan/types.js";
import { remove, scanUntil, writeClient, writeToken } from "./tenant.js";

// Push, against a real tenant: the product's own write code changes a seeded policy, and a scan
// with the read-only app has to find exactly that change and nothing else. The policies are never
// assigned, so no device is touched.
//
// The tests run in order and each builds on the tenant as the one before left it.

let client: SeedClient;
let token: string;
const policyIds: string[] = [];
let policyId = "";
let camera: { definitionId: string; options: Array<{ itemId: string; displayName: string }> };
let bluetooth: typeof camera;

/** The setting as a scan shows it for one policy: the entry, and that policy's own value. */
function inPolicy(report: ScanReport, definitionId: string, policy: string) {
  const entry = report.settings.find((s) => s.definitionId === definitionId || s.key.startsWith(definitionId + "::"));
  return { entry, source: entry?.sources.find((s) => s.policyId === policy) };
}

/** A choice value as the tool holds one, for the option given. */
function choice(entry: SettingIndexEntry, definitionId: string, optionId: string): SettingValueNode {
  const option = entry.schemas?.[definitionId]?.options?.find((o) => o.id === optionId);
  assert.ok(option, "the scan knows the option that is about to be written");
  return { kind: "choice", definitionId, name: entry.name, optionId, label: option.label };
}

before(async () => {
  client = await writeClient();
  token = await writeToken();
  const pick = async (keyword: string) => {
    const definition = await findFirstSimpleOrChoice(client, keyword, "windows10");
    assert.ok(isChoice(definition) && (definition.options?.length ?? 0) >= 2, `"${keyword}" is a choice with two options`);
    return { definitionId: definition.id, options: definition.options! };
  };
  camera = await pick("Allow Camera");
  bluetooth = await pick("Allow Bluetooth");
  const policy = await createConfigurationPolicy(client, {
    name: "push target",
    platforms: "windows10",
    settings: [choiceSettingInstance(camera.definitionId, camera.options[0]!.itemId), choiceSettingInstance(bluetooth.definitionId, bluetooth.options[0]!.itemId)],
  });
  policyId = policy.id;
  policyIds.push(policy.id);
});

after(async () => {
  if (!client) return;
  await remove(client, policyIds.map((id) => ({ path: `/deviceManagement/configurationPolicies/${id}`, base: GRAPH_BETA_BASE })));
});

let staged: { from: string; to: string };

test("live push: one setting's value is changed, and the policy's other setting comes back as it was", async () => {
  const before = await scanUntil((r) => (inPolicy(r, camera.definitionId, policyId).source && inPolicy(r, bluetooth.definitionId, policyId).source ? undefined : "the seeded policy isn't in the scan yet"));
  const { entry, source } = inPolicy(before, camera.definitionId, policyId);
  const untouched = inPolicy(before, bluetooth.definitionId, policyId).source!;
  const node = choice(entry!, camera.definitionId, camera.options[1]!.itemId);
  assert.notEqual(source!.value, (node as { label: string }).label, "the value to write differs from what is there");

  await pushToExistingPolicy(token, { policyId, definitionId: camera.definitionId, node, schemas: entry!.schemas, from: source!.value });

  const expected = (node as { label: string }).label;
  const after = await scanUntil((r) => (inPolicy(r, camera.definitionId, policyId).source?.value === expected ? undefined : `the scan still shows "${inPolicy(r, camera.definitionId, policyId).source?.value}"`));
  assert.equal(inPolicy(after, camera.definitionId, policyId).source!.value, expected);
  assert.deepEqual(inPolicy(after, bluetooth.definitionId, policyId).source!.structured, untouched.structured, "the other setting was sent back exactly as read");
  assert.equal(inPolicy(after, bluetooth.definitionId, policyId).source!.value, untouched.value);
  staged = { from: source!.value, to: expected };
});

test("live push: a change staged from a value the tenant no longer holds is refused, and nothing is written", async () => {
  const report = await scanUntil((r) => (inPolicy(r, camera.definitionId, policyId).source ? undefined : "policy not in the scan"));
  const { entry } = inPolicy(report, camera.definitionId, policyId);
  // Staged when the value was still the first option: it has since been pushed to the second.
  await assert.rejects(
    pushToExistingPolicy(token, { policyId, definitionId: camera.definitionId, node: choice(entry!, camera.definitionId, camera.options[1]!.itemId), schemas: entry!.schemas, from: staged.from }),
    (error: unknown) => error instanceof PushRefused && /no longer what it was/.test(error.message),
  );
  const still = await scanUntil((r) => (inPolicy(r, camera.definitionId, policyId).source ? undefined : "policy not in the scan"));
  assert.equal(inPolicy(still, camera.definitionId, policyId).source!.value, staged.to);
});

test("live push: a setting is taken out of a policy, and the rest of the policy stays", async () => {
  const report = await scanUntil((r) => (inPolicy(r, camera.definitionId, policyId).source ? undefined : "policy not in the scan"));
  const { entry, source } = inPolicy(report, camera.definitionId, policyId);
  const untouched = inPolicy(report, bluetooth.definitionId, policyId).source!;

  await pushToExistingPolicy(token, { policyId, definitionId: camera.definitionId, node: { kind: "unknown", definitionId: camera.definitionId, name: entry!.name }, from: source!.value, remove: true });

  const after = await scanUntil((r) => (inPolicy(r, camera.definitionId, policyId).source ? "the scan still shows the removed setting" : undefined));
  assert.equal(inPolicy(after, camera.definitionId, policyId).source, undefined);
  assert.deepEqual(inPolicy(after, bluetooth.definitionId, policyId).source!.structured, untouched.structured);

  // And the last one can't go: a policy can't be left empty.
  await assert.rejects(
    pushToExistingPolicy(token, { policyId, definitionId: bluetooth.definitionId, node: { kind: "unknown", definitionId: bluetooth.definitionId, name: "Allow Bluetooth" }, from: untouched.value, remove: true }),
    (error: unknown) => error instanceof PushRefused && /only setting/.test(error.message),
  );
});

test("live push: a new policy is created with the staged settings, assigned to no one", async () => {
  const report = await scanUntil((r) => (inPolicy(r, bluetooth.definitionId, policyId).entry ? undefined : "policy not in the scan"));
  const entry = inPolicy(report, bluetooth.definitionId, policyId).entry!;
  const node = choice(entry, bluetooth.definitionId, bluetooth.options[1]!.itemId);
  const name = "[intuneatlas-test] push new policy";

  const created = await pushNewPolicy(token, { name, platform: "windows10", settings: [{ definitionId: bluetooth.definitionId, node, schemas: entry.schemas }] });
  policyIds.push(created.policyId);

  const after = await scanUntil((r) => (inPolicy(r, bluetooth.definitionId, created.policyId).source ? undefined : "the new policy isn't in the scan yet"));
  const source = inPolicy(after, bluetooth.definitionId, created.policyId).source!;
  assert.equal(source.policyName, name);
  assert.equal(source.value, (node as { label: string }).label);
  assert.equal(source.deployed, false, "a policy created by a push reaches no device until someone assigns it");
});
