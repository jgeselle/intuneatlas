import assert from "node:assert/strict";
import { test } from "node:test";
import { pushNewPolicy, pushToExistingPolicy, PushRefused, policyPlatform, policyTechnology } from "../../src/push/index.js";
import { complianceActionsSetting, complianceSettingsOf, tenantComplianceSettingsOf } from "../../src/scan/complianceSettings.js";
import { withCatalog } from "../catalog.js";

const T = "#microsoft.graph.deviceManagementConfiguration";
const respond = (status: number, body: unknown) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

/** A tenant just big enough: answers reads from `reads`, records every write, accepts them all. */
function fakeGraph(t: { after: (fn: () => void) => void }, reads: Record<string, unknown>): Call[] {
  const original = global.fetch;
  t.after(() => {
    global.fetch = original;
  });
  const calls: Call[] = [];
  const listed = (catalog: string) => Object.keys(reads).filter((key) => key.startsWith(`/deviceManagement/${catalog}/`)).map((key) => key.split("/").pop()!);
  global.fetch = withCatalog((async (input: string | URL, init?: RequestInit) => {
    const path = decodeURIComponent(String(input)).replace("https://graph.microsoft.com/beta", "");
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      calls.push({ method, path, body: JSON.parse(String(init?.body)) });
      return method === "POST" ? respond(201, { id: "new-policy-id" }) : respond(204, null);
    }
    const match = Object.keys(reads).find((key) => path.startsWith(key));
    return match ? respond(200, reads[match]) : respond(404, { error: { message: `unexpected ${path}` } });
  }) as typeof fetch, { configurationSettings: listed("configurationSettings"), complianceSettings: listed("complianceSettings") });
  return calls;
}

const definition = (id: string, extra: object) => ({ id, displayName: id, baseUri: "./x", offsetUri: `/${id}`, categoryId: "cat", ...extra });
const DEFINITIONS = {
  "/deviceManagement/configurationCategories/cat": { id: "cat", displayName: "Category" },
  "/deviceManagement/configurationSettings/push_defer": definition("push_defer", {
    "@odata.type": `${T}SimpleSettingDefinition`,
    valueDefinition: { "@odata.type": `${T}IntegerSettingValueDefinition` },
    applicability: { platform: "windows10", technologies: "mdm" },
  }),
  "/deviceManagement/configurationSettings/push_camera": definition("push_camera", {
    "@odata.type": `${T}ChoiceSettingDefinition`,
    options: [
      { itemId: "push_camera_0", displayName: "Not allowed." },
      { itemId: "push_camera_1", displayName: "Allowed." },
    ],
  }),
};
const camera = { "@odata.type": `${T}ChoiceSettingInstance`, settingDefinitionId: "push_camera", settingInstanceTemplateReference: null, choiceSettingValue: { "@odata.type": `${T}ChoiceSettingValue`, value: "push_camera_0", children: [] } };
const defer = { "@odata.type": `${T}SimpleSettingInstance`, settingDefinitionId: "push_defer", simpleSettingValue: { "@odata.type": `${T}IntegerSettingValue`, value: 14 } };
const catalogPolicy = () => ({
  "/deviceManagement/configurationPolicies/p1/settings": { value: [{ id: "0", settingInstance: camera }, { id: "1", settingInstance: defer }] },
  "/deviceManagement/configurationPolicies/p1": { id: "p1", name: "Update ring", description: "Pilot", platforms: "windows10", technologies: "mdm", roleScopeTagIds: ["0", "7"], templateReference: { templateId: "" } },
});
const deferTo = (value: number) => ({ kind: "simple" as const, definitionId: "push_defer", name: "Defer", value });

