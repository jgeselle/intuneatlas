import { toCsv } from "../../../src/csv.js";
import type { Note, SettingIndexEntry } from "../types.js";

/**
 * The settings on screen as a CSV: the same columns as `intuneatlas
 * export`, plus what each baseline expects — judged and narrowed the way
 * the viewer sees them.
 */
export function settingsCsv(entries: SettingIndexEntry[], notes: Record<string, Note[]>): string {
  return toCsv(
    entries.map((e) => ({
      name: e.name,
      category: e.category,
      platform: e.platform,
      cspPath: e.cspPath,
      state: e.state,
      values: e.values.join(" / "),
      policies: e.sources.map((s) => s.policyName).join(", "),
      baseline: (e.checks ?? []).map((check) => `${check.source}: ${check.expected}`).join(" / "),
      notes: (notes[e.key] ?? []).map((n) => n.text).join("\n"),
    })),
  );
}

