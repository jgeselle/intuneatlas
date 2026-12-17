import { button, buttons, card, choose, click, closeBrowser, mount, settle, textOf, type, visit } from "./dom.js";
import assert from "node:assert/strict";
import { act } from "react";
import { after, test } from "node:test";
import App from "../src/App.js";
import { SettingDrawer, type StageInput } from "../src/components/SettingDrawer.js";
import type { Change, Report, Role, Session, SettingIndexEntry, SettingIndexSource, SettingValueNode } from "../src/types.js";

/**
 * Staging from the setting panel, by clicking and typing in it: what a
 * person does to a value, and exactly what the panel then asks the app to
 * stage. The server's side of staging is tested in test/server and
 * test/storage; this is the half before the request is made.
 */

after(closeBrowser);

const on = (level: number): SettingValueNode => ({
  kind: "choice",
  definitionId: "mode",
  name: "Mode",
  optionId: "mode_1",
  label: "On",
  children: [{ kind: "simple", definitionId: "level", name: "Level", value: level }],
});
const source = (policyId: string, policyName: string, deployed = true): SettingIndexSource => ({ policyId, policyName, value: "On\nLevel: 3", deployed, structured: on(3) });

const entry: SettingIndexEntry = {
  key: "mode::windows10",
  name: "Mode",
  cspPath: "./Device/Vendor/MSFT/Policy/Config/Example/Mode",
  category: "Example",
  platform: "windows10",
  values: ["On\nLevel: 3"],
  conflict: false,
  state: "Differs from baseline",
  definitionId: "mode",
  schemas: {
    mode: { definitionId: "mode", name: "Mode", kind: "choice", options: [{ id: "mode_0", label: "Off" }, { id: "mode_1", label: "On", childIds: ["level"] }] },
    level: { definitionId: "level", name: "Level", kind: "simple", valueType: "integer", min: 1, max: 9 },
  },
  sources: [source("p1", "Workstations"), source("p2", "Kiosks")],
  recs: [{ ruleId: "r1", current: "On\nLevel: 3", recommended: "On\nLevel: 5", source: "House baseline", severity: "high" }],
  checks: [
    {
      ruleId: "r1",
      source: "House baseline",
      pack: "house/v1",
      policyName: "House policy",
      expected: "On\nLevel: 5",
      expectedNode: on(5),
      passed: false,
      differences: [{ path: ["Level"], expected: "5", actual: "3" }],
    },
  ],
};

const as = (role: Role, id = "me"): Session => ({ id, name: "Ada Example", email: "ada@example.com", role });
const staged = (over: Partial<Change>): Change => ({
  id: 1,
  targetKey: entry.key + "::policy::p1",
  targetName: entry.name,
  settingKey: entry.key,
  policyId: "p1",
  policyName: "Workstations",
  targetKind: "existing",
  ruleId: "manual",
  from: "On\nLevel: 3",
  to: "On\nLevel: 7",
  toStructured: on(7),
  reason: "Agreed in the review",
  reviewedBy: "",
  stagedBy: "me",
  stagedByName: "Ada Example",
  createdAt: "2026-10-14T10:00:00Z",
  updatedAt: "2026-10-14T10:00:00Z",
  ready: false,
  ...over,
});

interface Asked {
  staged: Array<{ policyId: string; input: StageInput }>;
  stagedNew: StageInput[];
  reverted: Change[];
}

/** The panel, with `history` (or nothing) answering its history request, and a record of what it asked for. */
async function open(options: { viewer?: Session | null; changes?: Change[]; entry?: SettingIndexEntry; groups?: Report["groups"]; history?: object[] } = {}) {
  globalThis.fetch = (async () => new Response(JSON.stringify({ events: options.history ?? [] }), { headers: { "Content-Type": "application/json" } })) as typeof fetch;
  const asked: Asked = { staged: [], stagedNew: [], reverted: [] };
  const nothing = () => {};
  const panel = await mount(
    <SettingDrawer
      entry={options.entry ?? entry}
      notes={[]}
      onCompleteReminder={nothing}
      onSnoozeReminder={nothing}
      onDeleteReminder={nothing}
      onAddNote={nothing}
      onDeleteNote={nothing}
      onClose={nothing}
      changes={options.changes ?? []}
      groups={options.groups}
      onStage={(from, input) => asked.staged.push({ policyId: from.policyId, input })}
      onStageNew={(input) => asked.stagedNew.push(input)}
      onRevert={(change) => asked.reverted.push(change)}
      viewer={options.viewer === undefined ? as("admin") : options.viewer}
      scannedAt="2026-10-15T00:00:00Z"
    />,
  );
  return { ...panel, asked };
}

