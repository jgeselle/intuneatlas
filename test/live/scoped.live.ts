import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { GRAPH_BETA_BASE, type SeedClient } from "../../scripts/seed-tenant/client.js";
import { seedScoped, type SeededScoped } from "../../scripts/seed-tenant/scenarios/scoped.js";
import { createConfigurationPolicy } from "../../scripts/seed-tenant/objects.js";
import { pushNewPolicy, pushToExistingPolicy, PushRefused } from "../../src/push/index.js";
import { fetchScopeTagChoices } from "../../src/push/scopeTags.js";
import { buildReport, type ScanReport } from "../../src/scan/report.js";
import { mergeWithPrevious } from "../../src/scan/merge.js";
import { fetchVisiblePolicies, restrictToPolicies, type PolicyKind } from "../../src/scan/visibility.js";
import { changedBy, fetchPolicyAudit } from "../../src/scan/audit.js";
import { remove, scanUntil, userToken, writeClient } from "./tenant.js";

// Someone whose Intune role covers one scope tag, on a shared instance: what they are shown of a scan made
// by someone who sees everything, and what a scan of their own does to the stored one. The user is real and
// signed in; Intune decides what their token may read.

/** From before anything here was created: what the audit log is asked for since. */
const startedAt = new Date(Date.now() - 60_000).toISOString();
let client: SeedClient;
let full: ScanReport;
let token: string;
let visible: Map<string, PolicyKind>;
const seeded: SeededScoped = { groupIds: [], policies: {}, profiles: {} };
/** A Berlin policy assigned to no one, for the push test, and anything a push created that it shouldn't have. */
let unassigned: string | undefined;
const createdByPush: string[] = [];

const berlin = () => [seeded.policies.berlin!, seeded.profiles.berlin!];
const munich = () => [seeded.policies.munich!, seeded.policies.munichOnly!, seeded.profiles.munich!];
const policyIdsIn = (report: { settings: ScanReport["settings"] }) => new Set(report.settings.flatMap((s) => s.sources.map((source) => source.policyId)));

before(async () => {
  client = await writeClient();
  await seedScoped(client, seeded);
  const all = [...berlin(), ...munich()];
  full = await scanUntil((r) => {
    const deployed = new Set(r.settings.flatMap((s) => s.sources).filter((s) => s.deployed).map((s) => s.policyId));
    const absent = all.filter((id) => !deployed.has(id));
    return absent.length ? `${absent.length} of ${all.length} policies not in the scan, assigned` : undefined;
  });

  // A new user can't sign in for some seconds, and a new role assignment takes longer to apply (minutes, at times).
  let last = "";
  for (let attempt = 0; attempt < 30; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 15_000));
    try {
      token = await userToken(seeded.user!.upn, seeded.user!.password);
      visible = await fetchVisiblePolicies(token);
      const unseen = berlin().filter((id) => !visible.has(id));
      if (unseen.length === 0) return;
      last = `${unseen.length} of Berlin's ${berlin().length} policies not visible to the scoped user yet`;
    } catch (err) {
      last = err instanceof Error ? err.message.split("\n")[0]! : String(err);
    }
  }
  throw new Error(`The scoped user's role never took effect: ${last}`);
});

after(async () => {
  if (!client) return;
  // In the order Intune allows: the role assignment and the policies hold the scope tag, the role assignment holds a group.
  const policies = [...Object.values(seeded.policies), unassigned, ...createdByPush].filter((id): id is string => Boolean(id));
  const profiles = [seeded.profiles.berlin, seeded.profiles.munich].filter((id): id is string => Boolean(id));
  await remove(client, [
    ...(seeded.roleAssignmentId ? [{ path: `/deviceManagement/roleAssignments/${seeded.roleAssignmentId}`, base: GRAPH_BETA_BASE }] : []),
    ...policies.map((id) => ({ path: `/deviceManagement/configurationPolicies/${id}`, base: GRAPH_BETA_BASE })),
    ...profiles.map((id) => ({ path: `/deviceManagement/groupPolicyConfigurations/${id}`, base: GRAPH_BETA_BASE })),
    ...(seeded.tagId ? [{ path: `/deviceManagement/roleScopeTags/${seeded.tagId}`, base: GRAPH_BETA_BASE }] : []),
    ...seeded.groupIds.map((id) => ({ path: `/groups/${id}` })),
    ...(seeded.user ? [{ path: `/users/${seeded.user.id}` }] : []),
  ]);
});

test("live scoped: Intune lists the scoped user the policies carrying their scope tag, and none of the others", () => {
  for (const id of berlin()) assert.ok(visible.has(id), "a Berlin policy is visible");
  for (const id of munich()) assert.equal(visible.has(id), false, "a Munich policy is not");
  assert.equal(visible.get(seeded.policies.berlin!), "catalog");
  assert.equal(visible.get(seeded.profiles.berlin!), "adminTemplate");
});

