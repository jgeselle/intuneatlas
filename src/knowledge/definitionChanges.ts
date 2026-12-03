/**
 * What Microsoft changed about one setting's definition in Intune's
 * catalog, between two refreshes of the app's copy of it.
 *
 * The catalog has no version and no release date of its own, so a change
 * is dated by the day the app noticed it — when a refresh (weekly, on a
 * scan) found the catalog different from the copy before. Description
 * changes are left out on purpose: the text is reworded often, and a
 * reworded description says nothing about what the setting does.
 */
export interface DefinitionChange {
  definitionId: string;
  kind: "renamed" | "optionAdded" | "optionRemoved" | "optionRenamed" | "defaultChanged" | "rangeChanged" | "removed";
  /** What it was, as text — absent for an added option. */
  from?: string;
  /** What it is now, as text — absent for a removed option or definition. */
  to?: string;
}

/** The parts of a kept definition (see scan/settingDefinitions.ts) a change is read from. */
interface Definition {
  displayName?: string;
  options?: Array<{ itemId: string; displayName?: string }>;
  defaultOptionId?: string;
  valueDefinition?: { minimumValue?: number | null; maximumValue?: number | null } | null;
}

const parse = (json: string): Definition | undefined => {
  try {
    return JSON.parse(json) as Definition;
  } catch {
    return undefined;
  }
};

const range = (d: Definition): string | undefined => {
  const min = d.valueDefinition?.minimumValue;
  const max = d.valueDefinition?.maximumValue;
  return min === undefined && max === undefined ? undefined : `${min ?? ""}–${max ?? ""}`;
};

const optionLabel = (d: Definition, id: string | undefined): string | undefined =>
  id === undefined ? undefined : (d.options?.find((o) => o.itemId === id)?.displayName ?? id);

/**
 * Every change between two copies of the catalog, by definition id: the
 * name, each option (added, taken out, renamed), the default option, the
 * allowed range of a number, and a definition no longer in the catalog. A
 * definition new to the catalog is no change to any setting already set.
 */
export function definitionChanges(previous: ReadonlyMap<string, string>, next: ReadonlyMap<string, string>): DefinitionChange[] {
  const changes: DefinitionChange[] = [];
  for (const [definitionId, beforeJson] of previous) {
    const before = parse(beforeJson);
    if (!before) continue;
    const afterJson = next.get(definitionId);
    if (afterJson === undefined) {
      changes.push({ definitionId, kind: "removed", ...(before.displayName ? { from: before.displayName } : {}) });
      continue;
    }
    if (afterJson === beforeJson) continue;
    const after = parse(afterJson);
    if (!after) continue;

    if (before.displayName && after.displayName && before.displayName !== after.displayName) {
      changes.push({ definitionId, kind: "renamed", from: before.displayName, to: after.displayName });
    }

    const beforeOptions = new Map((before.options ?? []).map((o) => [o.itemId, o.displayName ?? o.itemId]));
    const afterOptions = new Map((after.options ?? []).map((o) => [o.itemId, o.displayName ?? o.itemId]));
    for (const [id, label] of afterOptions) {
      const was = beforeOptions.get(id);
      if (was === undefined) changes.push({ definitionId, kind: "optionAdded", to: label });
      else if (was !== label) changes.push({ definitionId, kind: "optionRenamed", from: was, to: label });
    }
    for (const [id, label] of beforeOptions) if (!afterOptions.has(id)) changes.push({ definitionId, kind: "optionRemoved", from: label });

    if (before.defaultOptionId !== after.defaultOptionId) {
      const from = optionLabel(before, before.defaultOptionId);
      const to = optionLabel(after, after.defaultOptionId);
      changes.push({ definitionId, kind: "defaultChanged", ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) });
    }

    const rangeBefore = range(before);
    const rangeAfter = range(after);
    if (rangeBefore !== rangeAfter) {
      changes.push({ definitionId, kind: "rangeChanged", ...(rangeBefore !== undefined ? { from: rangeBefore } : {}), ...(rangeAfter !== undefined ? { to: rangeAfter } : {}) });
    }
  }
  return changes;
}