const levelField = (within: Element) => within.querySelector<HTMLInputElement>('input[type="number"]')!;
const reasonField = (within: Element) => within.querySelector<HTMLInputElement>('input[placeholder="Reason (optional)"]')!;

test("an untouched value offers nothing to stage; a changed one is staged for its own policy, with the reason", async () => {
  const { container, asked, unmount } = await open();
  const workstations = card(container, "Workstations");
  assert.equal(levelField(workstations).value, "3");
  assert.equal(buttons(container, "Stage change").length, 0);

  await type(levelField(workstations), "7");
  // Only the card that was edited offers staging.
  assert.equal(buttons(container, "Stage change").length, 1);
  await type(reasonField(workstations), "Agreed in the review");
  await click(button(workstations, "Stage change"));

  assert.deepEqual(asked.staged, [
    { policyId: "p1", input: { to: "On\nLevel: 7", toStructured: on(7), from: "On\nLevel: 3", reason: "Agreed in the review", ruleId: "manual" } },
  ]);
  assert.deepEqual(asked.stagedNew, []);
  await unmount();
});

test("a value outside what the setting allows says so and can't be staged", async () => {
  const { container, asked, unmount } = await open();
  const workstations = card(container, "Workstations");
  await type(levelField(workstations), "12");

  assert.match(textOf(workstations), /Must be 1 to 9\./);
  const stage = button(workstations, "Stage change");
  assert.equal(stage.disabled, true);
  await click(stage);
  assert.deepEqual(asked.staged, []);

  // Back in range, it can be.
  await type(levelField(workstations), "9");
  assert.equal(button(workstations, "Stage change").disabled, false);
  await unmount();
});

test("Cancel puts the tenant's value back and withdraws the offer to stage", async () => {
  const { container, asked, unmount } = await open();
  const workstations = card(container, "Workstations");
  await type(levelField(workstations), "7");
  await type(reasonField(workstations), "Never mind");
  await click(button(workstations, "Cancel"));

  assert.equal(levelField(workstations).value, "3");
  assert.equal(buttons(container, "Stage change").length, 0);
  assert.deepEqual(asked.staged, []);
  await unmount();
});

test("choosing another option drops the sub-settings that belonged to the old one", async () => {
  const { container, asked, unmount } = await open();
  const kiosks = card(container, "Kiosks");
  await choose(kiosks, "Mode", "Off");
  assert.equal(levelField(kiosks), null);
  await click(button(kiosks, "Stage change"));

  assert.equal(asked.staged.length, 1);
  assert.equal(asked.staged[0].policyId, "p2");
  assert.equal(asked.staged[0].input.to, "Off");
  assert.deepEqual(asked.staged[0].input.toStructured, { kind: "choice", definitionId: "mode", name: "Mode", optionId: "mode_0", label: "Off" });
  await unmount();
});

test("a baseline's value fills every assigned policy, and staging it names the baseline's rule", async () => {
  const { container, asked, unmount } = await open();
  await click(button(container, "Use this value"));

  const workstations = card(container, "Workstations");
  const kiosks = card(container, "Kiosks");
  assert.equal(levelField(workstations).value, "5");
  assert.equal(levelField(kiosks).value, "5");
  // Filled in is not staged: each policy is still staged on its own.
  assert.deepEqual(asked.staged, []);
  await click(button(workstations, "Stage change"));

  assert.deepEqual(asked.staged, [{ policyId: "p1", input: { to: "On\nLevel: 5", toStructured: on(5), from: "On\nLevel: 3", reason: "", ruleId: "r1" } }]);
  await unmount();
});

test("a baseline's value is not filled into a policy that isn't assigned", async () => {
  const unassigned: SettingIndexEntry = { ...entry, sources: [source("p1", "Workstations"), source("p2", "Kiosks", false)] };
  const { container, unmount } = await open({ entry: unassigned });
  await click(button(container, "Use this value"));

  assert.equal(levelField(card(container, "Workstations")).value, "5");
  assert.equal(levelField(card(container, "Kiosks")).value, "3");
  await unmount();
});

test("removing a setting from a policy is staged as a removal, after it is confirmed", async () => {
  const { container, asked, unmount } = await open();
  const workstations = card(container, "Workstations");
  await click(button(workstations, "Remove from this policy"));
  // Asked for, not staged: the card shows what staging will do.
  assert.match(textOf(workstations), /Not configured/);
  assert.deepEqual(asked.staged, []);

  await type(reasonField(workstations), "Moved to another policy");
  await click(button(workstations, "Stage removal"));

  assert.deepEqual(asked.staged, [
    {
      policyId: "p1",
      input: { to: "Not configured", toStructured: { kind: "removed", definitionId: "mode", name: "Mode" }, from: "On\nLevel: 3", reason: "Moved to another policy", ruleId: "manual" },
    },
  ]);
  await unmount();
});

