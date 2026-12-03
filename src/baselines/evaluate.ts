import { isComplianceDefinition } from "../scan/complianceSettings.js";
import { canOverlap } from "../scan/targets.js";
import { definitionIdsIn, hydrateNode, renderNode } from "../scan/settingValue.js";
import type { BaselineCheck, GroupDirectory, SettingIndexEntry, SettingIndexSource, SettingSchema, SettingValueNode } from "../scan/types.js";
import { compareValues, type Difference } from "./compare.js";
import type { BaselineRule } from "./types.js";

/** What a scan knows about definitions that no policy in the tenant uses — looked up because a baseline mentions them. */
export interface BaselineDefinitions {
  schemas: Record<string, SettingSchema>;
  info: Record<string, { cspPath: string; category: string }>;
}

/**
 * Gives every setting its baseline verdict, matching rules to settings by
 * Intune's setting definition id (plus platform):
 *
 * - no rule matches              -> "Not checked"
 * - every baseline with a rule is met -> "Meets baseline"
 * - any baseline is not met      -> "Differs from baseline", with a recommendation
 *   per baseline that isn't (a setting can have several, from different
 *   baselines that may even disagree with each other)
 *
 * One baseline can set the same setting in several of its policies —
 * different values for different groups of devices. Those are
 * alternatives: matching any one of them meets that baseline.
 *
 * Precedence: Conflict > Not assigned > the verdict above. A conflicting
 * or unassigned setting doesn't get a verdict — there's no single
 * effective value to judge yet, or it isn't reaching any device — but
 * still carries what each baseline expects.
 *
 * Several assigned policies with different values: for a configuration
 * setting each of them has to meet the baseline — they are for different
 * groups (or it would be a conflict), and each group gets only its own.
 * Compliance settings add up instead: a device has to satisfy every
 * compliance policy it gets, so one policy that meets the baseline makes
 * up for another, aimed at the same devices, that asks for less. "The
 * same devices" is known in two cases — the report is narrowed to one
 * group (`oneAudience`: every policy in it reaches that group), or two
 * policies have identical assignments.
 *
 * A setting with sub-settings (a group) can be split between policies:
 * one sets some of them, another the rest. That's no conflict — Intune
 * judges each sub-setting on its own — and a device gets them all. So
 * each policy is judged by what devices that get it end up with: its own
 * sub-settings together with those of every other assigned policy that
 * can reach the same devices.
 *
 * The verdict is always recomputed from scratch (state, recs and checks),
 * never carried over from whatever the entry came in with.
 */
export function applyBaselines(
  entries: SettingIndexEntry[],
  rules: BaselineRule[],
  definitions?: BaselineDefinitions,
  options: { oneAudience?: boolean; groups?: GroupDirectory; tenantId?: string } = {},
): SettingIndexEntry[] {
  const byDefinition = groupBy(rules, (rule) => rule.definitionId);

  return entries.map((entry) => {
    const matching = (entry.definitionId ? (byDefinition.get(entry.definitionId) ?? []) : []).filter((rule) =>
      platformMatches(rule.platform, entry.platform),
    );
    const schemas = { ...definitions?.schemas, ...entry.schemas };
    const perPack = Array.from(groupBy(matching, (rule) => rule.pack).values());
    const unjudged = entry.state === "Conflict" || entry.state === "Not assigned";

    if (unjudged) {
      return { ...entry, checks: perPack.map((alternatives) => toCheck(alternatives, alternatives[0], null, [], schemas, options.tenantId)) };
    }
    if (matching.length === 0) return { ...entry, state: "Not checked" as const, recs: [], checks: [] };

    // What the assigned policies set. Usually one value; several when policies for different
    // groups differ without conflicting — then the baseline is met only if every one of them meets it.
    const assigned = entry.sources.filter((source) => source.deployed);
    const current = entry.values[0] ?? "";
    const addsUp = isComplianceDefinition(entry.definitionId);
    const sameAudience = (a: SettingIndexSource, b: SettingIndexSource) => options.oneAudience === true || JSON.stringify(a.targets) === JSON.stringify(b.targets);
    // A policy's value with the sub-settings the other policies its devices may get add to it.
    const received = (source: SettingIndexSource): SettingValueNode | undefined =>
      assigned.reduce<SettingValueNode | undefined>(
        (value, other) =>
          other === source || !value || !other.structured || !(options.oneAudience || !source.targets || !other.targets || canOverlap(source.targets, other.targets, options.groups))
            ? value
            : combine(value, other.structured),
        source.structured,
      );

    const judged = perPack.map((alternatives) => {
      const outcomes = alternatives.map((rule) => {
        const expected = forTenant(hydrateNode(rule.expected, schemas), options.tenantId);
        const perSource = assigned.map((source) => ({ source, differences: compareValues(expected, received(source), rule.compare) }));
        const met = perSource.filter((s) => s.differences.length === 0);
        // A compliance policy asking for less doesn't count against the baseline where another, for the same devices, meets it.
        const held = addsUp ? perSource.filter((s) => s.differences.length > 0 && !met.some((m) => sameAudience(m.source, s.source))) : perSource;
        // Held against the value that falls shortest of it. (No assigned source at all can't happen here — that is "Not assigned".)
        const differences = held.map((s) => s.differences).reduce((a, b) => (b.length > a.length ? b : a), [] as Difference[]);
        return { rule, differences: perSource.length === 0 ? compareValues(expected, undefined, rule.compare) : differences };
      });
      // Of the values the baseline accepts, the one it comes closest to.
      const best = outcomes.reduce((a, b) => (b.differences.length < a.differences.length ? b : a));
      return { alternatives, ...best };
    });

    const checks = judged.map(({ alternatives, rule, differences }) => toCheck(alternatives, rule, differences.length === 0, differences, schemas, options.tenantId));
    const recs = judged
      .filter(({ differences }) => differences.length > 0)
      .map(({ rule }) => ({
        ruleId: rule.id,
        current,
        recommended: renderNode(forTenant(hydrateNode(rule.expected, schemas), options.tenantId)),
        source: rule.source,
        ...(rule.severity ? { severity: rule.severity } : {}),
        ...(rule.rationale ? { why: rule.rationale } : {}),
      }));

    return { ...entry, state: recs.length === 0 ? ("Meets baseline" as const) : ("Differs from baseline" as const), recs, checks };
  });
}

