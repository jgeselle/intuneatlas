import { GRAPH_BETA_BASE } from "../config.js";
import { graphGet, graphGetAll } from "../graph.js";
import { mapAssignmentTargets } from "./assignments.js";
import { renderNode } from "./settingValue.js";
import type { RawPolicy, RawSetting, SettingSchema, SettingValueNode } from "./types.js";

/**
 * Administrative Templates (ADMX) profiles — `groupPolicyConfigurations`.
 * Each holds Group Policy settings switched to Enabled or Disabled; an
 * enabled one can carry options (a drop-down choice, a number, text, a
 * list).
 *
 * They are read as settings of their own, keyed by the Group Policy
 * definition — not mapped onto the Settings Catalog setting that may
 * write the same thing: nothing in Graph says which that would be, and a
 * guessed pairing would report conflicts that aren't. So two
 * Administrative Templates profiles disagreeing is a conflict; one of
 * them and a Settings Catalog policy is two rows. Baselines don't cover
 * them.
 *
 * A setting is given the shape the editor and push already know — a
 * choice of Enabled or Disabled, the options as the sub-settings of
 * Enabled — wherever every option it has is of a kind that fits (see
 * presentationSchema). One with an option that doesn't is read as text,
 * and can't be edited.
 *
 * How they have to be read, confirmed live (the reference doesn't say):
 *
 * - `definitionValues?$expand=definition,presentationValues` answers 200
 *   with every `presentationValues` empty, and a nested
 *   `presentationValues($expand=presentation)` is refused (expand depth
 *   1). So the options are asked for per enabled setting.
 * - A definition expanded from a value comes with its name and class but
 *   `categoryPath: null`; asked for by id it has it. So each distinct
 *   definition is asked for once — and once more for its options
 *   (`presentations`), which `$expand` on a list of definitions also
 *   leaves empty.
 */
export const ADMIN_TEMPLATE_PREFIX = "admx:";

interface GraphProfile {
  id: string;
  displayName: string;
  assignments?: Parameters<typeof mapAssignmentTargets>[0];
}

interface GraphDefinition {
  id: string;
  displayName?: string;
  classType?: "user" | "machine";
  categoryPath?: string | null;
}

/** One option of a definition, as Graph describes it. Which fields it has depends on its kind. */
export interface GraphPresentation {
  "@odata.type": string;
  id: string;
  label?: string | null;
  required?: boolean;
  /** DropdownList: the choices, and the one Intune starts from. */
  items?: Array<{ displayName?: string | null; value?: string | null }> | null;
  defaultItem?: { value?: string | null } | null;
  /** DecimalTextBox and LongDecimalTextBox. */
  defaultValue?: number | string | null;
  minValue?: number | null;
  maxValue?: number | null;
  /** TextBox and ComboBox. */
  maxLength?: number | null;
  /** CheckBox. */
  defaultChecked?: boolean | null;
  /** ListBox: whether each entry has a value of its own beside its name. */
  explicitValue?: boolean | null;
}

export interface GraphPresentationValue {
  id?: string;
  "@odata.type"?: string;
  /** Text, Decimal, LongDecimal and Boolean values. */
  value?: string | number | boolean | null;
  /** MultiText (strings) and List (name and value pairs) values. */
  values?: Array<string | { name?: string | null; value?: string | null }> | null;
  presentation?: {
    id?: string;
    label?: string | null;
    /** A drop-down's choices: what is stored, and what the admin picked it as. */
    items?: Array<{ displayName?: string | null; value?: string | null }> | null;
  };
}

/** What a scan — and a push, reading one setting again before it writes — asks Graph about a profile's settings. */
export interface AdminTemplateReader {
  definition(id: string): Promise<GraphDefinition | undefined>;
  presentations(id: string): Promise<GraphPresentation[] | undefined>;
}