test("a removal that is asked for and then cancelled stages nothing", async () => {
  const { container, asked, unmount } = await open();
  const workstations = card(container, "Workstations");
  await click(button(workstations, "Remove from this policy"));
  await click(button(workstations, "Cancel"));

  assert.equal(levelField(workstations).value, "3");
  assert.deepEqual(asked.staged, []);
  await unmount();
});

test("a baseline's value can go into a new policy: named, adjusted and staged from its own card", async () => {
  const { container, asked, unmount } = await open();
  await click(button(container, "Stage to new policy"));

  const name = container.querySelector<HTMLInputElement>('input[aria-label="New policy name"]')!;
  assert.equal(name.value, "House policy");
  const pending = name.closest("li")!;
  assert.equal(levelField(pending).value, "5");

  // A policy needs a name.
  await type(name, "  ");
  assert.match(textOf(pending), /Give the policy a name\./);
  assert.equal(button(pending, "Stage change").disabled, true);

  await type(name, " Kiosk hardening ");
  await type(levelField(pending), "6");
  await click(button(pending, "Stage change"));

  assert.deepEqual(asked.stagedNew, [{ newPolicyName: "Kiosk hardening", to: "On\nLevel: 6", toStructured: on(6), from: "On\nLevel: 3", reason: "", ruleId: "r1" }]);
  assert.deepEqual(asked.staged, []);
  // Staged, the unsaved card is gone; the app shows the staged one in its place.
  assert.equal(container.querySelector('input[aria-label="New policy name"]'), null);
  await unmount();
});

test("a new policy that is cancelled before staging is taken away again", async () => {
  const { container, asked, unmount } = await open();
  await click(button(container, "Stage to new policy"));
  const pending = container.querySelector('input[aria-label="New policy name"]')!.closest("li")!;
  await click(button(pending, "Cancel"));

  assert.equal(container.querySelector('input[aria-label="New policy name"]'), null);
  assert.deepEqual(asked.stagedNew, []);
  await unmount();
});

test("a staged change opens with its staged value, says what the tenant has, and can be updated or reverted", async () => {
  const change = staged({});
  const { container, asked, unmount } = await open({ changes: [change] });
  const workstations = card(container, "Workstations");

  assert.equal(levelField(workstations).value, "7");
  assert.match(textOf(workstations), /Staged · needs review/);
  assert.match(textOf(workstations), /In the tenant: On, Level: 3/);
  // The other policy is untouched by it.
  assert.equal(levelField(card(container, "Kiosks")).value, "3");

  await type(levelField(workstations), "8");
  assert.equal(reasonField(workstations).value, "Agreed in the review");
  await click(button(workstations, "Update staged change"));
  // An update is still a change from what the tenant has, not from what was staged before.
  assert.deepEqual(asked.staged, [{ policyId: "p1", input: { to: "On\nLevel: 8", toStructured: on(8), from: "On\nLevel: 3", reason: "Agreed in the review", ruleId: "manual" } }]);

  // Reverting asks first; "Keep" leaves the change staged.
  await click(button(workstations, "Revert"));
  assert.match(textOf(workstations), /Discard this staged change\?/);
  await click(button(workstations, "Keep"));
  assert.deepEqual(asked.reverted, []);
  await click(button(workstations, "Revert"));
  await click(button(workstations, "Revert"));
  assert.deepEqual(asked.reverted, [change]);
  await unmount();
});

test("a staged removal shows no editor until it is reverted", async () => {
  const removal = staged({ to: "Not configured", toStructured: { kind: "removed", definitionId: "mode", name: "Mode" } });
  const { container, unmount } = await open({ changes: [removal] });
  const workstations = card(container, "Workstations");

  assert.equal(levelField(workstations), null);
  assert.match(textOf(workstations), /Not configured/);
  assert.equal(buttons(workstations, "Remove from this policy").length, 0);
  await unmount();
});

test("someone else's staged change can't be reverted by a person who isn't an admin", async () => {
  const theirs = staged({ stagedBy: "someone-else", stagedByName: "Cy Stager" });
  const member = await open({ changes: [theirs], viewer: as("member") });
  assert.equal(buttons(card(member.container, "Workstations"), "Revert").length, 0);
  // The value itself is still theirs to change.
  assert.ok(levelField(card(member.container, "Workstations")));
  await member.unmount();

  // Their own, they can.
  const own = await open({ changes: [staged({})], viewer: as("member") });
  assert.equal(buttons(card(own.container, "Workstations"), "Revert").length, 1);
  await own.unmount();

  const admin = await open({ changes: [theirs], viewer: as("admin") });
  assert.equal(buttons(card(admin.container, "Workstations"), "Revert").length, 1);
  await admin.unmount();
});

