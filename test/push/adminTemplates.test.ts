import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { definitionValue } from "../../src/push/adminTemplates.js";
import { pushNewPolicy, pushToExistingPolicy, PushRefused } from "../../src/push/index.js";
import { readProfileSettings } from "../../src/scan/adminTemplates.js";
import type { SettingValueNode } from "../../src/scan/types.js";

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});
const json = (body: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const P = "#microsoft.graph.groupPolicyPresentation";
const AUTOPLAY = "7e0840a0-a002-45fd-b597-2a1db22ceccb";
const ID = `admx:${AUTOPLAY}`;
const DROPDOWN = { "@odata.type": `${P}DropdownList`, id: "p-on", label: "Turn off Autoplay on:", required: true, items: [{ displayName: "CD-ROM and removable media drives", value: "181" }, { displayName: "All drives", value: "255" }] };
const BIND = `https://graph.microsoft.com/beta/deviceManagement/groupPolicyDefinitions('${AUTOPLAY}')`;

/** A profile holding Turn off Autoplay = Enabled, All drives, and one other setting; records what is written. */
function profile(): Array<{ path: string; body: Record<string, unknown> }> {
  const written: Array<{ path: string; body: Record<string, unknown> }> = [];
  global.fetch = (async (url: string | URL, init?: RequestInit) => {
    const path = decodeURIComponent(String(url)).split("/deviceManagement/")[1]!;
    if (init?.method === "POST") {
      written.push({ path, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return json(null, 204);
    }
    if (path.startsWith("groupPolicyConfigurations/gone/")) return json({ error: { code: "ResourceNotFound", message: "Not found" } }, 404);
    if (/^groupPolicyConfigurations\/t1\/definitionValues\?/.test(path)) {
      return json({ value: [{ id: "v-other", enabled: false, definition: { id: "other", displayName: "Other", classType: "machine" } }, { id: "v-autoplay", enabled: true, definition: { id: AUTOPLAY, displayName: "Turn off Autoplay", classType: "machine" } }] });
    }
    if (path.includes("/definitionValues/v-autoplay/presentationValues")) return json({ value: [{ id: "held-1", value: "255", presentation: DROPDOWN }] });
    if (path === `groupPolicyDefinitions/${AUTOPLAY}/presentations`) return json({ value: [DROPDOWN] });
    if (path === "groupPolicyDefinitions/other/presentations") return json({ value: [] });
    if (path.startsWith("groupPolicyDefinitions/")) return json({ id: path.split(/[/?]/)[1], categoryPath: "\\Windows Components\\AutoPlay Policies" });
    return json({ error: { message: `unexpected ${path}` } }, 404);
  }) as typeof fetch;
  return written;
}

const enabled = (value: string, label: string): SettingValueNode => ({
  kind: "choice",
  definitionId: ID,
  name: "Turn off Autoplay",
  optionId: `${ID}#enabled`,
  label: "Enabled",
  children: [{ kind: "choice", definitionId: `${ID}:p-on`, name: "Turn off Autoplay on", optionId: `${ID}:p-on#${value}`, label }],
});
const disabled: SettingValueNode = { kind: "choice", definitionId: ID, name: "Turn off Autoplay", optionId: `${ID}#disabled`, label: "Disabled" };
const FROM = "Enabled\nTurn off Autoplay on: All drives";

test("admin templates push: the setting's entry is changed in place, in one call that names nothing else in the profile", async () => {
  const written = profile();
  await pushToExistingPolicy("token", { policyId: "t1", definitionId: ID, node: enabled("181", "CD-ROM and removable media drives"), from: FROM });

  assert.equal(written.length, 1);
  assert.equal(written[0]!.path, "groupPolicyConfigurations/t1/updateDefinitionValues");
  assert.deepEqual(written[0]!.body, {
    added: [],
    updated: [
      {
        id: "v-autoplay",
        enabled: true,
        "definition@odata.bind": BIND,
        // The value the entry already holds for this option, by its id: Graph refuses a second one beside it.
        presentationValues: [{ "@odata.type": "#microsoft.graph.groupPolicyPresentationValueText", id: "held-1", value: "181", "presentation@odata.bind": `${BIND}/presentations('p-on')` }],
      },
    ],
    deletedIds: [],
  });
});

test("admin templates push: Disabled is written without options; a removal only takes the entry out", async () => {
  const written = profile();
  await pushToExistingPolicy("token", { policyId: "t1", definitionId: ID, node: disabled, from: FROM });
  assert.deepEqual(written[0]!.body, { added: [], updated: [{ id: "v-autoplay", enabled: false, "definition@odata.bind": BIND, presentationValues: [] }], deletedIds: [] });

  await pushToExistingPolicy("token", { policyId: "t1", definitionId: ID, node: disabled, from: FROM, remove: true });
  assert.deepEqual(written[1]!.body, { added: [], updated: [], deletedIds: ["v-autoplay"] });
});

test("admin templates push: what a scan would show now is what the staged change is held against, and nothing is written when it differs", async () => {
  const written = profile();
  const refused = (says: RegExp) => (err: unknown) => err instanceof PushRefused && says.test(err.message);
  // The reader a scan uses and the push uses are one: this is the "from" a change staged now would carry.
  assert.equal((await readProfileSettings("token", "t1")).find((s) => s.definitionId === AUTOPLAY)!.setting.value, FROM);

  await assert.rejects(pushToExistingPolicy("token", { policyId: "t1", definitionId: ID, node: disabled, from: "Disabled" }), refused(/no longer what it was.*it is now "Enabled\nTurn off Autoplay on: All drives"/s));
  await assert.rejects(pushToExistingPolicy("token", { policyId: "t1", definitionId: "admx:not-in-this-profile", node: disabled, from: "Disabled" }), refused(/no longer sets/));
  await assert.rejects(pushToExistingPolicy("token", { policyId: "gone", definitionId: ID, node: disabled, from: FROM }), refused(/profile no longer exists/));
  assert.equal(written.length, 0);
});

test("admin templates push: a value the definition doesn't allow is refused before anything is written", async () => {
  const written = profile();
  const refused = (says: RegExp) => (err: unknown) => err instanceof PushRefused && says.test(err.message);
  const push = (node: SettingValueNode) => pushToExistingPolicy("token", { policyId: "t1", definitionId: ID, node, from: FROM });

  // Enabled without the option it can't do without.
  await assert.rejects(push({ ...enabled("255", "All drives"), children: [] } as SettingValueNode), refused(/can't be enabled without "Turn off Autoplay on"/));
  // A choice that isn't one of the drop-down's.
  await assert.rejects(push(enabled("999", "Everything")), refused(/isn't one that option takes/));
  // An option of some other definition.
  await assert.rejects(push({ ...enabled("255", "All drives"), children: [{ kind: "simple", definitionId: `${ID}:p-elsewhere`, name: "Elsewhere", value: 1 }, ...(enabled("255", "All drives") as { children: SettingValueNode[] }).children] } as SettingValueNode), refused(/no longer an option/));
  // Neither Enabled nor Disabled.
  await assert.rejects(push({ kind: "simple", definitionId: ID, name: "Turn off Autoplay", value: "On" }), refused(/Enabled or Disabled/));
  assert.equal(written.length, 0);
});

test("admin templates push: each kind of option is sent as the type Graph holds it in, and a number within its range", () => {
  const presentations = [
    { "@odata.type": `${P}CheckBox`, id: "p1", label: "Install during maintenance" },
    { "@odata.type": `${P}DecimalTextBox`, id: "p2", label: "Seconds:", minValue: 0, maxValue: 600 },
    { "@odata.type": `${P}TextBox`, id: "p3", label: "Server:" },
    { "@odata.type": `${P}MultiTextBox`, id: "p4", label: "Sites" },
    { "@odata.type": `${P}ListBox`, id: "p5", label: "Extensions", explicitValue: false },
    { "@odata.type": `${P}LongDecimalTextBox`, id: "p6", label: "Bytes" },
    { "@odata.type": `${P}Text`, id: "p7", label: "A line of text" },
  ];
  const node = (children: SettingValueNode[]): SettingValueNode => ({ kind: "choice", definitionId: "admx:d", name: "D", optionId: "admx:d#enabled", label: "Enabled", children });
  const sent = definitionValue(
    "d",
    node([
      { kind: "choice", definitionId: "admx:d:p1", name: "Install during maintenance", optionId: "admx:d:p1#true", label: "Yes" },
      { kind: "simple", definitionId: "admx:d:p2", name: "Seconds", value: 300 },
      { kind: "simple", definitionId: "admx:d:p3", name: "Server", value: "wsus.example" },
      { kind: "simpleCollection", definitionId: "admx:d:p4", name: "Sites", items: ["a", "b"] },
      { kind: "simpleCollection", definitionId: "admx:d:p5", name: "Extensions", items: ["abc"] },
      { kind: "simple", definitionId: "admx:d:p6", name: "Bytes", value: 5000000000 },
    ]),
    presentations,
  ).presentationValues as Array<Record<string, unknown>>;
  assert.deepEqual(
    sent.map((v) => [String(v["@odata.type"]).replace("#microsoft.graph.groupPolicyPresentationValue", ""), v.value ?? v.values]),
    [["Boolean", true], ["Decimal", 300], ["Text", "wsus.example"], ["MultiText", ["a", "b"]], ["List", [{ name: "abc", value: "abc" }]], ["LongDecimal", 5000000000]],
  );
  assert.throws(() => definitionValue("d", node([{ kind: "simple", definitionId: "admx:d:p2", name: "Seconds", value: 601 }]), presentations), (err: unknown) => err instanceof PushRefused && /600 or less/.test(err.message));
  assert.throws(() => definitionValue("d", node([{ kind: "simple", definitionId: "admx:d:p2", name: "Seconds", value: "soon" }]), presentations), PushRefused);
});

test("admin templates push: a new profile isn't created from here", async () => {
  const written = profile();
  await assert.rejects(pushNewPolicy("token", { name: "New templates", platform: "windows10", settings: [{ definitionId: ID, node: disabled }] }), (err: unknown) => err instanceof PushRefused && /can't be created from here/.test(err.message));
  assert.equal(written.length, 0);
});