test("push: a Settings Catalog policy is sent back whole, every other setting exactly as it was read", async (t) => {
  const calls = fakeGraph(t, { ...catalogPolicy(), ...DEFINITIONS });

  await pushToExistingPolicy("token", { policyId: "p1", definitionId: "push_defer", from: "14", node: deferTo(7) });

  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].method, calls[0].path], ["PUT", "/deviceManagement/configurationPolicies/p1"]);
  assert.deepEqual(calls[0].body, {
    name: "Update ring",
    description: "Pilot",
    platforms: "windows10",
    technologies: "mdm",
    roleScopeTagIds: ["0", "7"],
    templateReference: { templateId: "" },
    settings: [
      { "@odata.type": `${T}Setting`, settingInstance: camera },
      { "@odata.type": `${T}Setting`, settingInstance: { ...defer, simpleSettingValue: { "@odata.type": `${T}IntegerSettingValue`, value: 7 } } },
    ],
  });
});

test("push: refused — and nothing written — when the tenant no longer holds what the change was staged from", async (t) => {
  const calls = fakeGraph(t, { ...catalogPolicy(), ...DEFINITIONS });

  // Staged when the value was 30; someone has since made it 14.
  await assert.rejects(pushToExistingPolicy("token", { policyId: "p1", definitionId: "push_defer", from: "30", node: deferTo(7) }), (err: Error) => err instanceof PushRefused && /it was "30", it is now "14"/.test(err.message));
  // The policy stopped setting it altogether.
  await assert.rejects(pushToExistingPolicy("token", { policyId: "p1", definitionId: "push_gone", from: "1", node: { kind: "simple", definitionId: "push_gone", name: "Gone", value: 2 } }), PushRefused);
  // The policy itself is gone, or was never a Settings Catalog policy (a legacy profile).
  await assert.rejects(pushToExistingPolicy("token", { policyId: "nope", definitionId: "push_defer", from: "14", node: deferTo(7) }), PushRefused);
  assert.deepEqual(calls, []);
});

test("push: in a policy created from a template the changed setting gets its template references back", async (t) => {
  const TEMPLATE = "804339ad-1553-4478-a742-138fb5807418_1";
  // As a live tenant returns them: the stored instance names its slots, and so does the template.
  const stored = {
    ...defer,
    settingInstanceTemplateReference: { settingInstanceTemplateId: "slot-defer" },
    simpleSettingValue: { ...defer.simpleSettingValue, settingValueTemplateReference: { settingValueTemplateId: "value-defer", useTemplateDefault: false } },
  };
  const reads = {
    "/deviceManagement/configurationPolicies/p1/settings": { value: [{ id: "0", settingInstance: camera }, { id: "1", settingInstance: stored }] },
    "/deviceManagement/configurationPolicies/p1": { id: "p1", name: "Antivirus", description: "", platforms: "windows10", technologies: "mdm,microsoftSense", templateReference: { templateId: TEMPLATE, templateFamily: "endpointSecurityAntivirus" } },
    [`/deviceManagement/configurationPolicyTemplates/${TEMPLATE}/settingTemplates`]: {
      value: [{ settingInstanceTemplate: { settingInstanceTemplateId: "slot-defer", settingDefinitionId: "push_defer", simpleSettingValueTemplate: { settingValueTemplateId: "value-defer" } } }],
    },
    ...DEFINITIONS,
  };
  const calls = fakeGraph(t, reads);

  await pushToExistingPolicy("token", { policyId: "p1", definitionId: "push_defer", from: "14", node: deferTo(7) });

  const body = calls[0].body as { templateReference: unknown; technologies: string; settings: Array<{ settingInstance: Record<string, unknown> }> };
  assert.deepEqual(body.templateReference, { templateId: TEMPLATE });
  assert.equal(body.technologies, "mdm,microsoftSense");
  assert.deepEqual(body.settings[1].settingInstance, {
    "@odata.type": `${T}SimpleSettingInstance`,
    settingDefinitionId: "push_defer",
    settingInstanceTemplateReference: { settingInstanceTemplateId: "slot-defer" },
    simpleSettingValue: { "@odata.type": `${T}IntegerSettingValue`, value: 7, settingValueTemplateReference: { settingValueTemplateId: "value-defer" } },
  });

  // A template that can no longer be read (retired): what the stored instance names is enough.
  calls.length = 0;
  delete (reads as Record<string, unknown>)[`/deviceManagement/configurationPolicyTemplates/${TEMPLATE}/settingTemplates`];
  await pushToExistingPolicy("token", { policyId: "p1", definitionId: "push_defer", from: "14", node: deferTo(3) });
  const again = (calls[0].body as typeof body).settings[1].settingInstance;
  assert.deepEqual(again.settingInstanceTemplateReference, { settingInstanceTemplateId: "slot-defer" });
  assert.deepEqual((again.simpleSettingValue as Record<string, unknown>).settingValueTemplateReference, { settingValueTemplateId: "value-defer" });
});

