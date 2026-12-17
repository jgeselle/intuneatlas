import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { GRAPH_BETA_BASE, type SeedClient } from "../../scripts/seed-tenant/client.js";
import { assignDeviceConfiguration, assignPolicy, createConfigurationPolicy, createDeviceConfiguration, createTestGroup, type CreatedGroup } from "../../scripts/seed-tenant/objects.js";
import { choiceSettingInstance, findFirstSimpleOrChoice } from "../../scripts/seed-tenant/settingsCatalog.js";
import { pushToExistingPolicy, PushRefused } from "../../src/push/index.js";
import { summarizeSources } from "../../src/scan/index.js";
import type { ScanReport } from "../../src/scan/report.js";
import { taggedName } from "../../scripts/seed-tenant/client.js";
import { remove, scanUntil, writeClient, writeToken } from "./tenant.js";

// Profiles from before the Settings Catalog: a Device restrictions profile read under the catalog's own
// setting, so it can conflict with a catalog policy; a custom OMA-URI profile read row by row; a profile of
// a type the scan doesn't read, counted. And the one thing push does to a legacy profile.

const OMA_PATH = "./Device/Vendor/MSFT/Policy/Config/Update/ActiveHoursStart";
let client: SeedClient;
let report: ScanReport;
let group: CreatedGroup | undefined;
let cameraId = "";
const made: { restrictions?: string; custom?: string; other?: string; catalog?: string; endpointA?: string; endpointB?: string; ring?: string; wifiOffice?: string; wifiGuest?: string } = {};

const cameraRow = (r: ScanReport) => r.settings.find((s) => s.definitionId === cameraId || s.key.startsWith(cameraId + "::"));
const ours = (r: ScanReport) => (cameraRow(r)?.sources ?? []).filter((s) => s.policyId === made.restrictions || s.policyId === made.catalog);

before(async () => {
  client = await writeClient();
  const camera = await findFirstSimpleOrChoice(client, "Allow Camera", "windows10", "mdm");
  const allowed = camera.options?.find((o) => o.displayName.startsWith("Allowed"));
  assert.ok(allowed, "Allow Camera has an Allowed option");
  cameraId = camera.id;

  group = await createTestGroup(client, "legacy live target");
  const target = [{ kind: "group" as const, groupId: group.id }];
  made.restrictions = (await createDeviceConfiguration(client, { name: "legacy live restrictions", odataType: "#microsoft.graph.windows10GeneralConfiguration", properties: { cameraBlocked: true, passwordMinimumLength: 12 } })).id;
  made.custom = (
    await createDeviceConfiguration(client, {
      name: "legacy live custom",
      odataType: "#microsoft.graph.windows10CustomConfiguration",
      properties: { omaSettings: [{ "@odata.type": "#microsoft.graph.omaSettingInteger", displayName: "Active hours start", omaUri: OMA_PATH, value: 8 }] },
    })
  ).id;
  // Not read: a custom profile of another platform holds rows or a file, not properties.
  made.other = (
    await createDeviceConfiguration(client, {
      name: "legacy live other type",
      odataType: "#microsoft.graph.androidCustomConfiguration",
      properties: { omaSettings: [{ "@odata.type": "#microsoft.graph.omaSettingInteger", displayName: "Probe", omaUri: "./Vendor/MSFT/Example/Probe", value: 1 }] },
    })
  ).id;
  const ENDPOINT = "#microsoft.graph.windows10EndpointProtectionConfiguration";
  made.endpointA = (await createDeviceConfiguration(client, { name: "legacy live endpoint A", odataType: ENDPOINT, properties: { firewallBlockStatefulFTP: true, firewallIdleTimeoutForSecurityAssociationInSeconds: 300 } })).id;
  made.endpointB = (await createDeviceConfiguration(client, { name: "legacy live endpoint B", odataType: ENDPOINT, properties: { firewallIdleTimeoutForSecurityAssociationInSeconds: 600 } })).id;
  made.ring = (await createDeviceConfiguration(client, { name: "legacy live ring", odataType: "#microsoft.graph.windowsUpdateForBusinessConfiguration", properties: { featureUpdatesDeferralPeriodInDays: 14 } })).id;
  // Two Wi-Fi networks for the same devices. Only in beta, so not through the helper above.
  for (const [key, ssid] of [["wifiOffice", "intuneatlas-office"], ["wifiGuest", "intuneatlas-guest"]] as const) {
    const wifi = await client.post<{ id: string }>(
      "/deviceManagement/deviceConfigurations",
      { "@odata.type": "#microsoft.graph.windowsWifiConfiguration", displayName: taggedName(`legacy live ${ssid}`), ssid, networkName: ssid, wifiSecurityType: "wpa2Personal", preSharedKey: "not-a-real-key-1234", connectAutomatically: true },
      GRAPH_BETA_BASE,
    );
    made[key] = wifi!.id;
  }
  made.catalog = (await createConfigurationPolicy(client, { name: "legacy live catalog", platforms: "windows10", settings: [choiceSettingInstance(camera.id, allowed.itemId)] })).id;
  for (const id of [made.restrictions, made.custom, made.endpointA, made.endpointB, made.ring]) await assignDeviceConfiguration(client, id, target);
  for (const id of [made.wifiOffice, made.wifiGuest]) {
    await client.post(`/deviceManagement/deviceConfigurations/${id}/assign`, { assignments: [{ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: group.id } }] }, GRAPH_BETA_BASE);
  }
  await assignPolicy(client, made.catalog, target);

  report = await scanUntil((r) => {
    if (ours(r).filter((s) => s.deployed).length < 2) return "the Device restrictions profile and the catalog policy aren't both in the scan, assigned";
    for (const [name, id] of Object.entries({ custom: made.custom, "endpoint A": made.endpointA, "endpoint B": made.endpointB, ring: made.ring, "office Wi-Fi": made.wifiOffice, "guest Wi-Fi": made.wifiGuest })) {
      if (!r.settings.some((s) => s.sources.some((source) => source.policyId === id && source.deployed))) return `the ${name} profile isn't in the scan, assigned`;
    }
    return undefined;
  });
});