test("live scoped: shown a scan of the whole tenant, they get Berlin's policies and nothing that names Munich's", () => {
  const shown = restrictToPolicies(full, visible, full.groups);
  const ids = policyIdsIn(shown);
  for (const id of berlin()) assert.ok(ids.has(id));
  for (const id of munich()) assert.equal(ids.has(id), false);

  // Everyone sees a conflict on the camera, and on Autoplay; the scoped user sees one policy's value and none.
  const camera = (report: { settings: ScanReport["settings"] }) => report.settings.find((s) => s.definitionId === seeded.cameraDefinitionId)!;
  const autoplay = (report: { settings: ScanReport["settings"] }) => report.settings.find((s) => s.key === `admx:${seeded.profiles.definitionId}::windows10`)!;
  for (const [row, own, other] of [[camera, seeded.policies.berlin!, seeded.policies.munich!], [autoplay, seeded.profiles.berlin!, seeded.profiles.munich!]] as const) {
    const whole = row(full).sources.filter((s) => s.policyId === own || s.policyId === other);
    assert.equal(new Set(whole.map((s) => s.value)).size, 2, "the two sides disagree in the whole scan");
    const theirs = row(shown).sources.filter((s) => s.policyId === own || s.policyId === other);
    assert.deepEqual(theirs.map((s) => s.policyId), [own]);
  }
  // The setting only a Munich policy sets is theirs only through that policy.
  const defer = shown.settings.find((s) => s.definitionId === seeded.deferDefinitionId);
  assert.equal(defer?.sources.some((s) => s.policyId === seeded.policies.munichOnly) ?? false, false);

  // Not in the names either: nowhere in what is sent to them.
  const sent = JSON.stringify(shown);
  for (const id of munich()) assert.equal(sent.includes(id), false, "a Munich policy's id is nowhere in what they are sent");
  assert.equal(sent.includes("scoped Munich"), false, "nor its name");
  for (const id of munich()) assert.equal(id in (shown.policies ?? {}), false);
});

test("live scoped: a scan of their own reads only Berlin, and stored over the whole one it keeps Munich as last seen, not as removed", async () => {
  const own = await buildReport(token, "live-test", full.tenant);
  const seen = policyIdsIn(own);
  for (const id of berlin()) assert.ok(seen.has(id), "their scan has Berlin's policies");
  for (const id of munich()) assert.equal(seen.has(id), false, "and none of Munich's");

  const stored = await mergeWithPrevious(token, full, own);
  const kept = policyIdsIn(stored);
  for (const id of [...berlin(), ...munich()]) assert.ok(kept.has(id), "every policy is still in the stored scan");
  for (const id of munich()) assert.equal(stored.policies?.[id]?.seenAt, full.scannedAt, "Munich's are dated to the scan that last saw them");
  for (const id of berlin()) assert.equal(stored.policies?.[id]?.seenAt, own.scannedAt);
  // And the conflict the scoped scan couldn't see is still one.
  assert.equal(stored.settings.find((s) => s.definitionId === seeded.cameraDefinitionId)!.conflict, true);
});

