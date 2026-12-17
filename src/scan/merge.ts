import { GRAPH_BETA_BASE } from "../config.js";
import { graphGet } from "../graph.js";
import { TENANT_COMPLIANCE_POLICY_ID } from "./compliancePolicies.js";
import { isComplianceDefinition } from "./complianceSettings.js";
import { conflictsApplyTo } from "./conflictRules.js";
import { summarizeSources } from "./index.js";
import type { ScanReport } from "./report.js";
import type { GroupDirectory, SettingIndexEntry } from "./types.js";
import type { PolicyKind } from "./visibility.js";
import { graphAnswered } from "../graphError.js";

/**
 * A scan shows what the person who ran it can see — with Intune scope
 * tags, maybe only part of the tenant. So a scan doesn't replace the
 * stored report; it refreshes its part:
 *
 * - every policy the scan saw is taken as it is now;
 * - a policy it didn't see is kept as it was, with the date it was last
 *   seen — unless it's gone from Intune (see policiesGone);
 * - every setting's conflicts and state are worked out again from the
 *   policies it ends up with.
 *
 * What is stored is the result, so the history between two stored scans
 * holds only what really changed: a policy carried over is the same in
 * both, and one that's gone shows as removed.
 */
export function mergeScans(previous: ScanReport, current: ScanReport, gone: ReadonlySet<string>): ScanReport {
  const previousPolicies = policiesOf(previous);
  const currentPolicies = current.policies ?? policiesOf(current);
  const carried = new Set(Object.keys(previousPolicies).filter((id) => !(id in currentPolicies) && !gone.has(id)));
  if (carried.size === 0) return { ...current, policies: currentPolicies };

  const groups = mergeGroups(previous.groups, current.groups);
  const settings = new Map<string, SettingIndexEntry>(current.settings.map((entry) => [entry.key, entry]));
  for (const old of previous.settings) {
    const kept = old.sources.filter((source) => carried.has(source.policyId));
    if (kept.length === 0) continue;
    const now = settings.get(old.key);
    settings.set(old.key, {
      ...(now ?? old),
      sources: [...(now?.sources ?? []), ...kept],
      // The current scan's schemas describe the setting as Intune does now; the older ones fill in what only a carried policy touches.
      ...(old.schemas || now?.schemas ? { definitionId: now?.definitionId ?? old.definitionId, schemas: { ...old.schemas, ...now?.schemas } } : {}),
      recs: [],
    });
  }
  const merged = Array.from(settings.values())
    .map((entry) => ({ ...entry, ...summarizeSources(entry.sources, groups, { conflicts: conflictsApplyTo(entry) }) }))
    .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key));

  const policies = { ...currentPolicies };
  for (const id of carried) policies[id] = previousPolicies[id];
  const count = (kind: PolicyKind) => Object.values(policies).filter((p) => p.kind === kind).length;

  return {
    ...current,
    ...(current.tenantName ?? previous.tenantName ? { tenantName: current.tenantName ?? previous.tenantName } : {}),
    policyCount: count("catalog"),
    legacyPolicyCount: count("legacy"),
    settingCount: merged.length,
    conflictCount: merged.filter((entry) => entry.conflict).length,
    settings: merged,
    compliancePolicies: [...current.compliancePolicies, ...previous.compliancePolicies.filter((p) => carried.has(p.id))],
    enrollmentConfigurations: [...current.enrollmentConfigurations, ...previous.enrollmentConfigurations.filter((p) => carried.has(p.id))],
    ...(previous.baselineDefinitions || current.baselineDefinitions
      ? {
          baselineDefinitions: {
            schemas: { ...previous.baselineDefinitions?.schemas, ...current.baselineDefinitions?.schemas },
            info: { ...previous.baselineDefinitions?.info, ...current.baselineDefinitions?.info },
          },
        }
      : {}),
    ...(groups ? { groups } : {}),
    policies,
  };
}

/**
 * The policies a report holds, by id. A scan stored before kinds were
 * kept is read as well as it can be: compliance and enrollment policies
 * are known by their lists; any other policy is a configuration one, and
 * told apart no further — when it's missing, both places are asked.
 */