export function adminTemplateReader(token: string): AdminTemplateReader {
  const once = <T>(ask: (id: string) => Promise<T>) => {
    const asked = new Map<string, Promise<T>>();
    return (id: string) => {
      if (!asked.has(id)) asked.set(id, ask(id));
      return asked.get(id)!;
    };
  };
  return {
    // A definition that can't be read on its own (an imported ADMX since removed) leaves the setting without its path, not the scan without the profile.
    definition: once((id) => graphGet<GraphDefinition>(token, `/deviceManagement/groupPolicyDefinitions/${id}?$select=id,displayName,classType,categoryPath`, GRAPH_BETA_BASE).catch(() => undefined)),
    // Without its options a setting is read as text.
    presentations: once((id) => graphGetAll<GraphPresentation>(token, `/deviceManagement/groupPolicyDefinitions/${id}/presentations`, GRAPH_BETA_BASE).catch(() => undefined)),
  };
}

export interface GraphDefinitionValue {
  id: string;
  enabled: boolean;
  definition?: GraphDefinition;
}

/** One profile's settings as Graph holds them, each with the id of its entry in the profile — what a write names. */
export async function readProfileSettings(token: string, profileId: string, reader: AdminTemplateReader = adminTemplateReader(token)): Promise<Array<{ valueId: string; definitionId: string; setting: RawSetting }>> {
  const base = `/deviceManagement/groupPolicyConfigurations/${profileId}/definitionValues`;
  const values = await graphGetAll<GraphDefinitionValue>(token, `${base}?$expand=definition($select=id,displayName,classType)`, GRAPH_BETA_BASE);
  return Promise.all(
    values
      .filter((value) => value.definition?.id)
      .map(async (value) => {
        const [definition, presentations, options] = await Promise.all([
          reader.definition(value.definition!.id),
          reader.presentations(value.definition!.id),
          value.enabled ? graphGetAll<GraphPresentationValue>(token, `${base}/${value.id}/presentationValues?$expand=presentation`, GRAPH_BETA_BASE) : [],
        ]);
        return { valueId: value.id, definitionId: value.definition!.id, setting: adminTemplateSetting({ ...value.definition!, ...definition }, value.enabled, options, presentations) };
      }),
  );
}

export async function fetchAdminTemplates(token: string): Promise<RawPolicy[]> {
  const profiles = await graphGetAll<GraphProfile>(token, "/deviceManagement/groupPolicyConfigurations?$expand=assignments", GRAPH_BETA_BASE);
  // One lookup per definition however many profiles set it.
  const reader = adminTemplateReader(token);
  return Promise.all(
    profiles.map(async (profile): Promise<RawPolicy> => {
      const settings = (await readProfileSettings(token, profile.id, reader)).map((read) => read.setting);
      return { id: profile.id, name: profile.displayName, platform: "windows10", assignments: mapAssignmentTargets(profile.assignments), settings };
    }),
  );
}

/** One Group Policy setting as a profile holds it. Exported for the tests. */
export function adminTemplateSetting(definition: GraphDefinition, enabled: boolean, options: GraphPresentationValue[], presentations?: GraphPresentation[]): RawSetting {
  const user = definition.classType === "user";
  const folders = (definition.categoryPath ?? "").split("\\").filter(Boolean);
  // The same setting usually exists for the computer and for the user, as two definitions. The Settings Catalog marks the user one the same way.
  const name = (definition.displayName?.trim() || definition.id) + (user ? " (User)" : "");
  const settingDefinitionId = `${ADMIN_TEMPLATE_PREFIX}${definition.id}`;
  const shaped = presentations ? structuredSetting(settingDefinitionId, name, enabled, options, presentations) : undefined;
  return {
    settingDefinitionId,
    name,
    // Where it sits in the Group Policy editor — what someone would search for.
    cspPath: [user ? "User Configuration" : "Computer Configuration", "Administrative Templates", ...folders].join(" > "),
    category: folders.at(-1) ?? "Administrative Templates",
    ...(shaped ? { value: renderNode(shaped.structured), ...shaped } : { value: enabled ? ["Enabled", ...optionLines(options)].join("\n") : "Disabled" }),
  };
}

