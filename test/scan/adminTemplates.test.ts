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
const P = "#microsoft.graph.groupPolicyPresentation";
const AUTOPLAY_ON = {
  "@odata.type": `${P}DropdownList`,
  id: "p-autoplay",
  label: "Turn off Autoplay on:",
  required: true,
  defaultItem: { displayName: "CD-ROM and removable media drives", value: "181" },
  items: [
    { displayName: "CD-ROM and removable media drives", value: "181" },
    { displayName: "All drives", value: "255" },
  ],
};
const SECONDS = { "@odata.type": `${P}DecimalTextBox`, id: "p-seconds", label: "Seconds:", required: false, defaultValue: 900, minValue: 0, maxValue: 599940 };
// The options of each definition, as asked for on their own — a line of text among them holds no value.
const PRESENTATIONS: Record<string, object[]> = {
  [AUTOPLAY]: [AUTOPLAY_ON],
  [AUTORUN]: [{ "@odata.type": `${P}DropdownList`, id: "p-autorun", label: "Default AutoRun Behavior", required: false, items: [{ displayName: "Do not execute any autorun commands", value: "1" }] }],
  [SCREENSAVER]: [{ "@odata.type": `${P}Text`, id: "p-text", label: "Number of seconds to wait to enable the screen saver" }, SECONDS],
};
const autoplayOn = (value: string) => ({ "@odata.type": "#microsoft.graph.groupPolicyPresentationValueText", value, presentation: AUTOPLAY_ON });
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
  a2: [{ "@odata.type": "#microsoft.graph.groupPolicyPresentationValueDecimal", value: 600, presentation: SECONDS }],
  a3: [],
  b1: [autoplayOn("181")],
};

function fakeGraph(options: { presentations?: boolean } = {}): string[] {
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
    if ((m = /^groupPolicyDefinitions\/([\w-]+)\/presentations$/.exec(path))) return options.presentations === false ? json({ error: { message: "no" } }, 500) : json({ value: PRESENTATIONS[m[1]!] });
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
  assert.deepEqual(asked.filter((p) => p.startsWith(`groupPolicyDefinitions/${AUTOPLAY}`)).map((p) => p.split(/[?]/)[0]!.split("/").slice(2).join("/")).sort(), ["", "presentations"], "the definition and its options, once each");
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
});

test("admin templates: a setting has the editor's shape — Enabled or Disabled, the options as what Enabled can have under it", async () => {
  fakeGraph();
  const [a, b] = await fetchAdminTemplates("token");
  const id = `admx:${AUTOPLAY}`;
  const autoplay = a!.settings[0]!;

  assert.deepEqual(autoplay.structured, {
    kind: "choice",
    definitionId: id,
    name: "Turn off Autoplay",
    optionId: `${id}#enabled`,
    label: "Enabled",
    children: [{ kind: "choice", definitionId: `${id}:p-autoplay`, name: "Turn off Autoplay on", optionId: `${id}:p-autoplay#255`, label: "All drives" }],
  });
  assert.deepEqual(autoplay.schemas![id]!.options, [{ id: `${id}#enabled`, label: "Enabled", childIds: [`${id}:p-autoplay`] }, { id: `${id}#disabled`, label: "Disabled" }]);
  // What Enabled can't do without, and what it starts from.
  assert.deepEqual(
    [autoplay.schemas![`${id}:p-autoplay`]!.required, autoplay.schemas![`${id}:p-autoplay`]!.defaultOptionId],
    [true, `${id}:p-autoplay#181`],
  );
  // A number with its range; the line of text beside it is no sub-setting.
  const seconds = a!.settings[1]!.schemas!;
  assert.deepEqual(Object.keys(seconds), [`admx:${SCREENSAVER}`, `admx:${SCREENSAVER}:p-seconds`]);
  assert.deepEqual(seconds[`admx:${SCREENSAVER}:p-seconds`], { definitionId: `admx:${SCREENSAVER}:p-seconds`, name: "Seconds", kind: "simple", valueType: "integer", min: 0, max: 599940, defaultValue: 900 });
  assert.deepEqual(b!.settings[1]!.structured, { kind: "choice", definitionId: `admx:${AUTORUN}`, name: "Set the default behavior for AutoRun", optionId: `admx:${AUTORUN}#disabled`, label: "Disabled" });
  // The text every reader uses is this shape written out, so it is the same with or without it.
  assert.equal(autoplay.value, "Enabled\nTurn off Autoplay on: All drives");
});