function toCheck(
  alternatives: BaselineRule[],
  rule: BaselineRule,
  passed: boolean | null,
  differences: Difference[],
  schemas: Record<string, SettingSchema>,
  tenantId?: string,
): BaselineCheck {
  const expectedNode = forTenant(hydrateNode(rule.expected, schemas), tenantId);
  const expected = renderNode(expectedNode);
  const others = Array.from(new Set(alternatives.map((a) => renderNode(forTenant(hydrateNode(a.expected, schemas), tenantId))))).filter((text) => text !== expected);
  return {
    ruleId: rule.id,
    source: rule.source,
    pack: rule.pack,
    policyName: rule.policyName,
    expected,
    expectedNode,
    ...(others.length ? { alternatives: others } : {}),
    ...(rule.compare !== "exact" ? { compare: rule.compare } : {}),
    ...(rule.severity ? { severity: rule.severity } : {}),
    ...(rule.rationale ? { why: rule.rationale } : {}),
    ...(rule.reference ? { reference: rule.reference } : {}),
    passed,
    ...(differences.length ? { differences } : {}),
  };
}

/** Graph's platform strings aren't perfectly uniform ("windows10" on a policy; a baseline file says the same) — compared loosely, and a rule with none applies everywhere. */
function platformMatches(rulePlatform: string, entryPlatform: string): boolean {
  if (!rulePlatform) return true;
  const rule = rulePlatform.toLowerCase();
  const entry = entryPlatform.toLowerCase();
  return rule.split(",").some((p) => entry.startsWith(p.trim()) || p.trim().startsWith(entry));
}

/**
 * A rule whose setting no policy in the tenant configures isn't
 * evaluated by applyBaselines at all — there's no entry for it to match.
 * That's a stronger gap than "Not assigned" (which still has a real
 * policy, just not assigned to a group): nothing in the tenant even
 * attempts the setting. Synthesizes one "Missing" entry per such setting
 * and platform, carrying a check and a recommendation per baseline that
 * expects it. Entries in every other state count as covered.
 *
 * Its name, path and category come from `definitions` — what the scan
 * looked up for exactly this purpose — and fall back to the raw
 * definition id when the scan predates that or the lookup found nothing.
 */
