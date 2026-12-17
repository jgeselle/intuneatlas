import { GRAPH_BETA_BASE } from "../config.js";
import { graphGetAll } from "../graph.js";
import { mapAssignmentTargets } from "./assignments.js";
import { asComplianceInstance } from "./complianceCatalog.js";
import { primeDefinitions, resolveDeclaredSchemas, resolveSettingDefinitionOrStandIn, type ResolvedDefinition } from "./settingDefinitions.js";
import { renderNode, type GraphSettingInstance } from "./settingValue.js";
import type { RawPolicy, RawSetting, SettingSchema, SettingValueNode } from "./types.js";

interface GraphPolicy {
  id: string;
  name: string;
  platforms: string;
  assignments?: Array<{ target: { "@odata.type": string; groupId?: string } }>;
}

interface GraphSetting {
  settingInstance: GraphSettingInstance;
  /** Present when asked for with $expand: the setting's own definition and those of the sub-settings it holds. */
  settingDefinitions?: unknown[];
}

export function fetchConfigurationPolicies(token: string): Promise<RawPolicy[]> {
  return fetchCatalogPolicies(token, "configurationPolicies");
}

/**
 * Policies made of Settings Catalog setting instances. Two collections
 * are built this way: configuration policies, and the compliance
 * policies Intune uses for Linux — the same resource shape, settings
 * route and assignments (confirmed live), with definitions in a catalog
 * of their own, which is what marking their ids takes care of (see
 * complianceCatalog.ts).
 */
export async function fetchCatalogPolicies(token: string, collection: "configurationPolicies" | "compliancePolicies"): Promise<RawPolicy[]> {
  // Confirmed live against a real tenant: this resource 404s on v1.0
  // ("Resource not found for the segment 'configurationPolicies'") — it's
  // still beta-only, same as setting-definition resolution below.
  const policies = await graphGetAll<GraphPolicy>(token, `/deviceManagement/${collection}?$select=id,name,platforms&$expand=assignments`, GRAPH_BETA_BASE);

  return Promise.all(
    policies.map(async (policy) => ({
      id: policy.id,
      name: policy.name,
      platform: policy.platforms,
      assignments: mapAssignmentTargets(policy.assignments),
      settings: await fetchPolicySettings(token, collection, policy.id),
    })),
  );
}

async function fetchPolicySettings(token: string, collection: "configurationPolicies" | "compliancePolicies", policyId: string): Promise<RawSetting[]> {
  // Confirmed live on both collections: with $expand=settingDefinitions each setting arrives with its
  // definition and those of every sub-setting it holds — the same objects a lookup by id returns. That
  // turns "one request per distinct definition in the tenant" into none at all for what policies set.
  const graphSettings = await graphGetAll<GraphSetting>(token, `/deviceManagement/${collection}/${policyId}/settings?$expand=settingDefinitions&$top=1000`, GRAPH_BETA_BASE);
  const catalog = collection === "compliancePolicies" ? "complianceSettings" : "configurationSettings";
  for (const setting of graphSettings) if (Array.isArray(setting.settingDefinitions)) primeDefinitions(catalog, setting.settingDefinitions);
  return resolveSettingInstances(token, collection, graphSettings);
}

/**
 * A policy's settings as Graph returned them, resolved into what the rest
 * of the tool works with — in the same order, one for one. Separate from
 * the fetch so a caller that already holds the raw list (a push, which
 * has to send that same list back) reads values exactly the way a scan does.
 */
export function resolveSettingInstances(
  token: string,
  collection: "configurationPolicies" | "compliancePolicies",
  graphSettings: Array<{ settingInstance: GraphSettingInstance }>,
): Promise<RawSetting[]> {
  return Promise.all(
    graphSettings.map(async (graphSetting) => {
      const settingInstance = collection === "compliancePolicies" ? asComplianceInstance(graphSetting.settingInstance) : graphSetting.settingInstance;
      const definition = await resolveSettingDefinitionOrStandIn(token, settingInstance.settingDefinitionId);
      const schemas: Record<string, SettingSchema> = {};
      const structured = await buildNode(token, settingInstance, definition, schemas);
      await resolveDeclaredSchemas(token, schemas);
      return {
        settingDefinitionId: settingInstance.settingDefinitionId,
        name: definition.name,
        cspPath: definition.cspPath,
        category: definition.category,
        value: renderNode(structured),
        structured,
        schemas,
      };
    }),
  );
}

