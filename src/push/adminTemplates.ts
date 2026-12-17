import { GRAPH_BETA_BASE } from "../config.js";
import { ADMIN_TEMPLATE_PREFIX, adminTemplateReader, disabledOptionId, enabledOptionId, presentationIdOf, readProfileSettings, type GraphPresentation, type GraphPresentationValue } from "../scan/adminTemplates.js";
import { graphGetAll } from "../graph.js";
import type { SettingValueNode } from "../scan/types.js";
import { graphAnswered } from "../graphError.js";
import { graphWrite, refuseIfOutsideRole } from "./graphWrite.js";
import { PushRefused } from "./values.js";

/**
 * One setting of an Administrative Templates profile: switched to Enabled
 * (with its options) or Disabled, or taken out of the profile.
 *
 * The profile is read again first, with the scan's own reader, so what is
 * compared with the staged "from" is exactly what a scan would show now.
 * The write is one `updateDefinitionValues` call naming only this
 * setting's entry: changed in place, or taken out.
 *
 * What Graph takes there, confirmed live:
 * - An entry can't be taken out and put back in one call (400), so it is
 *   changed in place (`updated`).
 * - An option the entry already holds a value for has to be sent with
 *   that value's id, or the call is refused; one it holds none for is
 *   sent without. An option left out is dropped from the entry.
 * - A disabled entry keeps the option values it had, unseen. They count
 *   as held when it is enabled again.
 * - A refused call is not all-or-nothing: one that enabled an entry and
 *   was refused for its options left the entry enabled. So everything
 *   that can be checked is checked here before the call, against the
 *   definition as Graph describes it now. Graph itself refuses a choice a
 *   drop-down doesn't list and a number outside its range, but enables a
 *   setting without an option its definition marks as required.
 *
 * The options are written from the definition as Graph describes it at
 * that moment, not from what the scan stored: which kind each one is
 * decides the type its value is sent as.
 */
export const isAdminTemplateDefinition = (definitionId: string) => definitionId.startsWith(ADMIN_TEMPLATE_PREFIX);

const VALUE_TYPE: Record<string, string> = {
  DropdownList: "Text",
  TextBox: "Text",
  ComboBox: "Text",
  CheckBox: "Boolean",
  DecimalTextBox: "Decimal",
  LongDecimalTextBox: "LongDecimal",
  MultiTextBox: "MultiText",
  ListBox: "List",
};

export async function pushAdminTemplateSetting(token: string, change: { policyId: string; definitionId: string; from: string; node: SettingValueNode; remove?: boolean }): Promise<void> {
  const definitionId = change.definitionId.slice(ADMIN_TEMPLATE_PREFIX.length);
  const reader = adminTemplateReader(token);
  const settings = await readProfileSettings(token, change.policyId, reader).catch((error: unknown) => {
    refuseIfOutsideRole(error);
    if (graphAnswered(error, 400, 404)) throw new PushRefused("This profile no longer exists.");
    throw error;
  });
  const current = settings.find((setting) => setting.definitionId === definitionId);
  const name = change.node.name;
  if (!current) throw new PushRefused(`The profile no longer sets "${name}". Sync, then stage the change again.`);
  if (current.setting.value !== change.from) {
    throw new PushRefused(`"${name}" is no longer what it was when this change was staged (it was "${change.from}", it is now "${current.setting.value}"). Sync, then stage the change again.`);
  }

  const base = `/deviceManagement/groupPolicyConfigurations/${change.policyId}`;
  if (change.remove) {
    if (settings.length === 1) throw new PushRefused(`"${name}" is the only setting in this profile, and a profile can't be left empty. Delete the profile in Intune instead.`);
    await graphWrite(token, "POST", `${base}/updateDefinitionValues`, { added: [], updated: [], deletedIds: [current.valueId] });
    return;
  }
  const [presentations, held] = await Promise.all([
    reader.presentations(definitionId),
    graphGetAll<GraphPresentationValue>(token, `${base}/definitionValues/${current.valueId}/presentationValues?$expand=presentation`, GRAPH_BETA_BASE),
  ]);
  const heldIds = new Map(held.flatMap((value) => (value.id && value.presentation?.id ? [[value.presentation.id, value.id] as const] : [])));
  const updated = { id: current.valueId, ...definitionValue(definitionId, change.node, presentations ?? [], heldIds) };
  await graphWrite(token, "POST", `${base}/updateDefinitionValues`, { added: [], updated: [updated], deletedIds: [] });
}