export function findUncoveredEntries(entries: SettingIndexEntry[], rules: BaselineRule[], definitions?: BaselineDefinitions): SettingIndexEntry[] {
  const covered = new Set(entries.filter((e) => e.definitionId).map((e) => e.definitionId as string));
  const uncovered = rules.filter(
    (rule) => !covered.has(rule.definitionId) || !entries.some((e) => e.definitionId === rule.definitionId && platformMatches(rule.platform, e.platform)),
  );
  const schemas = definitions?.schemas ?? {};

  return Array.from(groupBy(uncovered, (rule) => `${rule.definitionId}::${rule.platform}`).entries()).map(([groupKey, groupRules]) => {
    const { definitionId, platform } = groupRules[0];
    const perPack = Array.from(groupBy(groupRules, (rule) => rule.pack).values());
    const expectedOf = (node: SettingValueNode) => renderNode(hydrateNode(node, schemas));
    return {
      key: `uncovered::${groupKey}`,
      name: schemas[definitionId]?.name ?? definitionId,
      cspPath: definitions?.info[definitionId]?.cspPath ?? "",
      // Its real category, so it sits with its neighbours in the list (the Missing state and filter already
      // set it apart). "Other" only until a scan has looked the definition up.
      category: definitions?.info[definitionId]?.category || "Other",
      platform,
      values: [],
      sources: [],
      conflict: false,
      state: "Missing" as const,
      definitionId,
      // Only the definitions this one setting's baseline values mention — handing every
      // Missing entry the whole lookup table multiplied the report's size a hundredfold.
      ...(schemas[definitionId] ? { schemas: pickSchemas(schemas, groupRules) } : {}),
      recs: perPack.map(([rule]) => ({
        ruleId: rule.id,
        current: "Not configured",
        recommended: expectedOf(rule.expected),
        source: rule.source,
        ...(rule.severity ? { severity: rule.severity } : {}),
        ...(rule.rationale ? { why: rule.rationale } : {}),
      })),
      checks: perPack.map((alternatives) =>
        toCheck(alternatives, alternatives[0], false, [{ path: [], expected: expectedOf(alternatives[0].expected), actual: null }], schemas),
      ),
    };
  });
}

function pickSchemas(schemas: Record<string, SettingSchema>, rules: BaselineRule[]): Record<string, SettingSchema> {
  const picked: Record<string, SettingSchema> = {};
  for (const id of new Set(rules.flatMap((rule) => definitionIdsIn(rule.expected)))) {
    if (schemas[id]) picked[id] = schemas[id];
  }
  return picked;
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}

/**
 * Two policies' values of one setting, as a device that gets both ends up
 * with them: the sub-settings of each, together. Where both set one, the
 * first's stands — they agree, or it would be a conflict.
 */
export function combine(a: SettingValueNode, b: SettingValueNode): SettingValueNode {
  const children = (mine: SettingValueNode[], theirs: SettingValueNode[]) => [
    ...mine.map((child) => {
      const same = theirs.find((other) => other.definitionId === child.definitionId);
      return same ? combine(child, same) : child;
    }),
    ...theirs.filter((other) => !mine.some((child) => child.definitionId === other.definitionId)),
  ];
  if (a.definitionId !== b.definitionId) return a;
  if (a.kind === "group" && b.kind === "group") return { ...a, children: children(a.children, b.children) };
  if (a.kind === "groupCollection" && b.kind === "groupCollection" && a.groups.length === 1 && b.groups.length === 1) {
    return { ...a, groups: [children(a.groups[0], b.groups[0])] };
  }
  if (a.kind === "choice" && b.kind === "choice" && a.optionId === b.optionId) {
    const merged = children(a.children ?? [], b.children ?? []);
    return merged.length ? { ...a, children: merged } : a;
  }
  return a;
}

/**
 * A baseline meant for any tenant writes `%OrganizationId%` where the
 * tenant's id goes (OneDrive's tenant lists, say) — the tenant's own is
 * expected there. Other `%…%` are Windows' environment variables, written
 * into policies as they are, and stay.
 */
export function forTenant(node: SettingValueNode, tenantId: string | undefined): SettingValueNode {
  if (!tenantId) return node;
  const fill = <T,>(value: T): T => (typeof value === "string" ? (value.replace(/%OrganizationId%/gi, tenantId) as T) : value);
  switch (node.kind) {
    case "simple":
      return { ...node, value: fill(node.value) };
    case "simpleCollection":
      return { ...node, items: node.items.map(fill) };
    case "choice":
      return node.children ? { ...node, children: node.children.map((child) => forTenant(child, tenantId)) } : node;
    case "group":
      return { ...node, children: node.children.map((child) => forTenant(child, tenantId)) };
    case "groupCollection":
      return { ...node, groups: node.groups.map((group) => group.map((child) => forTenant(child, tenantId))) };
    default:
      return node;
  }
}
