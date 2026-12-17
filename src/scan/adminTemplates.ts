import { GRAPH_BETA_BASE } from "../config.js";
import { graphGet, graphGetAll } from "../graph.js";
import { mapAssignmentTargets } from "./assignments.js";
import type { RawPolicy, RawSetting } from "./types.js";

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
 * them and a Settings Catalog policy is two rows. Read only: nothing is
 * staged or pushed for them, and baselines don't cover them.
 *
 * How they have to be read, confirmed live (the reference doesn't say):
 *
 * - `definitionValues?$expand=definition,presentationValues` answers 200
 *   with every `presentationValues` empty, and a nested
 *   `presentationValues($expand=presentation)` is refused (expand depth
 *   1). So the options are asked for per enabled setting.
 * - A definition expanded from a value comes with its name and class but
 *   `categoryPath: null`; asked for by id it has it. So each distinct
 *   definition is asked for once.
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

interface GraphDefinitionValue {
  id: string;
  enabled: boolean;
  definition?: GraphDefinition;
}

interface GraphPresentationValue {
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

export async function fetchAdminTemplates(token: string): Promise<RawPolicy[]> {
  const profiles = await graphGetAll<GraphProfile>(token, "/deviceManagement/groupPolicyConfigurations?$expand=assignments", GRAPH_BETA_BASE);
  // One lookup per definition however many profiles set it.
  const definitions = new Map<string, Promise<GraphDefinition | undefined>>();
  const definitionOf = (id: string) => {
    if (!definitions.has(id)) {
      definitions.set(
        id,
        // A definition that can't be read on its own (an imported ADMX since removed) leaves the setting without its path, not the scan without the profile.
        graphGet<GraphDefinition>(token, `/deviceManagement/groupPolicyDefinitions/${id}?$select=id,displayName,classType,categoryPath`, GRAPH_BETA_BASE).catch(() => undefined),
      );
    }
    return definitions.get(id)!;
  };

  return Promise.all(
    profiles.map(async (profile): Promise<RawPolicy> => {
      const base = `/deviceManagement/groupPolicyConfigurations/${profile.id}/definitionValues`;
      const values = await graphGetAll<GraphDefinitionValue>(token, `${base}?$expand=definition($select=id,displayName,classType)`, GRAPH_BETA_BASE);
      const settings = await Promise.all(
        values
          .filter((value) => value.definition?.id)
          .map(async (value): Promise<RawSetting> => {
            const [definition, options] = await Promise.all([
              definitionOf(value.definition!.id),
              value.enabled ? graphGetAll<GraphPresentationValue>(token, `${base}/${value.id}/presentationValues?$expand=presentation`, GRAPH_BETA_BASE) : [],
            ]);
            return adminTemplateSetting({ ...value.definition!, ...definition }, value.enabled, options);
          }),
      );
      return { id: profile.id, name: profile.displayName, platform: "windows10", assignments: mapAssignmentTargets(profile.assignments), settings };
    }),
  );
}

/** One Group Policy setting as a profile holds it. Exported for the tests. */
export function adminTemplateSetting(definition: GraphDefinition, enabled: boolean, options: GraphPresentationValue[]): RawSetting {
  const user = definition.classType === "user";
  const folders = (definition.categoryPath ?? "").split("\\").filter(Boolean);
  const name = definition.displayName?.trim() || definition.id;
  return {
    settingDefinitionId: `${ADMIN_TEMPLATE_PREFIX}${definition.id}`,
    // The same setting usually exists for the computer and for the user, as two definitions. The Settings Catalog marks the user one the same way.
    name: user ? `${name} (User)` : name,
    // Where it sits in the Group Policy editor — what someone would search for.
    cspPath: [user ? "User Configuration" : "Computer Configuration", "Administrative Templates", ...folders].join(" > "),
    category: folders.at(-1) ?? "Administrative Templates",
    value: enabled ? ["Enabled", ...optionLines(options)].join("\n") : "Disabled",
  };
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