export const enabledOptionId = (settingDefinitionId: string) => `${settingDefinitionId}#enabled`;
export const disabledOptionId = (settingDefinitionId: string) => `${settingDefinitionId}#disabled`;
/** A sub-setting's id names the setting and the option: "admx:<definition>:<presentation>". */
export const presentationIdOf = (childDefinitionId: string) => childDefinitionId.slice(childDefinitionId.lastIndexOf(":") + 1);
const KIND = (presentation: { "@odata.type": string }) => presentation["@odata.type"].replace("#microsoft.graph.groupPolicyPresentation", "");
const labelOf = (presentation: { label?: string | null }) => (presentation.label ?? "").trim().replace(/:$/, "").trim() || "Value";

/**
 * An option as a sub-setting the editor knows, or undefined for one that
 * has no such shape. `null` is an option that holds no value at all (a
 * line of text in the Group Policy editor).
 *
 *   DropdownList            a choice among its items
 *   CheckBox                a choice of Yes or No
 *   DecimalTextBox, Long…   a whole number, within its range
 *   TextBox, ComboBox       text (a combo box's suggestions aren't offered)
 *   MultiTextBox            a list of lines
 *   ListBox                 a list of entries — only where an entry is a
 *                           name alone; with a value beside each name it
 *                           has no shape here
 */
function presentationSchema(settingDefinitionId: string, presentation: GraphPresentation): SettingSchema | null | undefined {
  const definitionId = `${settingDefinitionId}:${presentation.id}`;
  const base = { definitionId, name: labelOf(presentation), ...(presentation.required ? { required: true } : {}) };
  switch (KIND(presentation)) {
    case "Text":
      return null;
    case "DropdownList": {
      const options = (presentation.items ?? []).map((item) => ({ id: `${definitionId}#${item.value ?? ""}`, label: item.displayName?.trim() || String(item.value ?? "") }));
      const first = presentation.defaultItem?.value;
      return { ...base, kind: "choice", options, ...(first !== undefined && first !== null ? { defaultOptionId: `${definitionId}#${first}` } : {}) };
    }
    case "CheckBox":
      return { ...base, kind: "choice", options: [{ id: `${definitionId}#true`, label: "Yes" }, { id: `${definitionId}#false`, label: "No" }], defaultOptionId: `${definitionId}#${presentation.defaultChecked === true}` };
    case "DecimalTextBox":
    case "LongDecimalTextBox":
      return {
        ...base,
        kind: "simple",
        valueType: "integer",
        ...(typeof presentation.minValue === "number" ? { min: presentation.minValue } : {}),
        ...(typeof presentation.maxValue === "number" ? { max: presentation.maxValue } : {}),
        ...(typeof presentation.defaultValue === "number" ? { defaultValue: presentation.defaultValue } : {}),
      };
    case "TextBox":
    case "ComboBox":
      return { ...base, kind: "simple", valueType: "string", ...(typeof presentation.maxLength === "number" && presentation.maxLength > 0 ? { maxLength: presentation.maxLength } : {}) };
    case "MultiTextBox":
      return { ...base, kind: "simpleCollection", valueType: "string" };
    case "ListBox":
      return presentation.explicitValue ? undefined : { ...base, kind: "simpleCollection", valueType: "string" };
    default:
      return undefined;
  }
}