/** The setting as `updateDefinitionValues` takes it; `heldIds` is the id of the value the entry already holds, by option. Exported for the tests. */
export function definitionValue(definitionId: string, node: SettingValueNode, presentations: GraphPresentation[], heldIds: Map<string, string> = new Map()): Record<string, unknown> {
  const settingDefinitionId = `${ADMIN_TEMPLATE_PREFIX}${definitionId}`;
  const bind = `${GRAPH_BETA_BASE}/deviceManagement/groupPolicyDefinitions('${definitionId}')`;
  if (node.kind !== "choice" || (node.optionId !== enabledOptionId(settingDefinitionId) && node.optionId !== disabledOptionId(settingDefinitionId))) {
    throw new PushRefused(`"${node.name}" can be Enabled or Disabled, nothing else.`);
  }
  const enabled = node.optionId === enabledOptionId(settingDefinitionId);
  const children = enabled ? (node.children ?? []) : [];

  const byId = new Map(presentations.map((presentation) => [presentation.id, presentation]));
  const missing = presentations.filter((presentation) => enabled && presentation.required && VALUE_TYPE[kindOf(presentation)] && !children.some((child) => presentationIdOf(child.definitionId) === presentation.id));
  if (missing.length > 0) throw new PushRefused(`"${node.name}" can't be enabled without "${labelOf(missing[0]!)}".`);

  return {
    enabled,
    "definition@odata.bind": bind,
    presentationValues: children.map((child) => {
      const presentation = byId.get(presentationIdOf(child.definitionId));
      const type = presentation && VALUE_TYPE[kindOf(presentation)];
      if (!presentation || !type) throw new PushRefused(`"${child.name}" is no longer an option of "${node.name}". Sync, then stage the change again.`);
      const heldId = heldIds.get(presentation.id);
      return { "@odata.type": `#microsoft.graph.groupPolicyPresentationValue${type}`, ...(heldId ? { id: heldId } : {}), ...valueOf(child, presentation, type, node.name), "presentation@odata.bind": `${bind}/presentations('${presentation.id}')` };
    }),
  };
}

const kindOf = (presentation: GraphPresentation) => presentation["@odata.type"].replace("#microsoft.graph.groupPolicyPresentation", "");
const labelOf = (presentation: GraphPresentation) => (presentation.label ?? "").trim().replace(/:$/, "").trim() || "Value";

function valueOf(child: SettingValueNode, presentation: GraphPresentation, type: string, parent: string): Record<string, unknown> {
  const wrong = () => new PushRefused(`The value staged for "${child.name}" of "${parent}" isn't one that option takes. Stage the change again from the setting's panel.`);
  if (type === "MultiText" || type === "List") {
    if (child.kind !== "simpleCollection") throw wrong();
    const lines = child.items.map(String);
    if (type === "MultiText") return { values: lines };
    // Entries with a value of their own beside the name are never given this shape by the scan (see scan/adminTemplates.ts).
    if (presentation.explicitValue) throw wrong();
    return { values: lines.map((line) => ({ name: line, value: line })) };
  }
  if (child.kind === "choice") {
    // "<sub-setting id>#<stored value>"
    const stored = child.optionId.slice(child.optionId.indexOf("#") + 1);
    if (type === "Boolean") return { value: stored === "true" };
    if (type !== "Text") throw wrong();
    if (presentation.items?.length && !presentation.items.some((item) => String(item.value ?? "") === stored)) throw wrong();
    return { value: stored };
  }
  if (child.kind !== "simple") throw wrong();
  if (type === "Decimal" || type === "LongDecimal") {
    const number = Number(child.value);
    if (!Number.isInteger(number)) throw wrong();
    if (typeof presentation.minValue === "number" && number < presentation.minValue) throw new PushRefused(`"${child.name}" of "${parent}" must be ${presentation.minValue} or more.`);
    if (typeof presentation.maxValue === "number" && number > presentation.maxValue) throw new PushRefused(`"${child.name}" of "${parent}" must be ${presentation.maxValue} or less.`);
    return { value: number };
  }
  if (type !== "Text") throw wrong();
  return { value: String(child.value) };
}
