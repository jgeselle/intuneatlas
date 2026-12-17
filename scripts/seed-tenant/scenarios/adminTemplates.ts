// Administrative Templates (ADMX) profiles: two for one group, with the
// kinds of value such a profile holds —
//
//   Turn off Autoplay (computer)        enabled in both, with different drop-down choices
//   Set the default behavior for AutoRun  enabled in one, disabled in the other
//   Screen saver timeout (user)         enabled in one, with a number
//
// Definitions are found by name and class: their ids are the same in every
// tenant, but nothing documents that, so they are looked up.
import { GRAPH_BETA_BASE, taggedName, type SeedClient } from "../client.js";
import { createTestGroup, type CreatedGroup } from "../objects.js";

interface Presentation {
  "@odata.type": string;
  id: string;
  label?: string;
}

export interface Definition {
  id: string;
  displayName: string;
  classType: "user" | "machine";
  presentations: Presentation[];
}

export async function findAdminTemplateDefinition(client: SeedClient, displayName: string, classType: "user" | "machine"): Promise<Definition> {
  const found = await client.getAll<Omit<Definition, "presentations">>(`/deviceManagement/groupPolicyDefinitions?$filter=displayName eq '${displayName}'`, GRAPH_BETA_BASE);
  const definition = found.find((d) => d.classType === classType);
  if (!definition) throw new Error(`No Administrative Templates definition "${displayName}" for ${classType}.`);
  const presentations = await client.getAll<Presentation>(`/deviceManagement/groupPolicyDefinitions/${definition.id}/presentations`, GRAPH_BETA_BASE);
  return { ...definition, presentations };
}

/** One definition's state in a profile: enabled with these option values (by option kind), or disabled. */
export interface Value {
  definition: Definition;
  enabled: boolean;
  /** Option values, each for the first option of that kind: "DropdownList" -> "255", "DecimalTextBox" -> 600. */
  options?: Record<string, string | number>;
}

const VALUE_TYPE: Record<string, string> = { DropdownList: "Text", DecimalTextBox: "Decimal", TextBox: "Text", CheckBox: "Boolean" };

function toGraph(value: Value) {
  const bind = `${GRAPH_BETA_BASE}/deviceManagement/groupPolicyDefinitions('${value.definition.id}')`;
  return {
    enabled: value.enabled,
    "definition@odata.bind": bind,
    presentationValues: Object.entries(value.options ?? {}).map(([kind, option]) => {
      const presentation = value.definition.presentations.find((p) => p["@odata.type"] === `#microsoft.graph.groupPolicyPresentation${kind}`);
      if (!presentation) throw new Error(`"${value.definition.displayName}" has no ${kind} option.`);
      return { "@odata.type": `#microsoft.graph.groupPolicyPresentationValue${VALUE_TYPE[kind]}`, value: option, "presentation@odata.bind": `${bind}/presentations('${presentation.id}')` };
    }),
  };
}

export interface SeededAdminTemplates {
  group?: CreatedGroup;
  profileIds: string[];
  definitions: Record<"autoplay" | "autorun" | "screenSaver" | "homePage" | "blockedExtensions", string>;
}

/** A profile holding these values. `made` is told its id as soon as it exists — before its values are written, which can still fail. */
export async function createAdminTemplatesProfile(
  client: SeedClient,
  label: string,
  values: Value[],
  options: { roleScopeTagIds?: string[]; groupId?: string; made?: (id: string) => void } = {},
): Promise<string> {
  const profile = await client.post<{ id: string }>(
    "/deviceManagement/groupPolicyConfigurations",
    { displayName: taggedName(label), description: "", ...(options.roleScopeTagIds ? { roleScopeTagIds: options.roleScopeTagIds } : {}) },
    GRAPH_BETA_BASE,
  );
  const id = profile?.id ?? "dry-run-profile-id";
  options.made?.(id);
  await client.post(`/deviceManagement/groupPolicyConfigurations/${id}/updateDefinitionValues`, { added: values.map(toGraph), updated: [], deletedIds: [] }, GRAPH_BETA_BASE);
  if (options.groupId) {
    await client.post(`/deviceManagement/groupPolicyConfigurations/${id}/assign`, { assignments: [{ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: options.groupId } }] }, GRAPH_BETA_BASE);
  }
  return id;
}

/** `created` is filled in as objects come into being, so it says what to remove even if a later step fails. */
export async function seedAdminTemplates(client: SeedClient, created: SeededAdminTemplates = { profileIds: [], definitions: { autoplay: "", autorun: "", screenSaver: "", homePage: "", blockedExtensions: "" } }): Promise<SeededAdminTemplates> {
  const autoplay = await findAdminTemplateDefinition(client, "Turn off Autoplay", "machine");
  const autorun = await findAdminTemplateDefinition(client, "Set the default behavior for AutoRun", "machine");
  const screenSaver = await findAdminTemplateDefinition(client, "Screen saver timeout", "user");
  // Microsoft Edge's settings are not built in: Intune holds them as an imported template, the kind a tenant's own ADMX files become.
  const homePage = await findAdminTemplateDefinition(client, "Configure the home page URL", "machine");
  const blockedExtensions = await findAdminTemplateDefinition(client, "Control which extensions cannot be installed", "machine");
  created.definitions = { autoplay: autoplay.id, autorun: autorun.id, screenSaver: screenSaver.id, homePage: homePage.id, blockedExtensions: blockedExtensions.id };

  const group = (created.group = await createTestGroup(client, "admin templates target"));
  const made = { groupId: group.id, made: (id: string) => created.profileIds.push(id) };
  await createAdminTemplatesProfile(client, "admin templates A", [
    { definition: autoplay, enabled: true, options: { DropdownList: "255" } },
    { definition: autorun, enabled: true, options: { DropdownList: "1" } },
    { definition: screenSaver, enabled: true, options: { DecimalTextBox: 600 } },
    { definition: homePage, enabled: false },
    { definition: blockedExtensions, enabled: false },
  ], made);
  await createAdminTemplatesProfile(client, "admin templates B", [
    { definition: autoplay, enabled: true, options: { DropdownList: "181" } },
    { definition: autorun, enabled: false },
  ], made);
  console.log(`adminTemplates: two profiles for "${group.displayName}" — Autoplay differs (All drives / CD-ROM), AutoRun enabled / disabled, Screen saver timeout 600 and two disabled Microsoft Edge settings in A only.`);
  return created;
}