after(async () => {
  if (!client) return;
  await remove(client, [
    ...[made.restrictions, made.custom, made.other, made.endpointA, made.endpointB, made.ring, made.wifiOffice, made.wifiGuest].filter(Boolean).map((id) => ({ path: `/deviceManagement/deviceConfigurations/${id}` })),
    ...(made.catalog ? [{ path: `/deviceManagement/configurationPolicies/${made.catalog}`, base: GRAPH_BETA_BASE }] : []),
    ...(group ? [{ path: `/groups/${group.id}` }] : []),
  ]);
});

test("live legacy: a Device restrictions profile's blocked camera is the catalog's own setting, and conflicts with a catalog policy allowing it", () => {
  const legacy = ours(report).find((s) => s.policyId === made.restrictions)!;
  const catalog = ours(report).find((s) => s.policyId === made.catalog)!;
  assert.match(legacy.value, /^Not allowed/);
  assert.match(catalog.value, /^Allowed/);
  assert.equal(legacy.structured?.kind, "choice", "in the shape the catalog policy's value has");
  assert.equal(summarizeSources(ours(report), report.groups).conflict, true);
  assert.equal(report.policies?.[made.restrictions!]?.kind, "legacy");
});

test("live legacy: a custom profile's row is a setting by its OMA-URI, with its value", () => {
  const row = report.settings.find((s) => s.sources.some((source) => source.policyId === made.custom));
  assert.ok(row);
  assert.equal(row.key, `omauri:${OMA_PATH.toLowerCase()}::windows10`);
  assert.deepEqual([row.name, row.cspPath, row.category], ["Active hours start", OMA_PATH, "Custom OMA-URI"]);
  assert.equal(row.sources.find((s) => s.policyId === made.custom)!.value, "8");
});

test("live legacy: a profile of a type the scan doesn't read is counted, and is in no setting", () => {
  assert.ok((report.notScanned?.otherProfiles ?? 0) >= 1);
  assert.equal(report.settings.some((s) => s.sources.some((source) => source.policyId === made.other)), false);
});

const property = (type: string, path: string) => report.settings.find((s) => s.key === `profile.${type}.${path}::windows10`);
const valueIn = (entry: ReturnType<typeof property>, policyId: string | undefined) => entry?.sources.find((source) => source.policyId === policyId)?.value;

