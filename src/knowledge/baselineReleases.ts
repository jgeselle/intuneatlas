import type { BaselineRule } from "../baselines/types.js";
import { hydrateNode, renderNode } from "../scan/settingValue.js";
import type { SettingSchema } from "../scan/types.js";

/**
 * What one release of a baseline did to one setting, against the release
 * of the same baseline before it.
 *
 * The first thing the knowledge layer knows: what the outside world says
 * about a setting, tied to it by Intune's own setting definition id — here,
 * that a baseline's publisher changed what it expects of it.
 */
export interface BaselineReleaseChange {
  /** The release that made the change: its pack, display name, version and date. */
  pack: string;
  name: string;
  version: string;
  /** YYYY-MM-DD. */
  released: string;
  /** The version of the release before it, in the same baseline. */
  previousVersion: string;
  /** The setting came into the baseline, left it, or is expected to have another value. */
  kind: "added" | "removed" | "changed";
  /** The value the release before expected, as text — absent for "added". */
  from?: string;
  /** The value this release expects, as text — absent for "removed". */
  to?: string;
}

/**
 * Every change the releases of each baseline made to one setting, newest
 * first.
 *
 * A baseline is a line of releases: the packs under one source that name
 * the same `baseline` in their baseline.yml (oib + "windows"). Its releases
 * are put in order by release date, never by their version strings, and
 * each is held against the one before it. A pack that isn't a release of
 * anything takes no part.
 *
 * A baseline can set one setting in several of its policies (update rings,
 * say); a release's value for it is then all of them together, so a change
 * to any one is a change.
 */
export function baselineReleaseChanges(rules: BaselineRule[], definitionId: string, schemas?: Record<string, SettingSchema>): BaselineReleaseChange[] {
  const lines = new Map<string, Map<string, BaselineRule[]>>();
  for (const rule of rules) {
    if (!rule.release) continue;
    const line = `${rule.pack.split("/")[0]}/${rule.release.baseline.toLowerCase()}`;
    const packs = lines.get(line) ?? new Map<string, BaselineRule[]>();
    const packRules = packs.get(rule.pack) ?? [];
    packRules.push(rule);
    packs.set(rule.pack, packRules);
    lines.set(line, packs);
  }

  const valueIn = (packRules: BaselineRule[]): string | undefined => {
    const values = packRules.filter((rule) => rule.definitionId === definitionId).map((rule) => renderNode(hydrateNode(rule.expected, schemas)));
    return values.length ? Array.from(new Set(values)).sort().join("\n") : undefined;
  };

  const changes: BaselineReleaseChange[] = [];
  for (const packs of lines.values()) {
    const releases = Array.from(packs.entries())
      .map(([pack, packRules]) => ({ pack, release: packRules[0].release!, name: packRules[0].source, value: valueIn(packRules) }))
      // Same day: by folder, only so the order is always the same.
      .sort((a, b) => a.release.released.localeCompare(b.release.released) || a.pack.localeCompare(b.pack));

    for (let i = 1; i < releases.length; i++) {
      const before = releases[i - 1];
      const after = releases[i];
      if (before.value === after.value) continue;
      changes.push({
        pack: after.pack,
        name: after.name,
        version: after.release.version,
        released: after.release.released,
        previousVersion: before.release.version,
        kind: before.value === undefined ? "added" : after.value === undefined ? "removed" : "changed",
        ...(before.value !== undefined ? { from: before.value } : {}),
        ...(after.value !== undefined ? { to: after.value } : {}),
      });
    }
  }
  return changes.sort((a, b) => b.released.localeCompare(a.released) || b.pack.localeCompare(a.pack));
}
