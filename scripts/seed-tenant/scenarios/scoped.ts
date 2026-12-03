// Someone who works within an Intune scope tag, next to policies they
// can't see — what scope-aware scanning (src/scan/merge.ts) is tested on:
//
// - a scope tag, "Berlin";
// - a Berlin policy, tagged Berlin only, and two Munich policies with
//   the Default tag only. Berlin and one Munich policy set the camera
//   differently; the other Munich policy sets a setting Berlin never does;
// - a user, in a group that holds the built-in "Policy and Profile
//   manager" role limited to the Berlin tag. Their password is printed
//   once, here, and nowhere else.
//
// Then: scan as someone who sees everything, sign in to IntuneAtlas as
// the scoped user and scan again. Munich must be kept, not recorded as
// removed — and the scoped user asking for a Munich policy by id shows
// whether Intune answers 403 or 404 for what's outside their scope.
import { randomBytes } from "node:crypto";
import { GRAPH_BETA_BASE, taggedName, type SeedClient } from "../client.js";
import { assignPolicy, createConfigurationPolicy, createTestGroup } from "../objects.js";
import { choiceSettingInstance, findFirstSimpleOrChoice, findSettingDefinitions, integerSettingInstance, isChoice } from "../settingsCatalog.js";

const ROLE = "Policy and Profile manager";
const DEFER_PATH = "./Device/Vendor/MSFT/Policy/Config/Update/DeferQualityUpdatesPeriodInDays";

export async function seedScoped(client: SeedClient): Promise<void> {
  const camera = await findFirstSimpleOrChoice(client, "Camera", "windows10");
  if (!isChoice(camera) || (camera.options?.length ?? 0) < 2) throw new Error(`"Camera" resolved to a setting without two options.`);
  const defer = (await findSettingDefinitions(client, "Defer")).find((d) => `${d.baseUri}${d.offsetUri}` === DEFER_PATH);
  if (!defer) throw new Error(`No setting definition with cspPath "${DEFER_PATH}".`);
  const [first, second] = camera.options!;

  const roles = await client.getAll<{ id: string; displayName: string }>("/deviceManagement/roleDefinitions?$select=id,displayName", GRAPH_BETA_BASE);
  const role = roles.find((r) => r.displayName.toLowerCase() === ROLE.toLowerCase());
  if (!role) throw new Error(`No Intune role named "${ROLE}" in this tenant.`);

  const org = await client.get<{ value: Array<{ verifiedDomains?: Array<{ name: string; isInitial?: boolean }> }> }>("/organization?$select=verifiedDomains");
  const domain = org.value[0]?.verifiedDomains?.find((d) => d.isInitial)?.name;
  if (!domain) throw new Error("Couldn't find the tenant's .onmicrosoft.com domain.");

  // The scope tag, and the policies on either side of it.
  const tag = await client.post<{ id: string }>("/deviceManagement/roleScopeTags", { displayName: taggedName("Berlin"), description: "" }, GRAPH_BETA_BASE);
  const tagId = tag?.id ?? "dry-run-tag-id";

  const devices = await createTestGroup(client, "scoped devices");
  const berlin = await createConfigurationPolicy(client, {
    name: `scoped Berlin (Camera = ${first.displayName})`,
    platforms: "windows10",
    settings: [choiceSettingInstance(camera.id, first.itemId)],
    roleScopeTagIds: [tagId],
  });
  const munich = await createConfigurationPolicy(client, {
    name: `scoped Munich (Camera = ${second.displayName})`,
    platforms: "windows10",
    settings: [choiceSettingInstance(camera.id, second.itemId)],
  });
  const munichOnly = await createConfigurationPolicy(client, {
    name: "scoped Munich (Defer quality updates = 7)",
    platforms: "windows10",
    settings: [integerSettingInstance(defer.id, 7)],
  });
  for (const policy of [berlin, munich, munichOnly]) await assignPolicy(client, policy.id, [{ kind: "group", groupId: devices.id }]);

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
  // Printed now: a later step can still fail, and the password exists nowhere else.
  console.log(`scoped: created ${upn}, password (shown once): ${password}`);
  const admins = await createTestGroup(client, "scoped admins (Berlin)");
  if (!client.dryRun) await addMemberAndAssign(client, admins.id, user.id, tagId, role.id);
  else console.log(`[dry-run] POST /groups/${admins.id}/members/$ref (the scoped user), then the role assignment`);


  console.log(`\nscoped: scope tag "${taggedName("Berlin")}" (${tagId}).`);
  console.log(`  Berlin, tagged Berlin:   "${berlin.name}" (${berlin.id})`);
  console.log(`  Munich, Default tag:     "${munich.name}" (${munich.id})`);
  console.log(`  Munich, Default tag:     "${munichOnly.name}" (${munichOnly.id})`);
  console.log(`  Scoped user: ${upn}`);
  console.log(`  Role: "${ROLE}", Berlin tag only, through "${admins.displayName}".`);
}

/**
 * Puts the user in the admins group and gives that group the role. A group
 * or user created a moment ago can answer 404 for a while (confirmed live:
 * adding the member failed right after both were created), so this waits it out.
 */
export async function addMemberAndAssign(client: SeedClient, groupId: string, userId: string, tagId: string, roleId: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await client.post(`/groups/${groupId}/members/$ref`, { "@odata.id": `https://graph.microsoft.com/v1.0/directoryObjects/${userId}` });
      break;
    } catch (err) {
      if (!(err instanceof Error && /failed: 404\b/.test(err.message)) || attempt === 12) throw err;
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  await client.post(
    "/deviceManagement/roleAssignments",
    {
      "@odata.type": "#microsoft.graph.deviceAndAppManagementRoleAssignment",
      displayName: taggedName("scoped Berlin"),
      description: "",
      members: [groupId],
      scopeType: "allDevicesAndLicensedUsers",
      resourceScopes: [],
      roleScopeTagIds: [tagId],
      "roleDefinition@odata.bind": `${GRAPH_BETA_BASE}/deviceManagement/roleDefinitions('${roleId}')`,
    },
    GRAPH_BETA_BASE,
  );
}