test("live scoped push: with their own sign-in they change a Berlin policy; a Munich one, and a new policy without their tag, Intune refuses — said in plain words", async () => {
  const camera = full.settings.find((s) => s.definitionId === seeded.cameraDefinitionId)!;
  const valueIn = (report: ScanReport, policyId: string) => report.settings.find((s) => s.definitionId === seeded.cameraDefinitionId)?.sources.find((s) => s.policyId === policyId);
  const berlinNow = valueIn(full, seeded.policies.berlin!)!;
  const munichNow = valueIn(full, seeded.policies.munich!)!;
  const change = { definitionId: seeded.cameraDefinitionId!, schemas: camera.schemas };

  // A Berlin policy assigned to no one: Intune also checks the groups a policy is assigned to against the
  // role's scope groups, and this role's are "all devices and users", which a group isn't part of — so the
  // assigned one is refused ("Scope Group violation"). Confirmed live: with that group as the role's scope
  // group the same change is accepted, some minutes after the role is changed.
  const berlinPolicy = await client.get<{ settings: Array<{ settingInstance: Record<string, unknown> }> }>(`/deviceManagement/configurationPolicies/${seeded.policies.berlin}?$expand=settings`, GRAPH_BETA_BASE);
  unassigned = (await createConfigurationPolicy(client, { name: "scoped Berlin unassigned", platforms: "windows10", settings: [berlinPolicy.settings[0]!.settingInstance], roleScopeTagIds: [seeded.tagId!] })).id;
  await scanUntil((r) => (valueIn(r, unassigned!) ? undefined : "the unassigned Berlin policy isn't in the scan yet"));

  // The product's push, with a signed-in person's token.
  await pushToExistingPolicy(token, { ...change, policyId: unassigned, node: munichNow.structured!, from: berlinNow.value });
  const after = await scanUntil((r) => (valueIn(r, unassigned!)?.value === munichNow.value ? undefined : "the Berlin policy still has its old value"));
  assert.equal(valueIn(after, unassigned)!.value, munichNow.value);

  // Not theirs: refused, as a reason a person can read, and nothing is written.
  const refused = (says: RegExp) => (err: unknown) => err instanceof PushRefused && says.test(err.message);
  await assert.rejects(pushToExistingPolicy(token, { ...change, policyId: seeded.policies.munich!, node: berlinNow.structured!, from: munichNow.value }), refused(/isn't within the scope tags your Intune role covers/));
  await assert.rejects(pushToExistingPolicy(token, { ...change, policyId: seeded.policies.berlin!, node: munichNow.structured!, from: berlinNow.value }), refused(/outside the groups your Intune role covers/));
  await assert.rejects(
    pushNewPolicy(token, { name: "[intuneatlas-test] scoped push new", platform: "windows10", settings: [{ definitionId: seeded.cameraDefinitionId!, node: munichNow.structured!, schemas: camera.schemas }] }).then(({ policyId }) => createdByPush.push(policyId)),
    refused(/carries none of them/),
  );
  const settled = await scanUntil((r) => (valueIn(r, seeded.policies.munich!) && valueIn(r, seeded.policies.berlin!) ? undefined : "the policies aren't in the scan"));
  assert.equal(valueIn(settled, seeded.policies.munich!)!.value, munichNow.value, "Munich's policy is as it was");
  assert.equal(valueIn(settled, seeded.policies.berlin!)!.value, berlinNow.value, "and so is the assigned Berlin one");
});

test("live scoped push: they are offered their own scope tag by name, and a new policy created with it is theirs", async () => {
  const choices = await fetchScopeTagChoices(token);
  // What they see carries only their tag — and, as it happens here, nothing else's.
  assert.deepEqual(choices.preselected, [seeded.tagId]);
  const own = choices.tags.find((tag) => tag.id === seeded.tagId);
  assert.match(own?.name ?? "", /^\[intuneatlas-test\] Berlin [0-9a-f]{4}$/);
  assert.equal(choices.tags.some((tag) => tag.id === "0"), false, "Default isn't theirs, and isn't offered");

  const camera = full.settings.find((s) => s.definitionId === seeded.cameraDefinitionId)!;
  const node = camera.sources.find((s) => s.policyId === seeded.policies.munich)!.structured!;
  const { policyId } = await pushNewPolicy(token, { name: "[intuneatlas-test] scoped push new", platform: "windows10", settings: [{ definitionId: seeded.cameraDefinitionId!, node, schemas: camera.schemas }], scopeTagIds: choices.preselected });
  createdByPush.push(policyId);

  const created = await client.get<{ roleScopeTagIds: string[] }>(`/deviceManagement/configurationPolicies/${policyId}?$select=id,roleScopeTagIds`, GRAPH_BETA_BASE);
  assert.deepEqual(created.roleScopeTagIds, [seeded.tagId]);
  // And it is among what they can see.
  const seen = await scanUntil((r) => (r.settings.some((s) => s.sources.some((source) => source.policyId === policyId)) ? undefined : "the new policy isn't in the scan yet"));
  assert.equal(seen.settings.find((s) => s.definitionId === seeded.cameraDefinitionId)!.sources.find((s) => s.policyId === policyId)!.deployed, false, "assigned to no one");
  assert.ok((await fetchVisiblePolicies(token)).has(policyId));
});

test("live audit: Intune's audit log names who wrote to a policy — the person by sign-in name, an app by its name", async () => {
  const own = createdByPush[0];
  assert.ok(own, "the test before this one created a policy as the scoped user");
  const window = { since: startedAt, until: new Date(Date.now() + 10 * 60_000).toISOString() };
  // An event is in the log within a minute or so of the change.
  let last = "";
  for (let attempt = 0; attempt < 12; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 15_000));
    const events = await fetchPolicyAudit(token, startedAt);
    assert.ok(events, "the signed-in user's token may read the audit log (DeviceManagementApps.Read.All, delegated)");
    const byUser = changedBy(events, own, window);
    const bySeeder = changedBy(events, seeded.policies.berlin!, window);
    const munich = changedBy(events, seeded.policies.munich!, window);
    last = `their own policy: ${byUser.length} names, Berlin's: ${bySeeder.length}, Munich's: ${munich.length}`;
    if (byUser.length === 0 || bySeeder.length === 0 || munich.length === 0) continue;
    assert.deepEqual(byUser.map((name) => name.toLowerCase()), [seeded.user!.upn.toLowerCase()], "the policy they created names them, and nobody else");
    // The seeder app created Berlin's policy; the scoped user changed nothing that stuck on the assigned one.
    assert.equal(bySeeder.length, 1);
    assert.doesNotMatch(bySeeder[0]!, /@/, "an app is named as an app");
    // The log isn't narrowed to their scope tag: Munich's events are in it too. Who is shown what is decided where history is read.
    assert.deepEqual(munich, bySeeder);
    return;
  }
  assert.fail(`The audit log never showed the changes: ${last}`);
});