test("push: a typed compliance policy gets only the one property", async (t) => {
  const WINDOWS = "#microsoft.graph.windows10CompliancePolicy";
  const calls = fakeGraph(t, { "/deviceManagement/deviceCompliancePolicies/c1": { "@odata.type": WINDOWS, id: "c1", displayName: "Compliance", passwordMinimumLength: 8, bitLockerEnabled: true } });
  const node = (n: number) => complianceSettingsOf({ "@odata.type": WINDOWS, passwordMinimumLength: n })[0].structured!;
  const LEN = "compliance.windows10.passwordMinimumLength";

  await pushToExistingPolicy("token", { policyId: "c1", definitionId: LEN, from: "8", node: node(14) });
  assert.deepEqual(calls, [{ method: "PATCH", path: "/deviceManagement/deviceCompliancePolicies/c1", body: { "@odata.type": WINDOWS, passwordMinimumLength: 14 } }]);

  calls.length = 0;
  await assert.rejects(pushToExistingPolicy("token", { policyId: "c1", definitionId: LEN, from: "12", node: node(14) }), PushRefused);
  assert.deepEqual(calls, []);
});

test("push: a tenant-wide compliance setting gets only the one field", async (t) => {
  const calls = fakeGraph(t, { "/deviceManagement/settings": { secureByDefault: false, enhancedJailBreak: false, deviceComplianceCheckinThresholdDays: 0, enableLogCollection: true } });
  const [secure] = tenantComplianceSettingsOf({ secureByDefault: true, enhancedJailBreak: false });

  await pushToExistingPolicy("token", { policyId: "tenant-compliance-settings", definitionId: secure.settingDefinitionId, from: "Compliant", node: secure.structured! });

  assert.deepEqual(calls, [{ method: "PATCH", path: "/deviceManagement", body: { settings: { secureByDefault: true } } }]);
});

test("push: a new Settings Catalog policy is created from its settings, for the platform their definition names", async (t) => {
  const calls = fakeGraph(t, DEFINITIONS);

  const { policyId } = await pushNewPolicy("token", {
    name: "Baseline – Updates",
    platform: "windows10",
    settings: [
      { definitionId: "push_defer", node: deferTo(7) },
      { definitionId: "push_camera", node: { kind: "choice", definitionId: "push_camera", name: "Camera", optionId: "push_camera_1", label: "Allowed." } },
    ],
  });

  assert.equal(policyId, "new-policy-id");
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].method, calls[0].path], ["POST", "/deviceManagement/configurationPolicies"]);
  const body = calls[0].body!;
  assert.deepEqual([body.name, body.platforms, body.technologies], ["Baseline – Updates", "windows10", "mdm"]);
  assert.deepEqual((body.settings as Array<{ settingInstance: { settingDefinitionId: string } }>).map((s) => s.settingInstance.settingDefinitionId), ["push_defer", "push_camera"]);
  // Nothing in what is sent assigns it to anyone.
  assert.equal("assignments" in body, false);
});

test("push: a new policy carries the scope tags chosen for it, and none when none were — Intune then gives it Default", async (t) => {
  const calls = fakeGraph(t, DEFINITIONS);
  const settings = [{ definitionId: "push_defer", node: deferTo(7) }];

  await pushNewPolicy("token", { name: "Berlin updates", platform: "windows10", settings, scopeTagIds: ["7", "8"] });
  await pushNewPolicy("token", { name: "Updates", platform: "windows10", settings });
  await pushNewPolicy("token", { name: "Updates", platform: "windows10", settings, scopeTagIds: [] });

  assert.deepEqual(calls[0].body!.roleScopeTagIds, ["7", "8"]);
  assert.equal("roleScopeTagIds" in calls[1].body!, false);
  assert.equal("roleScopeTagIds" in calls[2].body!, false);
});