test("nobody signed in reads the values and is offered no way to change them", async () => {
  const { container, unmount } = await open({ viewer: null });
  const workstations = card(container, "Workstations");

  assert.equal(levelField(workstations), null);
  assert.match(textOf(workstations), /Level/);
  for (const name of ["Stage change", "Remove from this policy", "Use this value", "Stage to new policy"]) assert.equal(buttons(container, name).length, 0, name);
  await unmount();
});

test("a policy assigned through a filter names the filter and shows its rule; one without a filter shows neither", async () => {
  const filtered: SettingIndexEntry = {
    ...entry,
    sources: [
      { ...source("p1", "Workstations"), targets: [{ kind: "group", groupId: "g1", excluded: false, filtered: true, filter: { id: "f1", mode: "include" } }] },
      { ...source("p2", "Kiosks"), targets: [{ kind: "group", groupId: "g1", excluded: false }] },
    ],
  };
  const groups = { available: true, names: { g1: "All Windows" }, contains: {}, filters: { f1: { name: "Dell devices", rule: '(device.manufacturer -eq "Dell")' } } };
  const { container, unmount } = await open({ entry: filtered, groups });

  assert.match(textOf(card(container, "Workstations")), /All Windows \(filter: Dell devices\)/);
  assert.match(textOf(card(container, "Workstations")), /Dell devices: \(device\.manufacturer -eq "Dell"\)/);
  assert.doesNotMatch(textOf(card(container, "Kiosks")), /device\.manufacturer/);
  await unmount();
});

const ADMX = "admx:7e0840a0-a002-45fd-b597-2a1db22ceccb";
const autoplayNode = (state: "enabled" | "disabled", drives?: [value: string, label: string]): SettingValueNode => ({
  kind: "choice",
  definitionId: ADMX,
  name: "Turn off Autoplay",
  optionId: `${ADMX}#${state}`,
  label: state === "enabled" ? "Enabled" : "Disabled",
  ...(drives ? { children: [{ kind: "choice", definitionId: `${ADMX}:p-on`, name: "Turn off Autoplay on", optionId: `${ADMX}:p-on#${drives[0]}`, label: drives[1] }] } : {}),
});
/** As the scan shapes it: Enabled or Disabled, and under Enabled a drop-down it can't do without and a number it can. */
const editableAutoplay: SettingIndexEntry = {
  key: `${ADMX}::windows10`,
  definitionId: ADMX,
  name: "Turn off Autoplay",
  cspPath: "Computer Configuration > Administrative Templates > Windows Components > AutoPlay Policies",
  category: "AutoPlay Policies",
  platform: "windows10",
  values: ["Enabled\nTurn off Autoplay on: All drives", "Disabled"],
  conflict: true,
  state: "Conflict",
  schemas: {
    [ADMX]: { definitionId: ADMX, name: "Turn off Autoplay", kind: "choice", options: [{ id: `${ADMX}#enabled`, label: "Enabled", childIds: [`${ADMX}:p-on`, `${ADMX}:p-wait`] }, { id: `${ADMX}#disabled`, label: "Disabled" }] },
    [`${ADMX}:p-on`]: {
      definitionId: `${ADMX}:p-on`,
      name: "Turn off Autoplay on",
      kind: "choice",
      required: true,
      defaultOptionId: `${ADMX}:p-on#181`,
      options: [{ id: `${ADMX}:p-on#181`, label: "CD-ROM and removable media drives" }, { id: `${ADMX}:p-on#255`, label: "All drives" }],
    },
    [`${ADMX}:p-wait`]: { definitionId: `${ADMX}:p-wait`, name: "Seconds", kind: "simple", valueType: "integer", min: 0, max: 600, defaultValue: 30 },
  },
  sources: [
    { policyId: "t1", policyName: "Templates A", value: "Enabled\nTurn off Autoplay on: All drives", structured: autoplayNode("enabled", ["255", "All drives"]), deployed: true },
    { policyId: "t2", policyName: "Templates B", value: "Disabled", structured: autoplayNode("disabled"), deployed: true },
  ],
  recs: [],
};

test("an Administrative Templates setting is edited as Enabled or Disabled with its options, and a profile's own choice is staged for that profile", async () => {
  const { container, asked, unmount } = await open({ entry: editableAutoplay });
  const a = card(container, "Templates A");

  await choose(a, "Turn off Autoplay on", "CD-ROM and removable media drives");
  await click(button(a, "Stage change"));
  assert.deepEqual(asked.staged.map((s) => [s.policyId, s.input.toStructured]), [["t1", autoplayNode("enabled", ["181", "CD-ROM and removable media drives"])]]);
  // The option Enabled can't do without has no way out; the one it can do without is offered to add.
  assert.equal(buttons(a, "Remove Turn off Autoplay on").length, 0);
  assert.ok(a.querySelector('[role="combobox"][aria-label="Add a sub-setting"]'));
  await unmount();
});

