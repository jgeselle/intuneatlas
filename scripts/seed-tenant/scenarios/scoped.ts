// Someone who works within an Intune scope tag, next to policies they
// can't see — what scope-aware scanning (src/scan/merge.ts) is tested on:
//
// - a scope tag, "Berlin";
// - a Berlin policy, tagged Berlin only, and two Munich policies with
//   the Default tag only. Berlin and one Munich policy set the camera
//   differently; the other Munich policy sets a setting Berlin never does;
// - an Administrative Templates profile on each side, setting the same
//   Group Policy setting differently;
// - a user, in a group that holds the built-in "Policy and Profile
//   manager" role limited to the Berlin tag. Their password is handed
//   back, kept nowhere, and printed once when run from the command line.
//
// Then: scan as someone who sees everything, sign in to IntuneAtlas as
// the scoped user and scan again. Munich must be kept, not recorded as
// removed — and the scoped user asking for a Munich policy by id shows
// whether Intune answers 403 or 404 for what's outside their scope.
import { randomBytes } from "node:crypto";
import { GRAPH_BETA_BASE, taggedName, type SeedClient } from "../client.js";
import { assignPolicy, createConfigurationPolicy, createTestGroup } from "../objects.js";
import { createAdminTemplatesProfile, findAdminTemplateDefinition } from "./adminTemplates.js";
import { choiceSettingInstance, findFirstSimpleOrChoice, findSettingDefinitions, integerSettingInstance, isChoice } from "../settingsCatalog.js";

const ROLE = "Policy and Profile manager";
const DEFER_PATH = "./Device/Vendor/MSFT/Policy/Config/Update/DeferQualityUpdatesPeriodInDays";

/** What the scenario made, filled in as it goes, so it says what to remove even if a later step fails. */
export interface SeededScoped {
  tagId?: string;
  roleAssignmentId?: string;
  groupIds: string[];
  /** Settings Catalog policies: Berlin's, the Munich one that disagrees with it, and the Munich one setting something else. */
  policies: { berlin?: string; munich?: string; munichOnly?: string };
  /** Administrative Templates profiles, one on each side, and the Group Policy definition both set. */
  profiles: { berlin?: string; munich?: string; definitionId?: string };
  cameraDefinitionId?: string;
  deferDefinitionId?: string;
  user?: { id: string; upn: string; password: string };
}