test("push: a new policy takes one technology and one platform from a definition that lists several", () => {
  // What Graph's definitions carry, and what it accepts on a policy (confirmed live; the first is refused as it stands).
  assert.equal(policyTechnology("mdm,configManager,microsoftSense"), "mdm");
  assert.equal(policyTechnology("mdm,appleRemoteManagement"), "mdm");
  assert.equal(policyTechnology("mdm"), "mdm");
  assert.equal(policyTechnology(undefined), "mdm");
  // Nothing to choose where Intune's own delivery isn't offered.
  assert.equal(policyTechnology("android"), "android");
  assert.equal(policyTechnology("linuxMdm"), "linuxMdm");
  assert.equal(policyTechnology("appleRemoteManagement"), "appleRemoteManagement");

  assert.equal(policyPlatform("windows10", "windows10"), "windows10");
  assert.equal(policyPlatform("iOS,macOS", "macOS"), "macOS");
  assert.equal(policyPlatform("iOS,macOS,visionOS", "ios"), "iOS");
  assert.equal(policyPlatform("linux", "windows10"), "linux", "a definition for one platform is taken at its word");
  assert.equal(policyPlatform(undefined, "windows10"), "windows10");
});

test("push: a new compliance policy is one type, with the action Intune requires of every compliance policy", async (t) => {
  const calls = fakeGraph(t, {});
  const settings = (policy: Record<string, unknown>) => complianceSettingsOf(policy).map((s) => ({ definitionId: s.settingDefinitionId, node: s.structured! }));
  const windows = settings({ "@odata.type": "#microsoft.graph.windows10CompliancePolicy", bitLockerEnabled: true, passwordMinimumLength: 12 });

  await pushNewPolicy("token", { name: "Baseline – Compliance", platform: "windows10", settings: windows });

  assert.deepEqual(calls, [
    {
      method: "POST",
      path: "/deviceManagement/deviceCompliancePolicies",
      body: {
        "@odata.type": "#microsoft.graph.windows10CompliancePolicy",
        displayName: "Baseline – Compliance",
        bitLockerEnabled: true,
        passwordMinimumLength: 12,
        scheduledActionsForRule: [{ ruleName: "PasswordRequired", scheduledActionConfigurations: [{ actionType: "block", gracePeriodHours: 0, notificationTemplateId: "", notificationMessageCCList: [] }] }],
      },
    },
  ]);

  calls.length = 0;
  const ios = settings({ "@odata.type": "#microsoft.graph.iosCompliancePolicy", passcodeRequired: true });
  await assert.rejects(pushNewPolicy("token", { name: "Mixed platforms", platform: "windows10", settings: [...windows, ...ios] }), (err: Error) => err instanceof PushRefused && /more than one platform/.test(err.message));
  await assert.rejects(pushNewPolicy("token", { name: "Mixed kinds", platform: "windows10", settings: [...windows, { definitionId: "push_defer", node: deferTo(7) }] }), (err: Error) => err instanceof PushRefused && /mixes/.test(err.message));
  await assert.rejects(pushNewPolicy("token", { name: "Empty", platform: "windows10", settings: [] }), PushRefused);
  assert.deepEqual(calls, []);
});

// ---- actions for noncompliance

const NONE = "00000000-0000-0000-0000-000000000000";
const TEMPLATES = { "/deviceManagement/notificationMessageTemplates": { value: [{ id: "tpl-1", displayName: "Fix your device" }] } };
/** The actions as the tool shows them, built the way a scan builds them. */
const actions = (type: string, items: Array<[action: string, hours: number, template?: string]>) =>
  complianceActionsSetting(type, [{ scheduledActionConfigurations: items.map(([actionType, gracePeriodHours, name]) => ({ actionType, gracePeriodHours, ...(name ? { notificationTemplateName: name } : {}) })) }])!;

