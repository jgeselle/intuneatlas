import { complianceDefinitions } from "../scan/complianceSettings.js";
import { renderNode } from "../scan/settingValue.js";
import type { SettingIndexEntry, SettingSchema, SettingValueNode } from "../scan/types.js";
import type { BaselineDefinitions } from "../baselines/evaluate.js";
import { ChangeRefused, type StageChangeInput } from "../storage/changes.js";
import { NOT_CONFIGURED } from "../storage/history.js";

/**
 * A staged change says two things about its new value: the text people
 * read — on the Changes page, when they review it, in the history — and
 * the structure a push writes. The page sends both. Taken as sent, a
 * hand-made request could show "14" and write "4", and whoever reviewed
 * and pushed it would have approved something else than what reached
 * the tenant, with their own Intune rights.
 *
 * So nothing a person reads about a change that can be pushed is taken
 * from the request. The text is rendered here from the structure, with
 * names and option labels from what the scan knows of the setting; the
 * setting's name, the policy's name and the value it has now come from
 * the scan too. What the scan doesn't know can't be staged for a push.
 */

/** As much of the held report as this reads. */
export interface KnownSettings {
  settings: SettingIndexEntry[];
  baselineDefinitions?: BaselineDefinitions;
}

/** The setting a change is about, by the key it has while a policy sets it — a Missing setting's own key says "uncovered". */
export const settingKeyOf = (change: { settingKey?: string; targetKey: string }) => (change.settingKey || change.targetKey).replace(/^uncovered::/, "");
/** A setting's key is its definition id and platform. */
export const definitionIdOf = (change: { settingKey?: string; targetKey: string }) => settingKeyOf(change).slice(0, settingKeyOf(change).lastIndexOf("::"));

/** Everything known of the definitions a value of this setting can name: the scan's own, a baseline's, the compliance ones. */
function schemasFor(entry: SettingIndexEntry | undefined, report: KnownSettings): Record<string, SettingSchema> {
  return { ...complianceDefinitions().schemas, ...report.baselineDefinitions?.schemas, ...entry?.schemas };
}

const isPlain = (value: unknown): value is string | number | boolean => typeof value === "string" || typeof value === "number" || typeof value === "boolean";

/**
 * The value with every name and option label as the scan knows them, not
 * as the request gave them. Refuses a value that names a definition or an
 * option the scan doesn't know: its text would be the sender's word.
 */
export function knownNode(node: unknown, schemas: Record<string, SettingSchema>): SettingValueNode {
  const given = node as Partial<SettingValueNode> & Record<string, unknown>;
  const refuse = (what: string): never => {
    throw new ChangeRefused(`The value can't be staged: ${what}. Sync, then stage it again from the setting's panel.`);
  };
  if (!given || typeof given !== "object" || typeof given.definitionId !== "string") return refuse("it isn't a setting's value");
  const schema = schemas[given.definitionId];
  if (!schema) return refuse(`"${given.definitionId}" isn't a setting the last scan knows`);
  const base = { definitionId: given.definitionId, name: schema.name };
  const option = (optionId: unknown) => {
    const known = schema.options?.find((o) => o.id === optionId);
    return known ? { optionId: known.id, label: known.label } : refuse(`"${String(optionId)}" isn't one of the options of "${schema.name}"`);
  };
  const each = (children: unknown) => (Array.isArray(children) ? children.map((child) => knownNode(child, schemas)) : refuse(`"${schema.name}" has no list of sub-settings`));

  switch (given.kind) {
    case "simple":
      return isPlain(given.value) ? { kind: "simple", ...base, value: given.value } : refuse(`"${schema.name}" has no plain value`);
    case "simpleCollection":
      return Array.isArray(given.items) && given.items.every(isPlain) ? { kind: "simpleCollection", ...base, items: given.items } : refuse(`"${schema.name}" has no plain list`);
    case "choice":
      return { kind: "choice", ...base, ...option(given.optionId), ...(given.children !== undefined ? { children: each(given.children) } : {}) };
    case "choiceCollection":
      return Array.isArray(given.items) ? { kind: "choiceCollection", ...base, items: given.items.map((item) => option((item as { optionId?: unknown })?.optionId)) } : refuse(`"${schema.name}" has no list of options`);
    case "group":
      return { kind: "group", ...base, children: each(given.children) };
    case "groupCollection":
      return Array.isArray(given.groups)
        ? { kind: "groupCollection", ...base, groups: given.groups.map(each), ...(typeof given.keyedBy === "string" ? { keyedBy: given.keyedBy } : {}) }
        : refuse(`"${schema.name}" has no list of instances`);
    default:
      return refuse(`"${schema.name}" is of a kind that can't be written`);
  }
}

/** What a push would write for this change, as the text people are shown — from the structure and the scan, never from the stored text. */
export function writtenText(change: { settingKey?: string; targetKey: string; toStructured?: unknown }, report: KnownSettings): string {
  if ((change.toStructured as { kind?: string } | undefined)?.kind === "removed") return NOT_CONFIGURED;
  const entry = report.settings.find((e) => e.key === settingKeyOf(change));
  return renderNode(knownNode(change.toStructured, schemasFor(entry, report)));
}

/**
 * A request to stage a change, with everything people will read about it
 * replaced by what the scan says. A change staged as plain text, with no
 * structure, is kept as sent: it can't be pushed (see push/apply.ts).
 */
export function knownChange(input: StageChangeInput, report: KnownSettings | null): StageChangeInput {
  if (input.toStructured === undefined) return input;
  if (!report) throw new ChangeRefused("There is no scan to stage a change against. Sync first.");
  const definitionId = definitionIdOf(input);
  const entry = report.settings.find((e) => e.key === settingKeyOf(input));
  const schemas = schemasFor(entry, report);
  const targetName = entry?.name ?? schemas[definitionId]?.name;
  if (!targetName) throw new ChangeRefused("The last scan doesn't know this setting. Sync, then stage it again from the setting's panel.");

  const removal = (input.toStructured as { kind?: string }).kind === "removed";
  let toStructured: unknown;
  if (removal) {
    toStructured = { kind: "removed", definitionId, name: targetName };
  } else {
    const node = knownNode(input.toStructured, schemas);
    if (node.definitionId !== definitionId) throw new ChangeRefused(`The value is of another setting than "${targetName}". Stage it again from the setting's panel.`);
    toStructured = node;
  }
  const to = removal ? NOT_CONFIGURED : renderNode(toStructured as SettingValueNode);

  if (input.targetKind === "new") {
    if (removal) throw new ChangeRefused("A removal can't be part of a policy that doesn't exist yet.");
    return { ...input, targetName, to, toStructured };
  }
  // A change to a policy in the tenant: which policy, and what it sets now, as the scan has them.
  const source = entry?.sources.find((s) => s.policyId === input.policyId);
  if (!source) throw new ChangeRefused(`The last scan doesn't show that policy setting "${targetName}". Sync, then stage it again from the setting's panel.`);
  return { ...input, targetName, policyName: source.policyName, from: source.value, to, toStructured };
}
