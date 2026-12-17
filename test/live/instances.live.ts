import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { GRAPH_BETA_BASE, type SeedClient } from "../../scripts/seed-tenant/client.js";
import { assignPolicy, createConfigurationPolicy, createTestGroup, type CreatedGroup } from "../../scripts/seed-tenant/objects.js";
import type { ScanReport } from "../../src/scan/report.js";
import { remove, scanUntil, writeClient } from "./tenant.js";

// Printers through PrinterProvisioning, as a real tenant deploys them: one policy per printer, several
// reaching the same people. That Intune's own definitions say what names an instance, and that policies
// adding different printers aren't called a conflict while the same printer set up twice differently is.

const ROOT = "user_vendor_msft_printerprovisioning_upprinterinstalls_{printersharedid}";
type Printer = { id: string; device: string; name: string };
const printer = (name: string): Printer => ({ id: randomUUID(), device: randomUUID(), name });
/** The one option of a printer's "Install", which Intune won't take an instance without. Read from the definition in `before`. */
let installOption = "";
const instance = (printers: Printer[]) => ({
  "@odata.type": "#microsoft.graph.deviceManagementConfigurationGroupSettingCollectionInstance",
  settingDefinitionId: ROOT,
  groupSettingCollectionValue: printers.map((p) => ({
    children: [
      ...(
        [
          ["clouddeviceid", p.device],
          ["printersharedname", p.name],
          ["printersharedid", p.id],
        ] as const
      ).map(([field, value]) => ({
        "@odata.type": "#microsoft.graph.deviceManagementConfigurationSimpleSettingInstance",
        settingDefinitionId: `${ROOT}_${field}`,
        simpleSettingValue: { "@odata.type": "#microsoft.graph.deviceManagementConfigurationStringSettingValue", value },
      })),
      { "@odata.type": "#microsoft.graph.deviceManagementConfigurationChoiceSettingInstance", settingDefinitionId: `${ROOT}_install`, choiceSettingValue: { value: installOption, children: [] } },
    ],
  })),
});

let client: SeedClient;
let report: ScanReport;
let group: CreatedGroup | undefined;
const made: string[] = [];
const [first, second, shared] = [printer("ATLASPR001"), printer("ATLASPR002"), printer("ATLASPR003")];

const entryOf = (r: ScanReport) => r.settings.find((s) => s.key.startsWith(`${ROOT}::`));
const among = (r: ScanReport, ids: string[]) => (entryOf(r)?.sources ?? []).filter((s) => ids.includes(s.policyId));

before(async () => {
  client = await writeClient();
  const install = await client.get<{ options?: Array<{ itemId: string }> }>(`/deviceManagement/configurationSettings/${encodeURIComponent(`${ROOT}_install`)}`, GRAPH_BETA_BASE);
  installOption = install?.options?.[0]?.itemId ?? "";
  assert.ok(installOption, "Install has an option");
  group = await createTestGroup(client, "instances live target");
  const create = async (name: string, printers: Printer[]) => {
    const policy = await createConfigurationPolicy(client, { name: `instances live ${name}`, platforms: "windows10", settings: [instance(printers)] });
    made.push(policy.id);
    await assignPolicy(client, policy.id, [{ kind: "group", groupId: group!.id }]);
  };
  await create("printer one", [first]);
  await create("printer two", [second]);
  await create("shared as set up", [shared]);
  await create("shared renamed", [{ ...shared, name: "ATLASPR003-OLD" }]);
  report = await scanUntil((r) => (among(r, made).filter((s) => s.deployed).length === 4 ? undefined : "the four printer policies aren't all in the scan, assigned"));
});

after(async () => {
  if (!client) return;
  await remove(client, [...made.map((id) => ({ path: `/deviceManagement/configurationPolicies/${id}`, base: GRAPH_BETA_BASE })), ...(group ? [{ path: `/groups/${group.id}` }] : [])]);
});

test("live instances: the scan knows from Intune's definitions which value names a printer's instance", () => {
  for (const source of among(report, made)) {
    assert.equal(source.structured?.kind === "groupCollection" && source.structured.keyedBy, `${ROOT}_printersharedid`);
  }
});

test("live instances: two policies that each install a different printer for the same group don't conflict", async () => {
  const { summarizeSources } = await import("../../src/scan/index.js");
  assert.equal(summarizeSources(among(report, made.slice(0, 2)), report.groups).conflict, false);
});

test("live instances: the same printer under two names in two policies is a conflict", async () => {
  const { summarizeSources } = await import("../../src/scan/index.js");
  assert.equal(summarizeSources(among(report, made.slice(2, 4)), report.groups).conflict, true);
  // And neither of them conflicts with a policy that installs another printer.
  assert.equal(summarizeSources(among(report, [made[0]!, made[2]!]), report.groups).conflict, false);
});
