import { isDeployed } from "./assignments.js";
import { isSideBySideProfileSetting } from "./profileSettings.js";
import { canOverlap } from "./targets.js";
import type { GroupDirectory, RawPolicy, SettingIndexEntry, SettingIndexSource, SettingIndexState, SettingSchema, SettingValueNode } from "./types.js";

interface IndexBucket {
  name: string;
  cspPath: string;
  category: string;
  platform: string;
  definitionId?: string;
  schemas?: Record<string, SettingSchema>;
  sources: SettingIndexSource[];
}

/**
 * Flattens every configuration policy's settings into one tenant-wide
 * index keyed by `settingDefinitionId::platform`, and flags a conflict
 * when ≥2 deployed sources disagree on the value. The merge/conflict
 * mechanic here has diverged from intuneatlas.jsx's original
 * buildSettingIndex (lines 616-669, keyed on `name::platform`) in the
 * one respect that matters most — this is no longer a straight port.
 * Baseline-derived states ("Differs from baseline" / "Staged" / "Dismissed")
 * don't exist yet — that's phase 3.
 *
 * Keyed on settingDefinitionId, not cspPath or name: a display name
 * isn't guaranteed unique (confirmed against a live tenant's catalog),
 * and neither is cspPath — Graph's definition-level cspPath is a
 * template (`{0}`/`[{0}]` placeholders for collection items), so
 * distinct sibling definitions in a parameterized group can share the
 * literal same displayed path string (confirmed live: 16 real
 * collisions between different, fully-populated settingDefinitionIds in
 * a ~2,000-definition sample, e.g. an app-level and a Safari-specific
 * camera-permission setting both rendering as
 * "Privacy/PermissionDefaults/{0}/Camera"). settingDefinitionId is the
 * one field Graph actually guarantees unique per setting — it's the
 * literal id used to look the definition up — and it's always populated
 * on RawSetting, no empty-field risk the way cspPath has (~20% of a
 * live sample, mostly macOS/iOS preference-domain settings, had an
 * empty baseUri). cspPath stays on the index purely for display.
 */
export function buildSettingIndex(policies: RawPolicy[], groups?: GroupDirectory, options: { conflicts?: boolean } = {}): SettingIndexEntry[] {
  const buckets = new Map<string, IndexBucket>();

  for (const policy of policies) {
    const deployed = isDeployed(policy.assignments);

    for (const setting of policy.settings) {
      const key = `${setting.settingDefinitionId}::${policy.platform}`;
      if (!buckets.has(key)) {
        buckets.set(key, {
          name: setting.name,
          cspPath: setting.cspPath,
          category: setting.category,
          platform: policy.platform,
          // The schema belongs to the definition, not to any one policy —
          // but which sub-settings it covers depends on what each policy's
          // value actually touches, so later policies add to it below.
          ...(setting.schemas ? { definitionId: setting.settingDefinitionId, schemas: { ...setting.schemas } } : {}),
          sources: [],
        });
      }
      const bucket = buckets.get(key)!;
      if (setting.schemas && bucket.schemas) Object.assign(bucket.schemas, setting.schemas);
      bucket.sources.push({
        policyId: policy.id,
        policyName: policy.name,
        value: setting.value,
        deployed,
        ...(setting.structured ? { structured: setting.structured } : {}),
        targets: policy.assignments,
      });
    }
  }

  return Array.from(buckets.entries())
    .map(([key, bucket]) => {
      // Off for the whole list (compliance), or for this kind of setting (one of a Wi-Fi profile, see profileSettings.ts).
      const { values, conflict, state } = summarizeSources(bucket.sources, groups, isSideBySideProfileSetting(key) ? { conflicts: false } : options);

      return {
        key,
        name: bucket.name,
        cspPath: bucket.cspPath,
        category: bucket.category,
        platform: bucket.platform,
        values,
        sources: bucket.sources,
        conflict,
        state,
        ...(bucket.schemas ? { definitionId: bucket.definitionId, schemas: bucket.schemas } : {}),
        recs: [],
      };
    })
    .sort(
      (a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key),
    );
}