export async function seedScoped(client: SeedClient, created: SeededScoped = { groupIds: [], policies: {}, profiles: {} }): Promise<SeededScoped> {
  const camera = await findFirstSimpleOrChoice(client, "Camera", "windows10");
  if (!isChoice(camera) || (camera.options?.length ?? 0) < 2) throw new Error(`"Camera" resolved to a setting without two options.`);
  const defer = (await findSettingDefinitions(client, "Defer")).find((d) => `${d.baseUri}${d.offsetUri}` === DEFER_PATH);
  if (!defer) throw new Error(`No setting definition with cspPath "${DEFER_PATH}".`);
  const [first, second] = camera.options!;
  created.cameraDefinitionId = camera.id;
  created.deferDefinitionId = defer.id;

  const roles = await client.getAll<{ id: string; displayName: string }>("/deviceManagement/roleDefinitions?$select=id,displayName", GRAPH_BETA_BASE);
  const role = roles.find((r) => r.displayName.toLowerCase() === ROLE.toLowerCase());
  if (!role) throw new Error(`No Intune role named "${ROLE}" in this tenant.`);

  const org = await client.get<{ value: Array<{ verifiedDomains?: Array<{ name: string; isInitial?: boolean }> }> }>("/organization?$select=verifiedDomains");
  const domain = org.value[0]?.verifiedDomains?.find((d) => d.isInitial)?.name;
  if (!domain) throw new Error("Couldn't find the tenant's .onmicrosoft.com domain.");

  // The scope tag, and the policies on either side of it.
  // Scope tag names are unique in a tenant (a second "Berlin" answers 409), so each run names its own.
  const tagName = taggedName(`Berlin ${randomBytes(2).toString("hex")}`);
  const tag = await client.post<{ id: string }>("/deviceManagement/roleScopeTags", { displayName: tagName, description: "" }, GRAPH_BETA_BASE);
  const tagId = (created.tagId = tag?.id ?? "dry-run-tag-id");

  const devices = await createTestGroup(client, "scoped devices");
  created.groupIds.push(devices.id);
  const berlin = await createConfigurationPolicy(client, {
    name: `scoped Berlin (Camera = ${first.displayName})`,
    platforms: "windows10",
    settings: [choiceSettingInstance(camera.id, first.itemId)],
    roleScopeTagIds: [tagId],
  });
  created.policies.berlin = berlin.id;
  const munich = await createConfigurationPolicy(client, {
    name: `scoped Munich (Camera = ${second.displayName})`,
    platforms: "windows10",
    settings: [choiceSettingInstance(camera.id, second.itemId)],
  });
  created.policies.munich = munich.id;
  const munichOnly = await createConfigurationPolicy(client, {
    name: "scoped Munich (Defer quality updates = 7)",
    platforms: "windows10",
    settings: [integerSettingInstance(defer.id, 7)],
  });
  created.policies.munichOnly = munichOnly.id;
  for (const policy of [berlin, munich, munichOnly]) await assignPolicy(client, policy.id, [{ kind: "group", groupId: devices.id }]);

  // The same on either side for Administrative Templates profiles, which carry scope tags of their own.
  const autoplay = await findAdminTemplateDefinition(client, "Turn off Autoplay", "machine");
  created.profiles.definitionId = autoplay.id;
  created.profiles.berlin = await createAdminTemplatesProfile(client, "scoped Berlin templates", [{ definition: autoplay, enabled: true, options: { DropdownList: "255" } }], { roleScopeTagIds: [tagId], groupId: devices.id });
  created.profiles.munich = await createAdminTemplatesProfile(client, "scoped Munich templates", [{ definition: autoplay, enabled: false }], { groupId: devices.id });

  // The scoped user, and their Intune role.
  const password = `${randomBytes(12).toString("base64url")}aA1!`;
  const upn = `intuneatlas-scoped-${randomBytes(3).toString("hex")}@${domain}`;
  const user = await client.post<{ id: string }>("/users", {
    accountEnabled: true,
    displayName: taggedName("scoped user (Berlin)"),
    mailNickname: upn.split("@")[0],
    userPrincipalName: upn,
    passwordProfile: { forceChangePasswordNextSignIn: false, password },
  });
  // Recorded now: a later step can still fail, and the password exists nowhere else.
  created.user = { id: user?.id ?? "dry-run-user-id", upn, password };
  const admins = await createTestGroup(client, "scoped admins (Berlin)");
  created.groupIds.push(admins.id);
  if (!client.dryRun) created.roleAssignmentId = await addMemberAndAssign(client, admins.id, user.id, tagId, role.id);
  else console.log(`[dry-run] POST /groups/${admins.id}/members/$ref (the scoped user), then the role assignment`);


  console.log(`\nscoped: scope tag "${tagName}" (${tagId}).`);
  console.log(`  Berlin, tagged Berlin:   "${berlin.name}" (${berlin.id})`);
  console.log(`  Munich, Default tag:     "${munich.name}" (${munich.id})`);
  console.log(`  Munich, Default tag:     "${munichOnly.name}" (${munichOnly.id})`);
  console.log(`  Scoped user: ${upn}`);
  console.log(`  Role: "${ROLE}", Berlin tag only, through "${admins.displayName}".`);
  return created;
}

/**
 * Puts the user in the admins group and gives that group the role. A group
 * or user created a moment ago can answer 404 for a while (confirmed live:
 * adding the member failed right after both were created), so this waits it out.
 */
export async function addMemberAndAssign(client: SeedClient, groupId: string, userId: string, tagId: string, roleId: string): Promise<string | undefined> {
  for (let attempt = 1; ; attempt++) {
    try {
      await client.post(`/groups/${groupId}/members/$ref`, { "@odata.id": `https://graph.microsoft.com/v1.0/directoryObjects/${userId}` });
      break;
    } catch (err) {
      if (!(err instanceof Error && /failed: 404\b/.test(err.message)) || attempt === 12) throw err;
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  const assignment = await client.post<{ id: string }>(
    "/deviceManagement/roleAssignments",
    {
      "@odata.type": "#microsoft.graph.deviceAndAppManagementRoleAssignment",
      // Unique in a tenant, like a scope tag's name (a second one answers 400 Conflict).
      displayName: taggedName(`scoped Berlin ${randomBytes(2).toString("hex")}`),
      description: "",
      members: [groupId],
      scopeType: "allDevicesAndLicensedUsers",
      resourceScopes: [],
      roleScopeTagIds: [tagId],
      "roleDefinition@odata.bind": `${GRAPH_BETA_BASE}/deviceManagement/roleDefinitions('${roleId}')`,
    },
    GRAPH_BETA_BASE,
  );
  return assignment?.id;
}
