// Deletes every object this toolkit created — anything whose name starts
// with TEST_TAG — and nothing else. Filters client-side rather than via
// OData $filter: configurationPolicies is a beta resource with unclear
// $filter support on `name`, and client-side filtering sidesteps that
// entirely at the cost of listing everything first, which is cheap for a
// dedicated test tenant.
import { GRAPH_BETA_BASE, TEST_TAG, type SeedClient } from "./client.js";

interface NamedObject {
  id: string;
  name?: string;
  displayName?: string;
}

function isTagged(obj: NamedObject): boolean {
  return (obj.name ?? obj.displayName ?? "").startsWith(TEST_TAG);
}

export async function teardown(client: SeedClient): Promise<void> {
  // Role assignments first: a scope tag still in use can't be deleted.
  const roleAssignments = (await client.getAll<NamedObject>("/deviceManagement/roleAssignments?$select=id,displayName", GRAPH_BETA_BASE)).filter(isTagged);
  for (const assignment of roleAssignments) await client.del(`/deviceManagement/roleAssignments/${assignment.id}`, GRAPH_BETA_BASE);
  console.log(`teardown: deleted ${roleAssignments.length} Intune role ${roleAssignments.length === 1 ? "assignment" : "assignments"}.`);

  const policies = await client.getAll<NamedObject>("/deviceManagement/configurationPolicies", GRAPH_BETA_BASE);
  const taggedPolicies = policies.filter(isTagged);
  for (const policy of taggedPolicies) {
    await client.del(`/deviceManagement/configurationPolicies/${policy.id}`, GRAPH_BETA_BASE);
  }
  console.log(`teardown: deleted ${taggedPolicies.length} configuration ${taggedPolicies.length === 1 ? "policy" : "policies"}.`);

  const adminTemplates = (await client.getAll<NamedObject>("/deviceManagement/groupPolicyConfigurations?$select=id,displayName", GRAPH_BETA_BASE)).filter(isTagged);
  for (const profile of adminTemplates) await client.del(`/deviceManagement/groupPolicyConfigurations/${profile.id}`, GRAPH_BETA_BASE);
  console.log(`teardown: deleted ${adminTemplates.length} Administrative Templates ${adminTemplates.length === 1 ? "profile" : "profiles"}.`);

  const legacyConfigs = await client.getAll<NamedObject>("/deviceManagement/deviceConfigurations?$select=id,displayName");
  const taggedLegacyConfigs = legacyConfigs.filter(isTagged);
  for (const config of taggedLegacyConfigs) {
    await client.del(`/deviceManagement/deviceConfigurations/${config.id}`);
  }
  console.log(
    `teardown: deleted ${taggedLegacyConfigs.length} legacy device configuration ${taggedLegacyConfigs.length === 1 ? "profile" : "profiles"}.`,
  );

  const compliancePolicies = (await client.getAll<NamedObject>("/deviceManagement/deviceCompliancePolicies?$select=id,displayName", GRAPH_BETA_BASE)).filter(isTagged);
  for (const policy of compliancePolicies) {
    await client.del(`/deviceManagement/deviceCompliancePolicies/${policy.id}`, GRAPH_BETA_BASE);
  }
  // The Settings Catalog kind of compliance policy (Linux) lives in its own collection.
  const catalogCompliancePolicies = (await client.getAll<NamedObject>("/deviceManagement/compliancePolicies", GRAPH_BETA_BASE)).filter(isTagged);
  for (const policy of catalogCompliancePolicies) {
    await client.del(`/deviceManagement/compliancePolicies/${policy.id}`, GRAPH_BETA_BASE);
  }
  const complianceCount = compliancePolicies.length + catalogCompliancePolicies.length;
  console.log(`teardown: deleted ${complianceCount} compliance ${complianceCount === 1 ? "policy" : "policies"}.`);

  // After the policies that were assigned through them.
  const filters = (await client.getAll<NamedObject>("/deviceManagement/assignmentFilters?$select=id,displayName", GRAPH_BETA_BASE)).filter(isTagged);
  for (const filter of filters) await client.del(`/deviceManagement/assignmentFilters/${filter.id}`, GRAPH_BETA_BASE);
  console.log(`teardown: deleted ${filters.length} assignment ${filters.length === 1 ? "filter" : "filters"}.`);

  // After the policies: a scope tag still on a policy can't be deleted.
  const scopeTags = (await client.getAll<NamedObject>("/deviceManagement/roleScopeTags?$select=id,displayName", GRAPH_BETA_BASE)).filter(isTagged);
  for (const tag of scopeTags) await client.del(`/deviceManagement/roleScopeTags/${tag.id}`, GRAPH_BETA_BASE);
  console.log(`teardown: deleted ${scopeTags.length} scope ${scopeTags.length === 1 ? "tag" : "tags"}.`);

  const users = (await client.getAll<NamedObject>("/users?$select=id,displayName")).filter(isTagged);
  for (const user of users) await client.del(`/users/${user.id}`);
  console.log(`teardown: deleted ${users.length} ${users.length === 1 ? "user" : "users"}.`);

  const groups = await client.getAll<NamedObject>("/groups?$select=id,displayName");
  const taggedGroups = groups.filter(isTagged);
  for (const group of taggedGroups) {
    await client.del(`/groups/${group.id}`);
  }
  console.log(`teardown: deleted ${taggedGroups.length} ${taggedGroups.length === 1 ? "group" : "groups"}.`);
}
