import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { adminTemplateSetting, fetchAdminTemplates } from "../../src/scan/adminTemplates.js";
import { buildSettingIndex } from "../../src/scan/index.js";

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const AUTOPLAY = "7e0840a0-a002-45fd-b597-2a1db22ceccb";
const AUTORUN = "9eeafbe1-1a87-4d06-b7c9-ff299ae302e4";
const SCREENSAVER = "0e448daf-c0c6-4931-9f4c-3c5477def7af";
const GROUP = { target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: "g1", deviceAndAppManagementAssignmentFilterId: null, deviceAndAppManagementAssignmentFilterType: "none" } };

// The shapes Graph answered with for the seeder's adminTemplates scenario (scripts/seed-tenant/scenarios/adminTemplates.ts).
const DEFINITIONS: Record<string, object> = {
  [AUTOPLAY]: { id: AUTOPLAY, displayName: "Turn off Autoplay", classType: "machine", categoryPath: "\\Windows Components\\AutoPlay Policies" },
  [AUTORUN]: { id: AUTORUN, displayName: "Set the default behavior for AutoRun", classType: "machine", categoryPath: "\\Windows Components\\AutoPlay Policies" },
  [SCREENSAVER]: { id: SCREENSAVER, displayName: "Screen saver timeout", classType: "user", categoryPath: "\\Control Panel\\Personalization" },
};
// Expanded from a value, a definition comes without its category.
const expanded = (id: string) => ({ ...DEFINITIONS[id], categoryPath: null });
const autoplayOn = (value: string) => ({
  "@odata.type": "#microsoft.graph.groupPolicyPresentationValueText",
  value,
  presentation: {
    "@odata.type": "#microsoft.graph.groupPolicyPresentationDropdownList",
    label: "Turn off Autoplay on:",
    items: [
      { displayName: "CD-ROM and removable media drives", value: "181" },
      { displayName: "All drives", value: "255" },
    ],
  },
});
const VALUES: Record<string, object[]> = {
  a: [
    { id: "a1", enabled: true, definition: expanded(AUTOPLAY) },
    { id: "a2", enabled: true, definition: expanded(SCREENSAVER) },
    { id: "a3", enabled: true, definition: expanded(AUTORUN) },
  ],
  b: [
    { id: "b1", enabled: true, definition: expanded(AUTOPLAY) },
    { id: "b2", enabled: false, definition: expanded(AUTORUN) },
  ],
};
const OPTIONS: Record<string, object[]> = {
  a1: [autoplayOn("255")],
  a2: [{ "@odata.type": "#microsoft.graph.groupPolicyPresentationValueDecimal", value: 600, presentation: { "@odata.type": "#microsoft.graph.groupPolicyPresentationDecimalTextBox", label: "Seconds:" } }],
  a3: [],
  b1: [autoplayOn("181")],
};

function fakeGraph(): string[] {
  const asked: string[] = [];
  global.fetch = (async (url: string | URL) => {
    const path = decodeURIComponent(String(url)).replace("https://graph.microsoft.com/beta/deviceManagement/", "");
    asked.push(path);
    let m: RegExpExecArray | null;
    if (path.startsWith("groupPolicyConfigurations?")) {
      return json({ value: [{ id: "a", displayName: "Templates A", assignments: [GROUP] }, { id: "b", displayName: "Templates B", assignments: [GROUP] }] });
    }
    if ((m = /^groupPolicyConfigurations\/(\w+)\/definitionValues\?/.exec(path))) return json({ value: VALUES[m[1]!] });
    if ((m = /^groupPolicyConfigurations\/\w+\/definitionValues\/(\w+)\/presentationValues\?\$expand=presentation$/.exec(path))) return json({ value: OPTIONS[m[1]!] });
    if ((m = /^groupPolicyDefinitions\/([\w-]+)\?/.exec(path))) return json(DEFINITIONS[m[1]!]);
    return json({ error: { message: `unexpected ${path}` } }, 404);
  }) as typeof fetch;
  return asked;
}