test("admin templates: where the options can't be read, or one has no shape here, the setting is still read — as text, with nothing to edit it by", async () => {
  fakeGraph({ presentations: false });
  const [a] = await fetchAdminTemplates("token");
  assert.equal(a!.settings[0]!.value, "Enabled\nTurn off Autoplay on: All drives");
  assert.equal(a!.settings[0]!.structured, undefined);
  assert.equal(a!.settings[0]!.schemas, undefined);

  // A list whose entries each have a value beside their name (a site and its zone).
  const definition = { id: "d", displayName: "Site to Zone Assignment List", classType: "machine" as const };
  const zones = { "@odata.type": `${P}ListBox`, id: "p-zones", label: "Enter the zone assignments here.", explicitValue: true };
  const held = [{ values: [{ name: "https://intranet.example", value: "1" }], presentation: zones }];
  const read = adminTemplateSetting(definition, true, held, [zones]);
  assert.deepEqual([read.value, read.structured], ["Enabled\nEnter the zone assignments here.: https://intranet.example = 1", undefined]);

  // A list of names alone has one: lines.
  const names = { "@odata.type": `${P}ListBox`, id: "p-names", label: "Extension IDs", explicitValue: false };
  const list = adminTemplateSetting(definition, true, [{ values: [{ name: "abc", value: "abc" }, { name: "def", value: "def" }], presentation: names }], [names]);
  assert.deepEqual(list.structured && "children" in list.structured ? list.structured.children : undefined, [{ kind: "simpleCollection", definitionId: "admx:d:p-names", name: "Extension IDs", items: ["abc", "def"] }]);
  assert.equal(list.value, "Enabled\nExtension IDs: abc\nExtension IDs: def");

  // A value held for an option the definition doesn't list: nothing could write it back.
  assert.equal(adminTemplateSetting(definition, true, [{ value: "x", presentation: { id: "gone", label: "Old option" } }], [names]).structured, undefined);
});

test("admin templates: a checkbox, text and several lines each become a sub-setting of their kind, in the definition's order", () => {
  const definition = { id: "d", displayName: "Configure Automatic Updates", classType: "machine" as const };
  const presentations = [
    { "@odata.type": `${P}CheckBox`, id: "p1", label: "Install during automatic maintenance", defaultChecked: false },
    { "@odata.type": `${P}TextBox`, id: "p2", label: "Server:", required: true, maxLength: 1023 },
    { "@odata.type": `${P}MultiTextBox`, id: "p3", label: "Allowed sites" },
  ];
  const held = [
    { values: ["a.example", "b.example"], presentation: presentations[2] },
    { value: "wsus.example", presentation: presentations[1] },
    { value: true, presentation: presentations[0] },
  ];
  const read = adminTemplateSetting(definition, true, held, presentations);
  assert.equal(read.value, "Enabled\nInstall during automatic maintenance: Yes\nServer: wsus.example\nAllowed sites: a.example\nAllowed sites: b.example");
  assert.deepEqual(read.schemas!["admx:d:p1"]!.options!.map((o) => o.label), ["Yes", "No"]);
  assert.deepEqual([read.schemas!["admx:d:p2"]!.valueType, read.schemas!["admx:d:p2"]!.maxLength, read.schemas!["admx:d:p2"]!.required], ["string", 1023, true]);
  assert.equal(read.schemas!["admx:d:p3"]!.kind, "simpleCollection");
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