test("enabling a disabled Administrative Templates setting starts it with the option it can't do without, at its default", async () => {
  const { container, asked, unmount } = await open({ entry: editableAutoplay });
  const b = card(container, "Templates B");

  await choose(b, "Turn off Autoplay", "Enabled");
  await click(button(b, "Stage change"));
  assert.deepEqual(asked.staged.map((s) => [s.policyId, s.input.toStructured]), [["t2", autoplayNode("enabled", ["181", "CD-ROM and removable media drives"])]]);
  await unmount();
});

test("disabling an Administrative Templates setting stages it without its options", async () => {
  const { container, asked, unmount } = await open({ entry: editableAutoplay });
  const a = card(container, "Templates A");
  await choose(a, "Turn off Autoplay", "Disabled");
  await click(button(a, "Stage change"));
  assert.deepEqual(asked.staged[0]!.input.toStructured, autoplayNode("disabled"));
  await unmount();
});

test("in a setting with editable profiles, a profile whose value the scan couldn't shape is shown and not given a text field", async () => {
  const mixed: SettingIndexEntry = {
    ...editableAutoplay,
    sources: [editableAutoplay.sources[0]!, { policyId: "t3", policyName: "Templates C", value: "Disabled", deployed: true }],
  };
  const { container, unmount } = await open({ entry: mixed });
  assert.equal(card(container, "Templates C").querySelectorAll("input, textarea, [role=combobox]").length, 0);
  assert.ok(card(container, "Templates A").querySelector('[role="combobox"][aria-label="Turn off Autoplay"]'));
  await unmount();
});

test("an earlier value in a setting's history can be put back into its policy's card, and is staged from there", async () => {
  const seen = (id: number, policyId: string, from: string, to: string) => ({ id, at: "2026-12-10T08:00:00Z", since: "2026-12-09T08:00:00Z", kind: "changed", policyId, policyName: policyId, from, to });
  const history = [
    seen(1, "p1", "Off", "On\nLevel: 3"),
    // Sub-settings and all: not something its text rebuilds.
    seen(2, "p2", "On\nLevel: 5", "On\nLevel: 3"),
    // A policy that no longer sets this.
    seen(3, "gone", "Off", "On"),
  ];
  const { container, asked, unmount } = await open({ history });
  await settle();
  assert.equal(buttons(container, "Set back to “Off”").length, 1, "offered once: for the policy that still sets it, with a value its text says all of");

  await click(button(container, "Set back to “Off”"));
  const workstations = card(container, "Workstations");
  await click(button(workstations, "Stage change"));
  assert.deepEqual(asked.staged.map((s) => [s.policyId, s.input.to, s.input.toStructured]), [["p1", "Off", { kind: "choice", definitionId: "mode", name: "Mode", optionId: "mode_0", label: "Off" }]]);
  await unmount();

  // Nobody signed in: nothing to stage with, nothing offered.
  const viewing = await open({ history, viewer: null });
  await settle();
  assert.equal(buttons(viewing.container, "Set back to “Off”").length, 0);
  await viewing.unmount();
});

test("a setting of an Endpoint protection profile shows each profile's value and where it is in Graph, and offers an admin no way to change it", async () => {
  const timeout: SettingIndexEntry = {
    key: "profile.windows10EndpointProtectionConfiguration.firewallIdleTimeoutForSecurityAssociationInSeconds::windows10",
    name: "Firewall idle timeout for security association in seconds",
    cspPath: "windows10EndpointProtectionConfiguration/firewallIdleTimeoutForSecurityAssociationInSeconds",
    category: "Endpoint protection",
    platform: "windows10",
    values: ["300", "600"],
    conflict: true,
    state: "Conflict",
    sources: [
      { policyId: "e1", policyName: "Endpoint A", value: "300", deployed: true },
      { policyId: "e2", policyName: "Endpoint B", value: "600", deployed: true },
    ],
    recs: [],
  };
  const { container, unmount } = await open({ entry: timeout });
  assert.match(textOf(card(container, "Endpoint A")), /300/);
  assert.match(textOf(container), /Graph property.*windows10EndpointProtectionConfiguration\/firewallIdleTimeoutForSecurityAssociationInSeconds/s);
  for (const name of ["Endpoint A", "Endpoint B"]) assert.equal(card(container, name).querySelectorAll("input, select, textarea, [role=combobox]").length, 0, `${name}: nothing to edit the value with`);
  for (const name of ["Stage change", "Remove from this policy", "Use this value", "Stage to new policy"]) assert.equal(buttons(container, name).length, 0, name);
  await unmount();
});