export function policiesOf(report: ScanReport): Record<string, { kind: PolicyKind; seenAt: string }> {
  if (report.policies) return report.policies;
  const policies: Record<string, { kind: PolicyKind; seenAt: string }> = {};
  const add = (id: string, kind: PolicyKind) => (policies[id] ??= { kind, seenAt: report.scannedAt });
  for (const p of report.compliancePolicies) add(p.id, "compliance");
  for (const p of report.enrollmentConfigurations) add(p.id, "enrollment");
  for (const entry of report.settings) {
    for (const source of entry.sources) add(source.policyId, isComplianceDefinition(entry.definitionId) ? "compliance" : "catalog");
  }
  return policies;
}

function mergeGroups(previous: GroupDirectory | undefined, current: GroupDirectory | undefined): GroupDirectory | undefined {
  if (!previous || !current) return current ?? previous;
  return {
    available: current.available || previous.available,
    names: { ...previous.names, ...current.names },
    contains: { ...previous.contains, ...current.contains },
    ...(previous.filters || current.filters ? { filters: { ...previous.filters, ...current.filters } } : {}),
  };
}

/** Where each kind of policy is asked for by id. Configuration policies are asked for in both places a stored scan may not tell apart. */
const PATHS: Record<PolicyKind, Array<{ path: string; beta?: boolean }>> = {
  catalog: [{ path: "configurationPolicies", beta: true }, { path: "deviceConfigurations" }],
  legacy: [{ path: "deviceConfigurations" }, { path: "configurationPolicies", beta: true }],
  adminTemplate: [{ path: "groupPolicyConfigurations", beta: true }],
  compliance: [{ path: "deviceCompliancePolicies", beta: true }, { path: "compliancePolicies", beta: true }],
  enrollment: [{ path: "deviceEnrollmentConfigurations" }],
};

/**
 * Of the policies the stored report has and a new scan didn't see, the
 * ones that are gone from Intune — not merely outside what the scanner
 * may see. Each is asked for by id: gone only when every place it could
 * be says it doesn't exist. Any other answer keeps it. A kind the scanner
 * couldn't read at all isn't asked about: none of it was seen.
 *
 * Confirmed live, as someone whose Intune role covers one scope tag:
 * a policy outside it answers 400 ConditionNotMet ("Resource does not
 * contain a tag allowed by the current role"), and an id that doesn't
 * exist answers 400 ResourceNotFound — not 404. Both are taken as
 * "doesn't exist", 404 too.
 */
export async function policiesGone(token: string, previous: ScanReport, current: ScanReport, concurrency = 8): Promise<Set<string>> {
  const previousPolicies = policiesOf(previous);
  const currentPolicies = current.policies ?? policiesOf(current);
  const unreadable = new Set(current.unreadable ?? []);
  const missing = Object.entries(previousPolicies).filter(([id, p]) => !(id in currentPolicies) && !unreadable.has(p.kind));

  const gone = new Set<string>();
  let next = 0;
  const worker = async () => {
    while (next < missing.length) {
      const [id, { kind }] = missing[next++];
      // The tenant-wide compliance settings aren't a policy to ask for: readable at all, the scan would have them.
      if (id === TENANT_COMPLIANCE_POLICY_ID) continue;
      if (await isGone(token, id, PATHS[kind])) gone.add(id);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, missing.length) }, worker));
  return gone;
}

const doesNotExist = (err: unknown) =>
  graphAnswered(err, 404) || (graphAnswered(err, 400) && err.body.includes('"ResourceNotFound"'));

async function isGone(token: string, id: string, places: Array<{ path: string; beta?: boolean }>): Promise<boolean> {
  for (const place of places) {
    try {
      await graphGet(token, `/deviceManagement/${place.path}/${encodeURIComponent(id)}?$select=id`, ...(place.beta ? [GRAPH_BETA_BASE] : []));
      return false;
    } catch (err) {
      if (!doesNotExist(err)) return false;
    }
  }
  return true;
}

/** A new scan, set into the stored one before it: what it saw, and the rest as it was last seen. */
export async function mergeWithPrevious(token: string, previous: ScanReport | undefined, current: ScanReport): Promise<ScanReport> {
  if (!previous || previous.tenant !== current.tenant) return current;
  return mergeScans(previous, current, await policiesGone(token, previous, current));
}