test("push: actions for noncompliance are written as the whole list, each notification keeping its template and who is copied", async (t) => {
  const stored = [
    { actionType: "block", gracePeriodHours: 0, notificationTemplateId: NONE, notificationMessageCCList: [] },
    { actionType: "notification", gracePeriodHours: 24, notificationTemplateId: "tpl-1", notificationMessageCCList: ["group-1"] },
  ];
  const calls = fakeGraph(t, { "/deviceManagement/deviceCompliancePolicies/c1": { id: "c1", scheduledActionsForRule: [{ ruleName: "PasswordRequired", scheduledActionConfigurations: stored }] }, ...TEMPLATES });
  const ACT = "compliance.windows10.scheduledActionsForRule";
  const before = actions("windows10", [["block", 0], ["notification", 24, "Fix your device"]]);
  const after = actions("windows10", [["block", 0], ["notification", 72, "Fix your device"], ["retire", 720]]);

  await pushToExistingPolicy("token", { policyId: "c1", definitionId: ACT, from: before.value, node: after.structured! });

  assert.deepEqual(calls, [
    {
      method: "POST",
      path: "/deviceManagement/deviceCompliancePolicies/c1/scheduleActionsForRules",
      body: {
        deviceComplianceScheduledActionForRules: [
          {
            ruleName: "PasswordRequired",
            scheduledActionConfigurations: [
              { actionType: "block", gracePeriodHours: 0, notificationTemplateId: "", notificationMessageCCList: [] },
              // The template's id and the copied group come from what the tenant holds — the value shows neither.
              { actionType: "notification", gracePeriodHours: 72, notificationTemplateId: "tpl-1", notificationMessageCCList: ["group-1"] },
              { actionType: "retire", gracePeriodHours: 720, notificationTemplateId: "", notificationMessageCCList: [] },
            ],
          },
        ],
      },
    },
  ]);

  calls.length = 0;
  // A template named in the value that the tenant doesn't have; and actions staged from a list the tenant no longer has.
  await assert.rejects(pushToExistingPolicy("token", { policyId: "c1", definitionId: ACT, from: before.value, node: actions("windows10", [["block", 0], ["notification", 24, "Gone"]]).structured! }), (err: Error) => err instanceof PushRefused && /no notification template named "Gone"/.test(err.message));
  await assert.rejects(pushToExistingPolicy("token", { policyId: "c1", definitionId: ACT, from: after.value, node: before.structured! }), PushRefused);
  assert.deepEqual(calls, []);
});

test("push: without sight of the tenant's notification templates, actions that use one aren't touched", async (t) => {
  const stored = [{ actionType: "notification", gracePeriodHours: 24, notificationTemplateId: "tpl-1", notificationMessageCCList: [] }];
  // No template list to read (403 becomes "unavailable"): the value shows the action without a name.
  const calls = fakeGraph(t, { "/deviceManagement/deviceCompliancePolicies/c1": { id: "c1", scheduledActionsForRule: [{ scheduledActionConfigurations: stored }] } });
  const shown = actions("windows10", [["notification", 24]]);
  await assert.rejects(pushToExistingPolicy("token", { policyId: "c1", definitionId: "compliance.windows10.scheduledActionsForRule", from: shown.value, node: actions("windows10", [["notification", 48]]).structured! }), (err: Error) => err instanceof PushRefused && /would lose which one/.test(err.message));
  assert.deepEqual(calls, []);
});

test("push: a Linux compliance policy's actions go through that kind's own routes", async (t) => {
  const calls = fakeGraph(t, { "/deviceManagement/compliancePolicies/lx1/scheduledActionsForRule": { value: [{ id: "lx1", scheduledActionConfigurations: [{ actionType: "block", gracePeriodHours: 0, notificationTemplateId: NONE }] }] }, ...TEMPLATES });
  await pushToExistingPolicy("token", { policyId: "lx1", definitionId: "compliance.linux.scheduledActionsForRule", from: actions("linux", [["block", 0]]).value, node: actions("linux", [["block", 12]]).structured! });
  assert.deepEqual(calls, [
    { method: "POST", path: "/deviceManagement/compliancePolicies/lx1/setScheduledActions", body: { scheduledActions: [{ ruleName: "PasswordRequired", scheduledActionConfigurations: [{ actionType: "block", gracePeriodHours: 12, notificationTemplateId: "", notificationMessageCCList: [] }] }] } },
  ]);
});

