import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchConfigurationPolicies } from "../../src/scan/configurationPolicies.js";
import { buildSettingIndex } from "../../src/scan/index.js";
import { withCatalog } from "../catalog.js";

/**
 * The shape of a real tenant's only "conflict": nineteen policies, each
 * installing a printer of its own through PrinterProvisioning. Intune's
 * definitions (read from a live tenant) put the collection at
 * ".../UPPrinterInstalls/{0}", every sub-setting under ".../{0}/Name" —
 * and the shared id at ".../{0}" itself: it is what the instance's node
 * is called.
 */
const ROOT = "user_vendor_msft_printerprovisioning_upprinterinstalls_{printersharedid}";
const BASE = "./User/Vendor/MSFT/PrinterProvisioning";
const SIMPLE = "#microsoft.graph.deviceManagementConfigurationSimpleSettingDefinition";
const DEFINITIONS: Record<string, object> = {
  [ROOT]: { id: ROOT, "@odata.type": "#microsoft.graph.deviceManagementConfigurationSettingGroupCollectionDefinition", displayName: "Printer Shared ID (User)", baseUri: BASE, offsetUri: "/UPPrinterInstalls/{0}", categoryId: "cat", childIds: [`${ROOT}_printersharedid`, `${ROOT}_clouddeviceid`, `${ROOT}_printersharedname`] },
  [`${ROOT}_printersharedid`]: { id: `${ROOT}_printersharedid`, "@odata.type": SIMPLE, displayName: "Shared ID (User)", baseUri: BASE, offsetUri: "/UPPrinterInstalls/{0}", categoryId: "cat" },
  [`${ROOT}_clouddeviceid`]: { id: `${ROOT}_clouddeviceid`, "@odata.type": SIMPLE, displayName: "Cloud Device ID (User)", baseUri: BASE, offsetUri: "/UPPrinterInstalls/{0}/CloudDeviceID", categoryId: "cat" },
  [`${ROOT}_printersharedname`]: { id: `${ROOT}_printersharedname`, "@odata.type": SIMPLE, displayName: "Printer Shared Name (User)", baseUri: BASE, offsetUri: "/UPPrinterInstalls/{0}/PrinterSharedName", categoryId: "cat" },
};

type Printer = { id: string; device: string; name: string };
const instance = (printers: Printer[]) => ({
  settingInstance: {
    "@odata.type": "#microsoft.graph.deviceManagementConfigurationGroupSettingCollectionInstance",
    settingDefinitionId: ROOT,
    groupSettingCollectionValue: printers.map((printer) => ({
      children: (
        [
          ["clouddeviceid", printer.device],
          ["printersharedname", printer.name],
          ["printersharedid", printer.id],
        ] as const
      ).map(([field, value]) => ({ "@odata.type": "#microsoft.graph.deviceManagementConfigurationSimpleSettingInstance", settingDefinitionId: `${ROOT}_${field}`, simpleSettingValue: { "@odata.type": "#microsoft.graph.deviceManagementConfigurationStringSettingValue", value } })),
    })),
  },
});

async function scan(policies: Record<string, Printer[]>) {
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  const everyone = [{ target: { "@odata.type": "#microsoft.graph.allLicensedUsersAssignmentTarget" } }];
  const original = global.fetch;
  global.fetch = withCatalog((async (url: string | URL) => {
    const u = decodeURIComponent(String(url));
    if (u.includes("/deviceManagement/configurationPolicies?")) return json({ value: Object.keys(policies).map((id) => ({ id, name: id, platforms: "windows10", assignments: everyone })) });
    const policy = /configurationPolicies\/([^/]+)\/settings/.exec(u)?.[1];
    if (policy) return json({ value: [instance(policies[policy]!)] });
    const definition = Object.keys(DEFINITIONS).find((id) => u.endsWith(`/configurationSettings/${id}`));
    if (definition) return json(DEFINITIONS[definition]);
    if (u.includes("/configurationCategories/cat")) return json({ id: "cat", displayName: "Printer Provisioning" });
    throw new Error(`unexpected fetch: ${u}`);
  }) as typeof fetch, { configurationSettings: Object.keys(DEFINITIONS) });
  try {
    const read = await fetchConfigurationPolicies("token");
    return { read, entry: buildSettingIndex(read)[0]! };
  } finally {
    global.fetch = original;
  }
}

const SALZBURG = { id: "d3ca10d0", device: "b4c2b0d8", name: "ATSALPR004" };
const BERLIN = { id: "ac08b4e4", device: "ee8e86e6", name: "DEBERPR002" };
const FRANKFURT = { id: "966494ce", device: "46dc1d4b", name: "DEFRAPR001" };

test("named instances: policies that each install a printer of their own for the same users don't conflict", async () => {
  const { read, entry } = await scan({ "Printer Salzburg": [SALZBURG], "Printer Berlin": [BERLIN], "Printer Frankfurt": [FRANKFURT] });
  assert.equal(entry.name, "Printer Shared ID (User)");
  assert.equal(entry.sources.length, 3);
  assert.deepEqual([entry.conflict, entry.state], [false, "Not checked"]);
  // Told by the definitions, not by the name: the sub-setting whose path ends at the placeholder.
  const node = read[0]!.settings[0]!.structured;
  assert.equal(node?.kind === "groupCollection" && node.keyedBy, `${ROOT}_printersharedid`);
});

test("named instances: the same printer set up differently by two policies is a conflict, whatever else each installs", async () => {
  const renamed = { ...BERLIN, name: "DEBERPR002-OLD" };
  assert.equal((await scan({ A: [SALZBURG, BERLIN], B: [renamed, FRANKFURT] })).entry.conflict, true);
  // The same printer the same way in both, each with another beside it: nothing disagrees.
  assert.equal((await scan({ A: [SALZBURG, BERLIN], B: [BERLIN, FRANKFURT] })).entry.conflict, false);
});
