import { applyBaselines, findUncoveredEntries, type BaselineDefinitions } from "../baselines/evaluate.js";
import { loadCatalog, resolveBaselineDefinitions } from "./settingDefinitions.js";
import { definitionIdsIn } from "./settingValue.js";
import { fetchAssignmentFilters, fetchGroupDirectory } from "./groups.js";
import { groupIdsIn } from "./targets.js";
import type { GroupDirectory } from "./types.js";
import { normalizeState } from "./states.js";
import type { BaselineRule } from "../baselines/types.js";
import { fetchAdminTemplates } from "./adminTemplates.js";
import { fetchCompliancePolicies } from "./compliancePolicies.js";
import { inComplianceCatalog } from "./complianceCatalog.js";
import { complianceDefinitions, isComplianceDefinition } from "./complianceSettings.js";
import { fetchConfigurationPolicies } from "./configurationPolicies.js";
import { fetchLegacyDeviceConfigurations } from "./deviceConfigurations.js";
import { fetchEnrollmentConfigurations } from "./enrollmentConfigurations.js";
import { buildSettingIndex } from "./index.js";
import { fetchTenantDisplayName } from "./organization.js";
import { countNotScanned, type NotScanned } from "./notScanned.js";
import type { PolicyKind } from "./visibility.js";
import { graphAnswered } from "../graphError.js";

/** A tenant known by its id — a report read from a file may name it by a domain instead. */
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ScanReport {
  scannedAt: string;
  flow: string;
  tenant: string;
  /** Friendly "Org Name (domain.onmicrosoft.com)" for display — `tenant` above stays the raw --tenant value used for auth/storage lookups. Undefined if Graph didn't return one (never blocks a scan over it). */
  tenantName?: string;
  policyCount: number;
  /** Legacy deviceConfigurations profiles that contributed at least one mapped setting — see src/scan/deviceConfigurations.ts for exactly what's covered. */
  legacyPolicyCount: number;
  settingCount: number;
  conflictCount: number;
  /**
   * 0 on a report straight out of buildReport() — baseline judgment isn't
   * a tenant fact, so scanning alone can't produce it. Real once
   * applyBaselinesToReport() has run.
   */
  belowBaselineCount: number;
  /**
   * Every setting in the tenant: Settings Catalog (and mapped legacy)
   * settings, and — told apart by their definition id, see
   * isComplianceDefinition — what compliance policies configure.
   */
  settings: ReturnType<typeof buildSettingIndex>;
  compliancePolicies: Awaited<ReturnType<typeof fetchCompliancePolicies>>["policies"];
  enrollmentConfigurations: Awaited<ReturnType<typeof fetchEnrollmentConfigurations>>;
  /**
   * Definitions the loaded baselines mention that no policy in the tenant
   * uses, looked up during the scan so a "Missing" setting has a name, a
   * path and readable values. Tenant-independent facts about Intune's
   * catalog — not a judgment — which is why a scan may carry them.
   */
  baselineDefinitions?: BaselineDefinitions;
  /** Names and nesting of the groups policies are assigned to — absent on scans stored before this was read. */
  groups?: GroupDirectory;
  /** Set on a report narrowed to one group (see scopeToGroup): every policy left in it reaches that group. */
  scopedToGroup?: string;
  /**
   * Every policy in the report, by id: which kind it is and when a scan
   * last saw it. A scan by someone who sees only part of the tenant
   * refreshes their part; the rest keeps the date it was last seen (see
   * scan/merge.ts). Absent on scans stored before this was kept.
   */
  policies?: Record<string, { kind: PolicyKind; seenAt: string }>;
  /** Kinds of policy this scan wasn't allowed to read — the scanner's Intune role has no read access to them. */
  unreadable?: PolicyKind[];
  /** Policies this scan doesn't read at all, counted — absent when there are none (see scan/notScanned.ts). */
  notScanned?: NotScanned;
}

/** Whether Graph refused a list outright: the signed-in person's Intune role can't read that kind of policy. */
const denied = (err: unknown) => graphAnswered(err, 403);