test("push: a new compliance policy takes staged actions in place of the default one", async (t) => {
  const calls = fakeGraph(t, TEMPLATES);
  const [bitLocker] = complianceSettingsOf({ "@odata.type": "#microsoft.graph.windows10CompliancePolicy", bitLockerEnabled: true });
  const staged = actions("windows10", [["block", 24], ["notification", 0, "Fix your device"]]);
  await pushNewPolicy("token", { name: "New", platform: "windows10", settings: [{ definitionId: bitLocker.settingDefinitionId, node: bitLocker.structured! }, { definitionId: staged.settingDefinitionId, node: staged.structured! }] });
  const body = calls[0].body!;
  assert.equal(body.bitLockerEnabled, true);
  assert.deepEqual((body.scheduledActionsForRule as Array<{ scheduledActionConfigurations: Array<Record<string, unknown>> }>)[0].scheduledActionConfigurations.map((a) => [a.actionType, a.gracePeriodHours, a.notificationTemplateId]), [
    ["notification", 0, "tpl-1"],
    ["block", 24, ""],
  ]);
});

// ---- legacy device configuration profiles

test("push: a legacy Device Restrictions switch can only be taken out — back to Not configured; there's no Allow to set it to", async (t) => {
  const GENERAL = "#microsoft.graph.windows10GeneralConfiguration";
  const CAMERA = "device_vendor_msft_policy_config_camera_allowcamera";
  const node = (label: string) => ({ kind: "choice" as const, definitionId: CAMERA, name: "Allow Camera", optionId: label === "Allowed." ? `${CAMERA}_1` : `${CAMERA}_0`, label });
  // No Settings Catalog policy by that id (404) — a legacy profile has it.
  const calls = fakeGraph(t, { "/deviceManagement/deviceConfigurations/l1": { "@odata.type": GENERAL, id: "l1", displayName: "Device Restrictions", cameraBlocked: true, bluetoothBlocked: true } });

  await pushToExistingPolicy("token", { policyId: "l1", definitionId: CAMERA, from: "Not allowed.", node: node("Not allowed."), remove: true });
  assert.deepEqual(calls, [{ method: "PATCH", path: "/deviceManagement/deviceConfigurations/l1", body: { "@odata.type": GENERAL, cameraBlocked: false } }]);

  calls.length = 0;
  await assert.rejects(pushToExistingPolicy("token", { policyId: "l1", definitionId: CAMERA, from: "Not allowed.", node: node("Allowed.") }), (err: Error) => err instanceof PushRefused && /Remove it from this policy instead/.test(err.message));
  // A setting the tool doesn't read from legacy profiles, and a profile type it doesn't read at all.
  await assert.rejects(pushToExistingPolicy("token", { policyId: "l1", definitionId: "push_defer", from: "14", node: deferTo(7) }), (err: Error) => err instanceof PushRefused && /legacy profile/.test(err.message));
  assert.deepEqual(calls, []);
});

// ---- taking a setting out of a policy

test("push: a removal sends a Settings Catalog policy back without the setting — and never leaves a policy empty", async (t) => {
  const calls = fakeGraph(t, { ...catalogPolicy(), ...DEFINITIONS });
  const named = { kind: "unknown" as const, definitionId: "push_defer", name: "Defer" };

  await pushToExistingPolicy("token", { policyId: "p1", definitionId: "push_defer", from: "14", node: named, remove: true });
  assert.deepEqual((calls[0].body!.settings as unknown[]), [{ "@odata.type": `${T}Setting`, settingInstance: camera }]);

  calls.length = 0;
  // Staged for removal when it was 30; it is 14 now.
  await assert.rejects(pushToExistingPolicy("token", { policyId: "p1", definitionId: "push_defer", from: "30", node: named, remove: true }), PushRefused);
  // The policy's only setting.
  const lone = fakeGraph(t, {
    "/deviceManagement/configurationPolicies/p2/settings": { value: [{ id: "0", settingInstance: defer }] },
    "/deviceManagement/configurationPolicies/p2": { id: "p2", name: "One setting", platforms: "windows10", technologies: "mdm", templateReference: { templateId: "" } },
    ...DEFINITIONS,
  });
  await assert.rejects(pushToExistingPolicy("token", { policyId: "p2", definitionId: "push_defer", from: "14", node: named, remove: true }), (err: Error) => err instanceof PushRefused && /only setting/.test(err.message));
  assert.deepEqual([calls, lone], [[], []]);
});