test("admin templates: each profile's settings are read as Enabled with their options, or Disabled", async () => {
  fakeGraph();
  const [a, b] = await fetchAdminTemplates("token");

  assert.deepEqual([a!.name, a!.platform, a!.assignments], ["Templates A", "windows10", [{ kind: "group", groupId: "g1", excluded: false }]]);
  assert.deepEqual(
    a!.settings.map((s) => [s.name, s.value]),
    [
      // A drop-down reads as what was picked, not the number stored for it.
      ["Turn off Autoplay", "Enabled\nTurn off Autoplay on: All drives"],
      ["Screen saver timeout (User)", "Enabled\nSeconds: 600"],
      ["Set the default behavior for AutoRun", "Enabled"],
    ],
  );
  assert.deepEqual(
    b!.settings.map((s) => [s.name, s.value]),
    [
      ["Turn off Autoplay", "Enabled\nTurn off Autoplay on: CD-ROM and removable media drives"],
      ["Set the default behavior for AutoRun", "Disabled"],
    ],
  );
  // Where it is in the Group Policy editor, from the definition asked for by id — the expanded one has no category.
  assert.deepEqual([a!.settings[0]!.category, a!.settings[0]!.cspPath], ["AutoPlay Policies", "Computer Configuration > Administrative Templates > Windows Components > AutoPlay Policies"]);
  assert.equal(a!.settings[1]!.cspPath, "User Configuration > Administrative Templates > Control Panel > Personalization");
});

test("admin templates: a definition is asked for once however many profiles set it, and options only where a setting is enabled", async () => {
  const asked = fakeGraph();
  await fetchAdminTemplates("token");
  assert.equal(asked.filter((p) => p.startsWith(`groupPolicyDefinitions/${AUTOPLAY}`)).length, 1);
  assert.equal(asked.some((p) => p.includes("/definitionValues/b2/presentationValues")), false);
});

test("admin templates: two profiles for one group that set a setting differently conflict; a setting only one has doesn't", async () => {
  fakeGraph();
  const index = buildSettingIndex(await fetchAdminTemplates("token"));
  const row = (id: string) => index.find((e) => e.key === `admx:${id}::windows10`)!;

  assert.equal(row(AUTOPLAY).conflict, true, "different drop-down choices");
  assert.equal(row(AUTORUN).conflict, true, "enabled in one, disabled in the other");
  assert.equal(row(SCREENSAVER).conflict, false);
  assert.deepEqual(row(AUTOPLAY).sources.map((s) => s.policyName), ["Templates A", "Templates B"]);
  // Nothing to edit them with, so nothing offers to.
  assert.equal(row(AUTOPLAY).schemas, undefined);
});

test("admin templates: the same options read the same in whatever order Graph sends them", () => {
  const definition = { id: "d", displayName: "Configure Automatic Updates", classType: "machine" as const, categoryPath: "\\Windows Components\\Windows Update" };
  const day = { value: "0", presentation: { label: "Scheduled install day: ", items: [{ displayName: "0 - Every day", value: "0" }] } };
  const hour = { value: "3", presentation: { label: "Scheduled install time:", items: [{ displayName: "03:00", value: "3" }] } };
  const weekly = { value: true, presentation: { label: "Every week" } };
  assert.equal(adminTemplateSetting(definition, true, [day, hour, weekly]).value, adminTemplateSetting(definition, true, [weekly, hour, day]).value);
  assert.equal(adminTemplateSetting(definition, true, [day, hour, weekly]).value, "Enabled\nEvery week: Yes\nScheduled install day: 0 - Every day\nScheduled install time: 03:00");
});

test("admin templates: list and multi-line options, and a definition that can't be read on its own", () => {
  const sites = { values: [{ name: "https://intranet.example", value: "1" }, { name: "plain", value: "plain" }], presentation: { label: "Enter the zone assignments here." } };
  const lines = { values: ["one", "two"], presentation: { label: "" } };
  assert.equal(adminTemplateSetting({ id: "d", displayName: "Site to Zone Assignment List", classType: "machine" }, true, [sites, lines]).value, "Enabled\nEnter the zone assignments here.: https://intranet.example = 1, plain\none, two");
  // Without its category the setting is still there, under the root.
  const bare = adminTemplateSetting({ id: "gone", classType: "user" }, false, []);
  assert.deepEqual([bare.name, bare.category, bare.cspPath, bare.value], ["gone (User)", "Administrative Templates", "User Configuration > Administrative Templates", "Disabled"]);
});