/**
 * Pulls raw tenant facts from Graph and merges them — nothing baseline-
 * related. What a setting's value is, who sets it, whether it conflicts,
 * whether it's deployed: all real, live tenant state. Whether that state
 * satisfies some baseline rule isn't a tenant fact at all — it's a purely
 * local judgment call over rules you chose to load, which is exactly why
 * it doesn't belong in here (see applyBaselinesToReport below). Keeping
 * scanning and evaluation apart means changing which baselines are active
 * never needs a rescan: it's just re-running a pure, local function over
 * facts already on disk.
 */
export async function buildReport(token: string, flow: string, tenant: string, baselineDefinitionIds: string[] = []): Promise<ScanReport> {
  // First, so nothing below asks for a definition the catalog is about to bring anyway.
  await loadCatalog(token, (message) => console.error(message));
  // A kind the scanner's Intune role can't read is left out of their scan rather than failing it.
  const unreadable: PolicyKind[] = [];
  const readable = <T>(kind: PolicyKind, read: Promise<T>, none: T): Promise<T> =>
    read.catch((err: unknown) => {
      if (!denied(err)) throw err;
      unreadable.push(kind);
      return none;
    });
  let otherProfiles = 0;
  let legacyIds: string[] = [];
  const [policies, legacyPolicies, adminTemplates, compliance, enrollmentConfigurations, tenantName, notRead] = await Promise.all([
    readable("catalog", fetchConfigurationPolicies(token), []),
    readable("legacy", fetchLegacyDeviceConfigurations(token, (count) => (otherProfiles = count), (ids) => (legacyIds = ids)), []),
    readable("adminTemplate", fetchAdminTemplates(token), []),
    readable("compliance", fetchCompliancePolicies(token), { policies: [], settings: [] }),
    readable("enrollment", fetchEnrollmentConfigurations(token), []),
    fetchTenantDisplayName(token),
    countNotScanned(token),
  ]);
  const notScanned: NotScanned = { ...notRead, ...(otherProfiles ? { otherProfiles } : {}) };
  const compliancePolicies = compliance.policies;
  // Administrative Templates profiles are indexed with them too, under keys of their own (see adminTemplates.ts).
  // Legacy profiles fold into the same merge — a Settings Catalog policy and
  // a legacy Device Restrictions profile writing the same real setting need
  // to land in the same bucket to be conflict-checked against each other.
  // Group names and nesting, for the groups any of those policies name. Optional: without
  // a group permission (Group.ReadBasic.All is enough) this comes back unavailable and everything works on group ids alone.
  const assigned = [...[...policies, ...legacyPolicies, ...adminTemplates].flatMap((p) => p.assignments), ...[...compliancePolicies, ...enrollmentConfigurations].flatMap((p) => p.targets ?? [])];
  const [groups, filters] = await Promise.all([fetchGroupDirectory(token, groupIdsIn(assigned)), fetchAssignmentFilters(token, assigned)]);
  // The filters those assignments use, so two policies a filter keeps apart aren't taken for a conflict.
  if (Object.keys(filters).length > 0) groups.filters = filters;
  // Compliance settings are indexed on their own — they can't collide with configuration settings,
  // and differing values among them aren't conflicts — then listed with the rest.
  const settingIndex = [...buildSettingIndex([...policies, ...legacyPolicies, ...adminTemplates], groups), ...buildSettingIndex(compliance.settings, groups, { conflicts: false })];
  const known = new Set(settingIndex.flatMap((e) => Object.keys(e.schemas ?? {})));
  // The typed compliance policies' settings are known without asking; the compliance catalog's are looked up like any other.
  const unknown = baselineDefinitionIds.filter((id) => !known.has(id) && (!isComplianceDefinition(id) || inComplianceCatalog(id)));
  const baselineDefinitions = unknown.length > 0 ? await resolveBaselineDefinitions(token, unknown) : undefined;

  const scannedAt = new Date().toISOString();
  const seen: Record<string, { kind: PolicyKind; seenAt: string }> = {};
  const saw = (kind: PolicyKind, ids: string[]) => ids.forEach((id) => (seen[id] = { kind, seenAt: scannedAt }));
  saw("catalog", policies.map((p) => p.id));
  saw("legacy", [...legacyIds, ...legacyPolicies.map((p) => p.id)]);
  saw("adminTemplate", adminTemplates.map((p) => p.id));
  saw("compliance", [...compliancePolicies, ...compliance.settings].map((p) => p.id));
  saw("enrollment", enrollmentConfigurations.map((p) => p.id));

  return {
    scannedAt,
    flow,
    tenant,
    tenantName,
    policyCount: policies.length,
    legacyPolicyCount: legacyPolicies.length,
    settingCount: settingIndex.length,
    conflictCount: settingIndex.filter((e) => e.conflict).length,
    belowBaselineCount: 0,
    settings: settingIndex,
    compliancePolicies,
    enrollmentConfigurations,
    ...(baselineDefinitions ? { baselineDefinitions } : {}),
    groups,
    policies: seen,
    ...(unreadable.length ? { unreadable: unreadable.sort() } : {}),
    ...(Object.keys(notScanned).length ? { notScanned } : {}),
  };
}