test("push: removing a compliance setting returns the property to what an unset one holds", async (t) => {
  const WINDOWS = "#microsoft.graph.windows10CompliancePolicy";
  const calls = fakeGraph(t, { "/deviceManagement/deviceCompliancePolicies/c1": { "@odata.type": WINDOWS, id: "c1", tpmRequired: true, passwordMinimumLength: 12, passwordRequiredType: "alphanumeric" } });
  const remove = (property: string, from: string) =>
    pushToExistingPolicy("token", { policyId: "c1", definitionId: `compliance.windows10.${property}`, from, node: { kind: "unknown", definitionId: `compliance.windows10.${property}`, name: property }, remove: true });

  await remove("tpmRequired", "Require");
  await remove("passwordMinimumLength", "12");
  await remove("passwordRequiredType", "Alphanumeric");

  assert.deepEqual(calls.map((c) => c.body), [
    { "@odata.type": WINDOWS, tpmRequired: false },
    { "@odata.type": WINDOWS, passwordMinimumLength: null },
    { "@odata.type": WINDOWS, passwordRequiredType: "deviceDefault" },
  ]);

  // What can't be "not configured" at all.
  calls.length = 0;
  await assert.rejects(pushToExistingPolicy("token", { policyId: "tenant-compliance-settings", definitionId: "compliance.tenant.secureByDefault", from: "Compliant", node: { kind: "unknown", definitionId: "x", name: "x" }, remove: true }), PushRefused);
  await assert.rejects(pushToExistingPolicy("token", { policyId: "c1", definitionId: "compliance.windows10.scheduledActionsForRule", from: "x", node: { kind: "unknown", definitionId: "x", name: "x" }, remove: true }), PushRefused);
  assert.deepEqual(calls, []);
});

// ---- custom compliance: a script and its rules