/** A value a profile holds for an option, as that sub-setting's node — undefined when it isn't what the option's kind holds. */
function presentationNode(schema: SettingSchema, held: GraphPresentationValue): SettingValueNode | undefined {
  const base = { definitionId: schema.definitionId, name: schema.name };
  if (schema.kind === "simpleCollection") {
    if (!Array.isArray(held.values)) return undefined;
    const items = held.values.map((entry) => (typeof entry === "string" ? entry : (entry.name ?? "")));
    // An entry with a value of its own beside its name would lose it here.
    if (held.values.some((entry) => typeof entry !== "string" && entry.value && entry.value !== entry.name)) return undefined;
    return { kind: "simpleCollection", ...base, items };
  }
  if (held.value === undefined || held.value === null) return undefined;
  if (schema.kind === "choice") {
    const optionId = `${schema.definitionId}#${String(held.value)}`;
    // A stored value the definition no longer lists is kept as it is, and shown as itself.
    return { kind: "choice", ...base, optionId, label: schema.options?.find((option) => option.id === optionId)?.label ?? String(held.value) };
  }
  return { kind: "simple", ...base, value: schema.valueType === "integer" ? Number(held.value) : String(held.value) };
}

function structuredSetting(
  settingDefinitionId: string,
  name: string,
  enabled: boolean,
  held: GraphPresentationValue[],
  presentations: GraphPresentation[],
): { structured: SettingValueNode; schemas: Record<string, SettingSchema> } | undefined {
  const children: SettingSchema[] = [];
  for (const presentation of presentations) {
    const schema = presentationSchema(settingDefinitionId, presentation);
    if (schema === undefined) return undefined;
    if (schema) children.push(schema);
  }
  const root: SettingSchema = {
    definitionId: settingDefinitionId,
    name,
    kind: "choice",
    options: [
      { id: enabledOptionId(settingDefinitionId), label: "Enabled", ...(children.length ? { childIds: children.map((child) => child.definitionId) } : {}) },
      { id: disabledOptionId(settingDefinitionId), label: "Disabled" },
    ],
  };
  const schemas = Object.fromEntries([root, ...children].map((schema) => [schema.definitionId, schema]));
  const node = { kind: "choice" as const, definitionId: settingDefinitionId, name };
  if (!enabled) return { structured: { ...node, optionId: disabledOptionId(settingDefinitionId), label: "Disabled" }, schemas };

  // In the order the definition lists its options, whatever order the profile's values come in.
  const values: SettingValueNode[] = [];
  const byPresentation = new Map(held.map((value) => [value.presentation?.id, value]));
  for (const child of children) {
    const value = byPresentation.get(presentationIdOf(child.definitionId));
    if (!value) continue;
    const valueNode = presentationNode(child, value);
    if (!valueNode) return undefined;
    values.push(valueNode);
    byPresentation.delete(presentationIdOf(child.definitionId));
  }
  // A value for an option the definition doesn't list (any more): nothing here could write it back.
  if ([...byPresentation.values()].some((value) => optionValue(value) !== "")) return undefined;
  return { structured: { ...node, optionId: enabledOptionId(settingDefinitionId), label: "Enabled", ...(values.length ? { children: values } : {}) }, schemas };
}

/**
 * An enabled setting's options, one line each ("Label: value"), in an
 * order that doesn't depend on the order Graph sends them in — two
 * profiles with the same options have to read the same to not be taken
 * for a conflict.
 */
function optionLines(options: GraphPresentationValue[]): string[] {
  return options
    .map((option) => {
      const label = (option.presentation?.label ?? "").trim().replace(/:$/, "").trim();
      const value = optionValue(option);
      return label && value ? `${label}: ${value}` : label || value;
    })
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b, "en"));
}

function optionValue(option: GraphPresentationValue): string {
  if (Array.isArray(option.values)) {
    return option.values
      .map((entry) => {
        if (typeof entry === "string") return entry;
        const name = entry.name ?? "";
        const value = entry.value ?? "";
        return name && value && name !== value ? `${name} = ${value}` : name || value;
      })
      .filter(Boolean)
      .join(", ");
  }
  if (option.value === undefined || option.value === null) return "";
  if (typeof option.value === "boolean") return option.value ? "Yes" : "No";
  // A drop-down stores its choice's value ("255"); what was picked is that choice's name ("All drives").
  const picked = option.presentation?.items?.find((item) => item.value === String(option.value));
  return picked?.displayName?.trim() || String(option.value);
}
