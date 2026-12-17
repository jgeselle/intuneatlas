import { GRAPH_BETA_BASE } from "../config.js";
import { graphGet, graphGetAll } from "../graph.js";

/**
 * The scope tags a new policy can be given by the person about to create
 * it, and the ones to start from.
 *
 * Intune accepts only tags the creating person's role covers — none at
 * all is refused for someone who works within scope tags, and so is
 * Default added to theirs — and nothing in Graph says which those are to
 * that person: listing scope tags and reading their own role assignment
 * both answer 403 unless their role may read roles (confirmed live, with
 * the built-in Policy and Profile manager role). What they can be told:
 *
 * - whether their role is scoped at all (`scopedForResource`);
 * - the tags on the policies they can see, each of which carries at
 *   least one of theirs;
 * - any tag's name, by id (`getRoleScopeTagsById`).
 *
 * So someone not scoped is offered every tag, starting from Default as
 * Intune does. Someone scoped is offered the tags on the policies they
 * see, starting from the ones certain to be theirs — the only tag of a
 * policy they can see. One they pick that isn't theirs Intune refuses,
 * and the refusal names it.
 *
 * All of it needs the optional DeviceManagementRBAC.Read.All permission.
 * Without it — or for a tenant with no scope tags of its own — nothing is
 * offered, and a policy is created as before.
 */
export interface ScopeTagChoices {
  tags: Array<{ id: string; name: string }>;
  preselected: string[];
}

const NONE: ScopeTagChoices = { tags: [], preselected: [] };
const DEFAULT_TAG = "0";

interface GraphTag {
  id: string;
  displayName: string;
}

export async function fetchScopeTagChoices(token: string): Promise<ScopeTagChoices> {
  let scoped: boolean;
  try {
    scoped = (await graphGet<{ value: boolean }>(token, "/deviceManagement/scopedForResource(resource='DeviceConfigurations')", GRAPH_BETA_BASE)).value === true;
  } catch {
    // The app registration can't read role-based access at all.
    return NONE;
  }

  let tags: GraphTag[];
  let preselected: string[];
  try {
    if (!scoped) {
      tags = await graphGetAll<GraphTag>(token, "/deviceManagement/roleScopeTags?$select=id,displayName", GRAPH_BETA_BASE);
      preselected = [DEFAULT_TAG];
    } else {
      const lists = await Promise.all(
        ["configurationPolicies", "deviceCompliancePolicies", "compliancePolicies"].map((collection) =>
          graphGetAll<{ roleScopeTagIds?: string[] }>(token, `/deviceManagement/${collection}?$select=id,roleScopeTagIds`, GRAPH_BETA_BASE).catch(() => []),
        ),
      );
      const seen = lists.flat().map((policy) => policy.roleScopeTagIds ?? []);
      const ids = [...new Set(seen.flat())];
      if (ids.length === 0) return NONE;
      const named = await graphPost<{ value: GraphTag[] }>(token, "/deviceManagement/roleScopeTags/getRoleScopeTagsById", { roleScopeTagIds: ids });
      tags = named.value;
      preselected = [...new Set(seen.filter((own) => own.length === 1).flat())];
    }
  } catch {
    return NONE;
  }

  // A tenant with only Default has nothing to choose.
  if (!tags.some((tag) => tag.id !== DEFAULT_TAG)) return NONE;
  const known = new Set(tags.map((tag) => tag.id));
  return {
    tags: tags.map((tag) => ({ id: tag.id, name: tag.displayName })).sort((a, b) => Number(a.id !== DEFAULT_TAG) - Number(b.id !== DEFAULT_TAG) || a.name.localeCompare(b.name)),
    preselected: preselected.filter((id) => known.has(id)),
  };
}

/** A read that Graph wants as a POST: an action that takes ids and returns names, and changes nothing. */
async function graphPost<T>(token: string, path: string, body: unknown): Promise<T> {
  const response = await fetch(`${GRAPH_BETA_BASE}${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`Graph POST ${path} failed: ${response.status}`);
  return (await response.json()) as T;
}

/** What a request may name as scope tags: Intune's ids are numbers, as strings. Anything else is no choice at all. */
export function scopeTagIdsFrom(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const ids = value.filter((id): id is string => typeof id === "string" && /^\d{1,9}$/.test(id));
  return ids.length === value.length ? [...new Set(ids)] : undefined;
}