test("an Administrative Templates setting the scan couldn't shape shows each profile's value and its Group Policy path, and offers an admin no way to change it", async () => {
  const autoplay: SettingIndexEntry = {
    key: "admx:7e0840a0-a002-45fd-b597-2a1db22ceccb::windows10",
    name: "Turn off Autoplay",
    cspPath: "Computer Configuration > Administrative Templates > Windows Components > AutoPlay Policies",
    category: "AutoPlay Policies",
    platform: "windows10",
    values: ["Enabled\nTurn off Autoplay on: All drives", "Disabled"],
    conflict: true,
    state: "Conflict",
    sources: [
      { policyId: "t1", policyName: "Templates A", value: "Enabled\nTurn off Autoplay on: All drives", deployed: true },
      { policyId: "t2", policyName: "Templates B", value: "Disabled", deployed: true },
    ],
    recs: [],
  };
  const { container, unmount } = await open({ entry: autoplay });

  assert.match(textOf(card(container, "Templates A")), /Enabled.*Turn off Autoplay on: All drives/s);
  assert.match(textOf(card(container, "Templates B")), /Disabled/);
  assert.match(textOf(container), /Group Policy path/);
  assert.match(textOf(container), /Computer Configuration > Administrative Templates > Windows Components > AutoPlay Policies/);
  for (const name of ["Templates A", "Templates B"]) assert.equal(card(container, name).querySelectorAll("input, select, textarea").length, 0, `${name}: nothing to edit the value with`);
  for (const name of ["Stage change", "Remove from this policy", "Use this value", "Stage to new policy"]) assert.equal(buttons(container, name).length, 0, name);
  await unmount();
});

// ------------------------------------------------------------------------
// The same, in the app itself: from a click to the request, and what the
// page shows once the server has answered
// ------------------------------------------------------------------------

const report: Report = {
  scannedAt: "2026-10-15T00:00:00Z",
  flow: "delegated",
  tenant: "72ae02b4-0000-4000-8000-000000000001",
  policyCount: 2,
  legacyPolicyCount: 0,
  settingCount: 1,
  conflictCount: 0,
  belowBaselineCount: 1,
  settings: [entry],
  compliancePolicies: [],
  enrollmentConfigurations: [],
  notes: {},
  changes: {},
  baselinePacks: [],
  activeBaselinePacks: null,
  baselineReleases: {},
  definitionChanges: {},
  scansKept: 10,
  secondPerson: false,
};

interface Sent {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

/** The app with the setting's panel open, and a server that answers as `changes` says. */
async function openApp(changes: (sent: Sent) => { status: number; body: unknown }, viewer: Session = as("admin")) {
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request: Sent = { method: init?.method ?? "GET", path: String(input), ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}) };
    const answer = request.path.startsWith("/api/changes") || request.path === "/api/settings"
      ? (sent.push(request), changes(request))
      : { status: 200, body: request.path.startsWith("/api/reminders") ? { reminders: [] } : { events: [] } };
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  visit("/?page=settings&setting=" + encodeURIComponent(entry.key));
  const app = await mount(<App initialReport={report} session={viewer} />);
  await settle();
  const panel = app.container.querySelector<HTMLElement>('[role="dialog"]');
  assert.ok(panel, "the address opens the setting's panel");
  return { ...app, panel, sent };
}

test("in the app: staging sends the change for that policy, and the panel then shows it staged; reverting takes it back", async () => {
  const { container, panel, sent, unmount } = await openApp((request) =>
    request.method === "POST"
      ? { status: 200, body: { ...request.body, id: 9, reviewedBy: "", stagedBy: "me", stagedByName: "Ada Example", createdAt: "2026-10-15T09:00:00Z", updatedAt: "2026-10-15T09:00:00Z", ready: false } }
      : { status: 200, body: {} },
  );
  const workstations = card(panel, "Workstations");
  await type(levelField(workstations), "7");
  await type(reasonField(workstations), "Agreed in the review");
  await click(button(workstations, "Stage change"));
  await settle();

  assert.deepEqual(sent, [
    {
      method: "POST",
      path: "/api/changes",
      body: {
        targetKey: "mode::windows10::policy::p1",
        targetName: "Mode",
        settingKey: "mode::windows10",
        policyId: "p1",
        policyName: "Workstations",
        targetKind: "existing",
        ruleId: "manual",
        from: "On\nLevel: 3",
        to: "On\nLevel: 7",
        toStructured: on(7),
        reason: "Agreed in the review",
      },
    },
  ]);
  assert.match(textOf(card(panel, "Workstations")), /Staged · needs review/);
  assert.match(textOf(card(panel, "Workstations")), /In the tenant: On, Level: 3/);
  assert.doesNotMatch(textOf(card(panel, "Kiosks")), /Staged/);
  assert.match(textOf(container), /Change staged/);

  await click(button(card(panel, "Workstations"), "Revert"));
  await click(button(card(panel, "Workstations"), "Revert"));
  await settle();

  assert.deepEqual(sent[1], { method: "DELETE", path: "/api/changes/9" });
  assert.doesNotMatch(textOf(card(panel, "Workstations")), /Staged/);
  // Back to what the tenant has, not left offering the reverted value as a fresh edit.
  assert.equal(levelField(card(panel, "Workstations")).value, "3");
  await unmount();
});

