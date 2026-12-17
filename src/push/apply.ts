import type { ViewerIdentity } from "../auth/webSession.js";
import { conflictsApplyTo } from "../scan/conflictRules.js";
import { summarizeSources } from "../scan/index.js";
import type { GroupDirectory, SettingIndexEntry, SettingValueNode } from "../scan/types.js";
import { getAllChanges, getChangeById, revertChange, type StagedChange } from "../storage/changes.js";
import { recordPushedChange } from "../storage/history.js";
import { pushNewPolicy, pushToExistingPolicy, PushRefused } from "./index.js";

/** As much of the report in memory as a push reads and brings up to date. */
interface PushableReport {
  settings: SettingIndexEntry[];
  groups?: GroupDirectory;
}

/**
 * Pushes one staged change and does everything that goes with it, in this
 * order: write to the tenant; record it in the setting's history with who
 * and why; close the staged change. Nothing after the write can be left
 * undone by a refusal — a refusal always comes before it.
 *
 * A change to an existing policy is one setting. A setting staged into a
 * new policy is never pushed alone: the policy is created from every
 * setting staged under its name, so all of them have to be ready.
 *
 * Returns the staged changes it closed and, for a change to an existing
 * policy, the report with that policy's value brought up to date — the
 * tenant now holds the new value, and waiting for a scan to say so would
 * leave the page showing the old one. A new policy isn't added to the
 * report: only a scan reads what Intune made of it.
 */
export async function applyPush<R extends PushableReport>(
  id: number,
  writeToken: string,
  viewer: ViewerIdentity,
  current: R | null,
  tenant: string,
  /** For a new policy: the scope tags the person creating it chose. Nothing to do with a change to an existing one, which keeps its own. */
  scopeTagIds?: string[],
  /** Whether this instance asks that a change is pushed by someone other than who staged it (see commands/ui.ts). */
  secondPerson = false,
): Promise<{ closed: StagedChange[]; policyName: string; created: boolean; report?: R }> {
  const change = getChangeById(tenant, id);
  if (!change) throw new PushRefused("This change is no longer staged.");

  if (change.targetKind !== "new") {
    if (secondPerson) notTheirOwn([change], viewer);
    const item = pushable(change, current);
    const remove = isRemoval(change);
    await pushToExistingPolicy(writeToken, { ...item, policyId: change.policyId, from: change.from, ...(remove ? { remove } : {}) });
    close(change, change.policyId, viewer, tenant);
    return { closed: [change], policyName: change.policyName, created: false, ...(current ? { report: withPushedValue(current, change, remove ? undefined : item.node) } : {}) };
  }

  const together = Object.values(getAllChanges(tenant)).filter((other) => other.targetKind === "new" && other.policyName === change.policyName);
  const notReady = together.filter((other) => !other.ready);
  if (notReady.length > 0) {
    throw new PushRefused(
      `"${change.policyName}" is created from all ${together.length} settings staged for it, and ${notReady.length} of them ${notReady.length === 1 ? "still needs" : "still need"} a reason and a reviewer.`,
    );
  }
  if (together.some(isRemoval)) throw new PushRefused("A removal can't be part of a policy that doesn't exist yet.");
  if (secondPerson) notTheirOwn(together, viewer);
  const items = together.map((other) => pushable(other, current));
  const { policyId } = await pushNewPolicy(writeToken, { name: change.policyName, platform: platformOf(change), settings: items, ...(scopeTagIds ? { scopeTagIds } : {}) });
  for (const other of together) close(other, policyId, viewer, tenant);
  return { closed: together, policyName: change.policyName, created: true };
}

/**
 * A staged removal: the setting is to be taken out of the policy. Staged
 * like any change, with this in place of a value (and "Not configured" as
 * the text of what it will be).
 */
export const isRemoval = (change: StagedChange) => (change.toStructured as { kind?: string } | undefined)?.kind === "removed";

/** The setting a change is about, by the key it has while a policy sets it — a Missing setting's own key says "uncovered". */
const settingKeyOf = (change: StagedChange) => (change.settingKey || change.targetKey).replace(/^uncovered::/, "");
/** A setting's key is its definition id and platform. */
const definitionIdOf = (change: StagedChange) => settingKeyOf(change).slice(0, settingKeyOf(change).lastIndexOf("::"));
const platformOf = (change: StagedChange) => settingKeyOf(change).slice(settingKeyOf(change).lastIndexOf("::") + 2);

function pushable(change: StagedChange, report: PushableReport | null) {
  if (!change.ready) throw new PushRefused("A change needs a reason and a reviewer before it can be pushed.");
  if (!change.toStructured) {
    throw new PushRefused(`The staged value of "${change.targetName}" has no structure to write — it was staged as plain text. Stage it again from the setting's panel.`);
  }
  const entry = report?.settings.find((e) => e.key === settingKeyOf(change));
  // A removal has no value to write; the push only needs to know which setting, and what to call it.
  const node = isRemoval(change) ? ({ kind: "unknown", definitionId: definitionIdOf(change), name: change.targetName } as SettingValueNode) : (change.toStructured as SettingValueNode);
  return { definitionId: definitionIdOf(change), node, ...(entry?.schemas ? { schemas: entry.schemas } : {}) };
}

/**
 * Where the instance asks for a second person: nothing the viewer staged themselves is pushed by them.
 * By id, not name. A new policy is pushed whole, so one setting of theirs in it is enough.
 */
function notTheirOwn(changes: StagedChange[], viewer: ViewerIdentity): void {
  if (!changes.some((change) => change.stagedBy === viewer.id)) return;
  throw new PushRefused(
    changes.length === 1
      ? "You staged this change. Here a change is pushed by someone other than who staged it."
      : `You staged at least one of the settings of "${changes[0].policyName}". Here a change is pushed by someone other than who staged it.`,
  );
}

function close(change: StagedChange, policyId: string, viewer: ViewerIdentity, tenant: string): void {
  recordPushedChange({
    tenant,
    settingKey: settingKeyOf(change),
    policyId,
    policyName: change.policyName,
    // A setting put into a new policy had no value there before.
    ...(change.targetKind !== "new" ? { from: change.from } : {}),
    to: change.to,
    pushedBy: viewer.name,
    stagedBy: change.stagedByName,
    reviewedBy: change.reviewedBy,
    reason: change.reason,
  });
  revertChange(tenant, change.id);
}

/** The report with the policy's value as it now is in the tenant — or, `node` undefined, without that policy setting it at all. */
function withPushedValue<R extends PushableReport>(report: R, change: StagedChange, node: SettingValueNode | undefined): R {
  return {
    ...report,
    settings: report.settings
      .map((entry) => {
        if (entry.key !== settingKeyOf(change) || !entry.sources.some((source) => source.policyId === change.policyId)) return entry;
        const sources = node
          ? entry.sources.map((source) => (source.policyId === change.policyId ? { ...source, value: change.to, structured: node } : source))
          : entry.sources.filter((source) => source.policyId !== change.policyId);
        return { ...entry, sources, ...summarizeSources(sources, report.groups, { conflicts: conflictsApplyTo(entry) }) };
      })
      // A setting no policy sets any more isn't in the list — until a baseline misses it.
      .filter((entry) => entry.sources.length > 0),
  };
}