/**
 * What a set of policies setting the same setting adds up to: the
 * distinct values, whether they conflict, and the state before any
 * baseline is applied. Used for the whole tenant and again for any
 * narrower set of policies (the ones reaching one group).
 *
 * A conflict takes two assigned policies with different values that can
 * reach the same group (see canOverlap). The same setting with different
 * values in policies for different groups is not one — that is how rings
 * and departments are meant to work. Policies whose targets aren't known
 * (a scan stored before targets were kept) are treated as able to
 * overlap, which is what was assumed about every pair before.
 *
 * `conflicts: false` is for compliance settings, where differing values
 * never conflict: Intune checks a device against each compliance policy
 * on its own, so the strictest simply wins.
 */
export function summarizeSources(
  sources: SettingIndexSource[],
  groups?: GroupDirectory,
  options: { conflicts?: boolean } = {},
): { values: string[]; conflict: boolean; state: SettingIndexState } {
  const deployedSources = sources.filter((s) => s.deployed);
  const deployedValues = Array.from(new Set(deployedSources.map((s) => s.value)));
  // What reaches devices comes first — values[0] is read as the effective value everywhere —
  // followed by anything only an unassigned policy holds.
  const values = Array.from(new Set([...deployedValues, ...sources.map((s) => s.value)]));
  // Only policies that are assigned can disagree with each other: an unassigned one reaches nothing.
  const conflict = options.conflicts !== false && deployedSources.some((a, i) =>
    deployedSources.slice(i + 1).some((b) => disagree(a, b) && (!a.targets || !b.targets || canOverlap(a.targets, b.targets, groups))),
  );

  let state: SettingIndexState = "Not checked";
  if (conflict) state = "Conflict";
  else if (deployedSources.length === 0) state = "Not assigned";
  return { values, conflict, state };
}

/**
 * Whether two policies set a setting differently, the way Intune decides
 * it: per CSP node. A group's sub-settings are each a node of their own,
 * so two policies that set different sub-settings of the same group, and
 * the shared ones alike, don't conflict — only a sub-setting both set,
 * to different values, does. The same goes for a collection whose
 * instances are each a node named by one of their values: policies that
 * each add a printer of their own don't conflict. Without the structure, the values as shown.
 */
function disagree(a: SettingIndexSource, b: SettingIndexSource): boolean {
  const left = a.structured && nodesOf(a.structured);
  const right = b.structured && nodesOf(b.structured);
  if (!left || !right) return a.value !== b.value;
  for (const [path, value] of left) {
    if (right.has(path) && right.get(path) !== value) return true;
  }
  return false;
}

/** Every node a value sets, by its path of definition ids — or undefined where a part of it isn't known. */
function nodesOf(node: SettingValueNode, prefix = "", into = new Map<string, string>()): Map<string, string> | undefined {
  const path = `${prefix}/${node.definitionId}`;
  switch (node.kind) {
    case "simple":
      into.set(path, JSON.stringify(node.value));
      return into;
    case "choice":
      into.set(path, node.optionId);
      for (const child of node.children ?? []) if (!nodesOf(child, path, into)) return undefined;
      return into;
    // A list is written as one node, whole.
    case "simpleCollection":
      into.set(path, JSON.stringify([...node.items].map(String).sort()));
      return into;
    case "choiceCollection":
      into.set(path, JSON.stringify(node.items.map((item) => item.optionId).sort()));
      return into;
    case "group":
      for (const child of node.children) if (!nodesOf(child, path, into)) return undefined;
      return into;
    case "groupCollection": {
      // Instances that are each a CSP node of their own, named by one of their values (a printer by its
      // shared id): a node per instance. Two policies adding different printers set different nodes; the
      // same printer set up differently in two is the same node, twice.
      const names = node.keyedBy ? node.groups.map((group) => group.find((child) => child.definitionId === node.keyedBy)) : [];
      if (node.keyedBy && names.every((name) => name?.kind === "simple")) {
        for (const [i, group] of node.groups.entries()) {
          const instance = `${path}[${JSON.stringify((names[i] as { value: unknown }).value)}]`;
          for (const child of group) if (!nodesOf(child, instance, into)) return undefined;
        }
        return into;
      }
      // One instance (WHfB's per-tenant group, say): its sub-settings, each a node. More than one: the list, whole.
      if (node.groups.length === 1) {
        for (const child of node.groups[0]) if (!nodesOf(child, path, into)) return undefined;
        return into;
      }
      into.set(path, JSON.stringify(node.groups));
      return into;
    }
    case "unknown":
      return undefined;
  }
}