test("push: custom compliance rules are laid over the tenant's rules file — what the value doesn't show survives", async (t) => {
  const WINDOWS = "#microsoft.graph.windows10CompliancePolicy";
  const SCRIPT = "compliance.windows10.deviceCompliancePolicyScript";
  const document = {
    Rules: [
      { SettingName: "BiosVersion", Operator: "GreaterEquals", DataType: "Version", Operand: "2.3", MoreInfoUrl: "https://example.com/bios", RemediationStrings: [{ Language: "en_US", Title: "BIOS is out of date", Description: "Update it." }] },
      { SettingName: "TpmVersion", Operator: "IsEquals", DataType: "String", Operand: "2.0", MoreInfoUrl: "https://example.com/tpm", RemediationStrings: [{ Language: "en_US", Title: "TPM", Description: "Needs 2.0." }] },
    ],
  };
  const policy = { "@odata.type": WINDOWS, id: "c1", deviceCompliancePolicyScript: { deviceComplianceScriptId: "script-1", rulesContent: Buffer.from(JSON.stringify(document)).toString("base64") } };
  const calls = fakeGraph(t, { "/deviceManagement/deviceCompliancePolicies/c1": policy, "/deviceManagement/deviceComplianceScripts": { value: [{ id: "script-1", displayName: "BIOS check" }, { id: "script-2", displayName: "Other check" }] } });
  // As a scan shows it, script name included.
  const [shown] = complianceSettingsOf({ ...policy, deviceCompliancePolicyScript: { ...policy.deviceCompliancePolicyScript, scriptName: "BIOS check" } });
  type Node = NonNullable<typeof shown.structured>;
  const edit = (change: (rules: Node[][]) => Node[][], scriptName?: string): Node => {
    const group = shown.structured as Extract<Node, { kind: "group" }>;
    return {
      ...group,
      children: group.children.map((child) =>
        child.kind === "groupCollection" ? { ...child, groups: change(child.groups) } : scriptName && child.kind === "simple" ? { ...child, value: scriptName } : child,
      ),
    };
  };
  const operandTo = (value: string) => (rules: Node[][]) => rules.map((rule, i) => (i === 0 ? rule.map((field) => (field.definitionId.endsWith(".operand") && field.kind === "simple" ? { ...field, value } : field)) : rule));
  const written = () => JSON.parse(Buffer.from((calls[0].body!.deviceCompliancePolicyScript as { rulesContent: string }).rulesContent, "base64").toString("utf8")) as typeof document;

  // One rule's operand changed, the other rule dropped, and a different script chosen by name.
  await pushToExistingPolicy("token", { policyId: "c1", definitionId: SCRIPT, from: shown.value, node: edit((rules) => operandTo("2.5")(rules).slice(0, 1), "Other check") });

  assert.deepEqual([calls[0].method, calls[0].path, calls[0].body!["@odata.type"]], ["PATCH", "/deviceManagement/deviceCompliancePolicies/c1", WINDOWS]);
  assert.equal((calls[0].body!.deviceCompliancePolicyScript as { deviceComplianceScriptId: string }).deviceComplianceScriptId, "script-2");
  assert.deepEqual(written(), { Rules: [{ ...document.Rules[0], Operand: "2.5" }] });

  calls.length = 0;
  const addRule = (rules: Node[][]) => [...rules, rules[0].map((field) => (field.definitionId.endsWith(".settingName") && field.kind === "simple" ? { ...field, value: "DiskFreeGb" } : field))];
  await assert.rejects(pushToExistingPolicy("token", { policyId: "c1", definitionId: SCRIPT, from: shown.value, node: edit(addRule) }), (err: Error) => err instanceof PushRefused && /isn't a rule this policy has/.test(err.message));
  await assert.rejects(pushToExistingPolicy("token", { policyId: "c1", definitionId: SCRIPT, from: shown.value, node: edit((rules) => rules, "No such script") }), (err: Error) => err instanceof PushRefused && /no compliance script named/.test(err.message));
  await assert.rejects(pushToExistingPolicy("token", { policyId: "c1", definitionId: SCRIPT, from: shown.value, node: edit(() => []) }), (err: Error) => err instanceof PushRefused && /at least one rule/.test(err.message));
  // Nor can it be set up in a policy that doesn't exist yet.
  await assert.rejects(pushNewPolicy("token", { name: "New", platform: "windows10", settings: [{ definitionId: SCRIPT, node: shown.structured! }] }), PushRefused);
  assert.equal(calls.length, 0);

  // Taking custom compliance out of the policy altogether is a removal like any other.
  await pushToExistingPolicy("token", { policyId: "c1", definitionId: SCRIPT, from: shown.value, node: { kind: "unknown", definitionId: SCRIPT, name: "Script" }, remove: true });
  assert.deepEqual(calls[0].body, { "@odata.type": WINDOWS, deviceCompliancePolicyScript: null });
});

test("a setting of a Device restrictions or Endpoint protection profile's own is not pushed, to a profile or into a new policy", async () => {
  const definitionId = "profile.windows10EndpointProtectionConfiguration.firewallBlockStatefulFTP";
  const node = { kind: "simple" as const, definitionId, name: "Firewall block stateful ftp", value: "Yes" };
  const says = (err: unknown) => err instanceof PushRefused && /shown here, not changed/.test(err.message);
  const original = global.fetch;
  global.fetch = (async (url: string | URL) => {
    throw new Error(`nothing should be asked of Graph: ${String(url)}`);
  }) as typeof fetch;
  try {
    await assert.rejects(pushToExistingPolicy("token", { policyId: "p", definitionId, node, from: "Yes" }), says);
    await assert.rejects(pushNewPolicy("token", { name: "New", platform: "windows10", settings: [{ definitionId, node }] }), says);
  } finally {
    global.fetch = original;
  }
});