test("in the app: a new policy is sent as one, under the name it was given", async () => {
  const { panel, sent, unmount } = await openApp((request) => ({
    status: 200,
    body: { ...request.body, id: 4, reviewedBy: "", stagedBy: "me", stagedByName: "Ada Example", createdAt: "2026-10-15T09:00:00Z", updatedAt: "2026-10-15T09:00:00Z", ready: false },
  }));
  await click(button(panel, "Stage to new policy"));
  const name = panel.querySelector('input[aria-label="New policy name"]')!;
  await type(name, "Kiosk hardening");
  await click(button(name.closest("li")!, "Stage change"));
  await settle();

  assert.equal(sent.length, 1);
  const body = sent[0].body!;
  assert.match(String(body.targetKey), /^mode::windows10::new::[a-z0-9]+$/);
  assert.deepEqual(
    { ...body, targetKey: "" },
    { targetKey: "", targetName: "Mode", settingKey: "mode::windows10", policyId: "", policyName: "Kiosk hardening", targetKind: "new", ruleId: "r1", from: "On\nLevel: 3", to: "On\nLevel: 5", toStructured: on(5), reason: "" },
  );
  // It joins the policies as a card of its own, marked as new.
  assert.match(textOf(card(panel, "Kiosk hardening")), /New policy/);
  assert.match(textOf(card(panel, "Kiosk hardening")), /Staged · needs review/);
  await unmount();
});

test("in the app: a change the server turns down is not shown as staged, and its reason is", async () => {
  const { container, panel, unmount } = await openApp(() => ({ status: 403, body: { error: "Your Intune role may not edit this policy." } }));
  const workstations = card(panel, "Workstations");
  await type(levelField(workstations), "7");
  await click(button(workstations, "Stage change"));
  await settle();

  assert.match(textOf(container), /Your Intune role may not edit this policy\./);
  assert.doesNotMatch(textOf(card(panel, "Workstations")), /Staged/);
  // What was typed is still there to try again.
  assert.equal(levelField(card(panel, "Workstations")).value, "7");
  await unmount();
});

// ------------------------------------------------------------------------
// The settings button beside "Sync now"
// ------------------------------------------------------------------------

/** The settings panels in the page — one beside "Sync now" in the sidebar, one in the narrow layout's top bar. */
/** The Changes page with one new policy ready to be created, and a server that offers these scope tags. */
async function openNewPolicy(scopeTags: { tags: Array<{ id: string; name: string }>; preselected: string[] }) {
  const pushed: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const answer = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    if (path === "/api/scope-tags") return answer(scopeTags);
    if (path.endsWith("/push")) {
      pushed.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return answer({ closed: ["mode::windows10::new::k1"], created: true, policyName: "Kiosk hardening" });
    }
    return answer(path.startsWith("/api/reminders") ? { reminders: [] } : { events: [] });
  }) as typeof fetch;
  const change = staged({ id: 4, targetKey: "mode::windows10::new::k1", policyId: "", policyName: "Kiosk hardening", targetKind: "new", reviewedBy: "Grace Example", ready: true });
  visit("/?page=changes");
  const app = await mount(<App initialReport={{ ...report, changes: { [change.targetKey]: change } }} session={as("admin")} />);
  await settle();
  const tags = () => app.container.querySelector<HTMLElement>('[role="group"][aria-label="Scope tags"]');
  const create = async () => {
    await click(button(app.container, "Create policy in tenant"));
    await click(button(app.container, "Create"));
    await settle();
  };
  return { ...app, pushed, tags, create };
}

test("in the app: a new policy is created with the scope tags chosen for it, starting from the ones offered as the person's own", async () => {
  const { pushed, tags, create, unmount } = await openNewPolicy({ tags: [{ id: "7", name: "Berlin" }, { id: "8", name: "Munich" }], preselected: ["7"] });
  const pressed = () => [...tags()!.querySelectorAll("button")].map((b) => `${b.textContent}:${b.getAttribute("aria-pressed")}`);
  assert.deepEqual(pressed(), ["Berlin:true", "Munich:false"]);

  await click(button(tags()!, "Munich"));
  assert.deepEqual(pressed(), ["Berlin:true", "Munich:true"]);
  await click(button(tags()!, "Berlin"));
  await create();
  // With the change as this page shows it, so the server can tell one edited since.
  assert.deepEqual(pushed, [{ scopeTagIds: ["8"], seen: { 4: "2026-10-14T10:00:00Z" } }]);
  await unmount();
});