/**
 * The other half of what buildReport used to do in one step — judges a
 * raw report against whichever baseline rules are currently active. Pure
 * and local: no Graph calls, safe to re-run any time the active baseline
 * selection changes, independent of when the tenant was last actually
 * scanned. settingCount/conflictCount and everything else about the raw
 * tenant facts stays untouched — only settings and belowBaselineCount
 * reflect the baseline judgment.
 *
 * Safe to call on an already-evaluated report too (e.g. `--report` can
 * point at whatever a previous `scan --out` wrote, which is evaluated
 * output, not raw, and possibly from a version with the older state
 * names) — maps legacy names forward and strips any synthetic "Missing" entries from a
 * prior run first. Those have no real value to re-derive anything from
 * (values: []), so feeding one back into applyBaselines would score it
 * against an empty string and misclassify it as "Differs from baseline" instead
 * of leaving coverage gaps for findUncoveredEntries below to recompute
 * fresh.
 *
 * `activePacks` narrows which loaded rules actually get evaluated, by
 * BaselineRule.pack — undefined means every loaded rule is active
 * (nothing customized yet); an explicit array (even empty) is filtered to
 * exactly those packs. Lets a per-viewer baseline selection change what
 * gets judged without touching which rules were loaded at all.
 */
export function applyBaselinesToReport(report: ScanReport, baselineRules: BaselineRule[], activePacks?: string[]): ScanReport {
  const activeRules = activePacks ? baselineRules.filter((r) => activePacks.includes(r.pack)) : baselineRules;
  const rawSettings = report.settings
    .map((e) => ({ ...e, state: normalizeState(e.state) }))
    .filter((e) => e.state !== "Missing");
  // What a baseline's settings are called when the tenant doesn't have them: looked up by the scan for
  // catalog settings, known up front for compliance ones.
  const compliance = complianceDefinitions();
  const definitions = {
    schemas: { ...compliance.schemas, ...report.baselineDefinitions?.schemas },
    info: { ...compliance.info, ...report.baselineDefinitions?.info },
  };
  const evaluated = applyBaselines(rawSettings, activeRules, definitions, { oneAudience: Boolean(report.scopedToGroup), ...(report.groups ? { groups: report.groups } : {}), ...(GUID.test(report.tenant) ? { tenantId: report.tenant } : {}) });
  // Synthetic "Missing" entries for baseline rules with no matching
  // setting anywhere in the tenant — appended for display only, after
  // belowBaselineCount is computed from the real scanned entries, so that
  // count stays truthful to what was actually found in the tenant rather
  // than what the baseline merely wishes existed.
  // Missing settings carry their real category, so they're sorted in with the rest rather than tacked on the end.
  const settingsWithGaps = [...evaluated, ...findUncoveredEntries(evaluated, activeRules, definitions)].sort(
    (a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key),
  );

  return {
    ...report,
    belowBaselineCount: evaluated.filter((e) => e.state === "Differs from baseline").length,
    settings: settingsWithGaps,
  };
}

/** Every definition id the given baseline rules mention, sub-settings included — what buildReport should be able to describe. */
export function baselineDefinitionIds(rules: BaselineRule[]): string[] {
  return Array.from(new Set(rules.flatMap((rule) => definitionIdsIn(rule.expected))));
}