/**
 * Turns Graph's setting instance into a SettingValueNode tree — simple,
 * choice, collection and group/group-collection settings, plus a choice
 * value's own dependent children (a distinct mechanism from group
 * settings — see the comment on
 * GraphSettingInstance.choiceSettingValue.children). Confirmed against a
 * live tenant (Attack Surface Reduction Rules for groups; a real
 * "Block Flash activation" + dependent "Block Flash Action" pair for
 * choice children) that both are a flat one-level-deep children array,
 * not arbitrarily nested, but the recursion handles deeper nesting too
 * if a real tenant ever has it.
 *
 * Choice values come back from Graph as opaque `{definitionId}_{index}`
 * strings, not human-readable text — resolved through the definition's
 * options map when available, falling back to the raw id otherwise (never
 * crashes on an unresolvable value; baseline rules just won't match it).
 *
 * Every definition touched along the way lands in `schemas`, so whoever
 * holds the tree also holds what each node in it is allowed to be.
 */
async function buildNode(
  token: string,
  instance: GraphSettingInstance,
  definition: ResolvedDefinition,
  schemas: Record<string, SettingSchema>,
): Promise<SettingValueNode> {
  const definitionId = instance.settingDefinitionId;
  const name = definition.name;
  const option = (itemId: string) => ({ optionId: itemId, label: definition.options?.get(itemId) ?? itemId });
  const children = (instances: GraphSettingInstance[]) =>
    Promise.all(
      instances.map(async (child) => buildNode(token, child, await resolveSettingDefinitionOrStandIn(token, child.settingDefinitionId), schemas)),
    );
  const done = (node: SettingValueNode): SettingValueNode => {
    // A definition that didn't declare its own shape takes it from the value it actually holds.
    schemas[definitionId] = definition.schema.kind === "unknown" ? { ...definition.schema, kind: node.kind } : definition.schema;
    return node;
  };

  if (instance.simpleSettingValue) {
    return done({ kind: "simple", definitionId, name, value: scalar(instance.simpleSettingValue.value) });
  }
  if (instance.choiceSettingValue) {
    const nested = instance.choiceSettingValue.children;
    return done({
      kind: "choice",
      definitionId,
      name,
      ...option(instance.choiceSettingValue.value),
      ...(nested?.length ? { children: await children(nested) } : {}),
    });
  }
  if (instance.simpleSettingCollectionValue) {
    return done({ kind: "simpleCollection", definitionId, name, items: instance.simpleSettingCollectionValue.map((v) => scalar(v.value)) });
  }
  if (instance.choiceSettingCollectionValue) {
    return done({ kind: "choiceCollection", definitionId, name, items: instance.choiceSettingCollectionValue.map((v) => option(v.value)) });
  }
  if (instance.groupSettingValue) {
    return done({ kind: "group", definitionId, name, children: await children(instance.groupSettingValue.children) });
  }
  if (instance.groupSettingCollectionValue) {
    const groups = await Promise.all(instance.groupSettingCollectionValue.map((group) => children(group.children)));
    // By now every sub-setting these instances hold is in `schemas`.
    const keyedBy = groups.flat().find((child) => schemas[child.definitionId]?.namesInstance)?.definitionId;
    return done({ kind: "groupCollection", definitionId, name, groups, ...(keyedBy ? { keyedBy } : {}) });
  }
  return done({ kind: "unknown", definitionId, name });
}

function scalar(value: unknown): string | number | boolean {
  return typeof value === "number" || typeof value === "boolean" ? value : String(value);
}

// Kept as this module's export too: it's where every caller has always found it.
export { renderNode };