test("in the app: where there are no scope tags to choose, a new policy shows no such choice and is created as before", async () => {
  const { pushed, tags, create, unmount } = await openNewPolicy({ tags: [], preselected: [] });
  assert.equal(tags(), null);
  await create();
  assert.deepEqual(pushed, [{ seen: { 4: "2026-10-14T10:00:00Z" } }]);
  await unmount();
});

const settingsPanels = () => [...document.querySelectorAll<HTMLElement>('[role="group"][aria-label="Settings"]')];

test("in the app: an admin chooses how many scans are kept, and the choice is sent and shown", async () => {
  const { container, sent, unmount } = await openApp((request) => ({ status: 200, body: { scansKept: request.body?.scansKept } }));
  const openers = buttons(container, "Settings");
  assert.equal(openers.length, 2, "beside Sync now, and in the top bar of the narrow layout");
  await click(openers[0]);

  const panel = settingsPanels().find((p) => p.getAttribute("aria-hidden") === "false")!;
  const chosen = () => [...panel.querySelectorAll('[role="radio"]')].filter((r) => r.getAttribute("aria-checked") === "true").map(textOf);
  assert.deepEqual([...panel.querySelectorAll('[role="radio"]')].map(textOf), ["5", "10", "30", "All"]);
  assert.deepEqual(chosen(), ["10"]);
  assert.match(textOf(panel), /Older scans are deleted at the next scan\. Change history is retained\./);

  await click(button(panel, "30"));
  await settle();
  assert.deepEqual(sent, [{ method: "PUT", path: "/api/settings", body: { scansKept: 30 } }]);
  assert.deepEqual(chosen(), ["30"]);

  await click(button(panel, "All"));
  await settle();
  assert.deepEqual(sent[1].body, { scansKept: 0 });
  assert.match(textOf(panel), /No scans are deleted\. Change history is retained\./);
  await unmount();
});

test("in the app: a choice the server turns down stays as it was, and its reason is shown", async () => {
  const { container, unmount } = await openApp(() => ({ status: 403, body: { error: "Only an Intune or Global Administrator can change how many scans are kept." } }));
  await click(buttons(container, "Settings")[0]);
  const panel = settingsPanels().find((p) => p.getAttribute("aria-hidden") === "false")!;
  await click(button(panel, "5"));
  await settle();

  assert.equal(panel.querySelector('[role="radio"][aria-checked="true"]')?.textContent, "10");
  assert.match(textOf(container), /Only an Intune or Global Administrator can change how many scans are kept\./);
  await unmount();
});

test("in the app: someone who isn't an admin has no settings button", async () => {
  const { container, unmount } = await openApp(() => ({ status: 200, body: {} }), as("member"));
  assert.equal(buttons(container, "Settings").length, 0);
  assert.equal(buttons(container, "Sync now").length, 1);
  await unmount();
});

// ------------------------------------------------------------------------
// The "Not read" card above the sync status
// ------------------------------------------------------------------------

test("in the app: what the scan didn't read is a card that can be put away, and stays away until it says something else", async () => {
  const unread = (administrativeTemplates: number): Report => ({ ...report, notScanned: { administrativeTemplates, otherProfiles: 21 } });
  const show = async (shown: Report) => {
    globalThis.fetch = (async () => new Response("[]", { headers: { "Content-Type": "application/json" } })) as typeof fetch;
    visit("/");
    const app = await mount(<App initialReport={shown} session={as("admin")} />);
    await settle();
    return app;
  };
  window.localStorage.clear();

  const first = await show(unread(6));
  const cardOf = (within: Element) => within.querySelector<HTMLElement>('[role="note"]');
  assert.equal(textOf(cardOf(first.container)!), "Not read6 Administrative Templates profiles and 21 device configuration profiles of other types");
  await click(button(cardOf(first.container)!, "Dismiss"));
  // It folds shut first, and is taken out once that is done.
  assert.ok(cardOf(first.container), "still there while it closes");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 260));
  });
  assert.equal(cardOf(first.container), null);
  await first.unmount();

  // Loaded again, with the same things unread: still put away.
  const again = await show(unread(6));
  assert.equal(cardOf(again.container), null);
  await again.unmount();

  // A scan that leaves something else unread brings it back.
  const changed = await show(unread(7));
  assert.match(textOf(cardOf(changed.container)!), /7 Administrative Templates profiles/);
  await changed.unmount();

  // Nothing unread: no card at all.
  const none = await show(report);
  assert.equal(cardOf(none.container), null);
  await none.unmount();
});