test("live legacy: what an Endpoint protection profile and an update ring set are rows of their own, by Graph's name for each", () => {
  const ftp = property("windows10EndpointProtectionConfiguration", "firewallBlockStatefulFTP");
  assert.deepEqual([ftp?.name, ftp?.category, valueIn(ftp, made.endpointA)], ["Firewall block stateful ftp", "Endpoint protection", "Yes"]);
  // Profile B leaves that switch alone, so it isn't among the profiles setting it.
  assert.equal(valueIn(ftp, made.endpointB), undefined);

  const deferral = property("windowsUpdateForBusinessConfiguration", "featureUpdatesDeferralPeriodInDays");
  assert.deepEqual([deferral?.category, valueIn(deferral, made.ring)], ["Update ring", "14"]);
  // A profile nobody filled in sends every property; only what was set is listed for it.
  const fromA = report.settings.filter((s) => s.sources.some((source) => source.policyId === made.endpointA)).map((s) => s.name);
  assert.deepEqual(fromA.sort(), ["Firewall block stateful ftp", "Firewall idle timeout for security association in seconds"], `listed for profile A: ${fromA.join(", ")}`);
});

test("live legacy: two Endpoint protection profiles for one group that disagree are a conflict", () => {
  const timeout = property("windows10EndpointProtectionConfiguration", "firewallIdleTimeoutForSecurityAssociationInSeconds");
  assert.deepEqual([valueIn(timeout, made.endpointA), valueIn(timeout, made.endpointB)], ["300", "600"]);
  assert.equal(summarizeSources(timeout!.sources.filter((s) => [made.endpointA, made.endpointB].includes(s.policyId as string)), report.groups).conflict, true);
});

test("live legacy: two Wi-Fi profiles for one group are listed side by side, not as a conflict, and their key is never shown", () => {
  const ssid = report.settings.find((s) => s.key === "profile.windowsWifiConfiguration.ssid::windows10");
  const ours = ssid!.sources.filter((s) => [made.wifiOffice, made.wifiGuest].includes(s.policyId));
  assert.deepEqual(ours.map((s) => s.value).sort(), ["intuneatlas-guest", "intuneatlas-office"]);
  assert.equal(ssid!.category, "Wi-Fi");
  assert.equal(ssid!.conflict, false);
  assert.notEqual(ssid!.state, "Conflict");

  const key = report.settings.find((s) => s.key === "profile.windowsWifiConfiguration.preSharedKey::windows10");
  for (const source of key?.sources ?? []) assert.equal(source.value, "Hidden");
  assert.equal(JSON.stringify(report).includes("not-a-real-key-1234"), false, "the key is nowhere in the scan");
});

test("live legacy: a Device restrictions profile's other settings are listed beside its matched switch", () => {
  const length = property("windows10GeneralConfiguration", "passwordMinimumLength");
  assert.equal(valueIn(length, made.restrictions), "12");
  // The camera switch is the Settings Catalog's row, and not a second one of the profile's own.
  assert.equal(property("windows10GeneralConfiguration", "cameraBlocked"), undefined);
});

test("live legacy push: the switch can't be set to anything but blocked; removing it turns it off, and the conflict is gone", async () => {
  const token = await writeToken();
  const legacy = ours(report).find((s) => s.policyId === made.restrictions)!;
  const catalog = ours(report).find((s) => s.policyId === made.catalog)!;
  const change = { policyId: made.restrictions!, definitionId: cameraId, from: legacy.value, schemas: cameraRow(report)!.schemas };

  await assert.rejects(pushToExistingPolicy(token, { ...change, node: catalog.structured! }), (err: unknown) => err instanceof PushRefused && /not configured/.test(err.message));

  await pushToExistingPolicy(token, { ...change, node: legacy.structured!, remove: true });
  const after = await scanUntil((r) => (ours(r).some((s) => s.policyId === made.restrictions) ? "the profile still blocks the camera" : undefined));
  assert.deepEqual(ours(after).map((s) => s.policyId), [made.catalog]);
  // Nothing else on the profile was touched: it is still there, still assigned.
  const profile = await client.get<{ cameraBlocked: boolean; displayName: string }>(`/deviceManagement/deviceConfigurations/${made.restrictions}`);
  assert.equal(profile.cameraBlocked, false);
  assert.match(profile.displayName, /legacy live restrictions$/);
});
