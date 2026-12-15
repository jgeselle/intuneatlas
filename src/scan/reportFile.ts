import { readFile } from "node:fs/promises";
import type { ScanReport } from "./report.js";

/** A file given as a report that isn't one — said to the person who named it, not a fault of the program. */
export class NotAReport extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What's wrong with something read as a report, or undefined if it has
 * the shape one has. This is the one place a report comes in from outside
 * the program — everywhere else it was built or stored by it — so it is
 * the one place its shape is looked at: what the rest of the code reads
 * without asking (the list of settings and each one's sources, the two
 * lists of policies) has to be there.
 */
export function reportProblem(value: unknown): string | undefined {
  if (!isObject(value)) return "it isn't a JSON object";
  for (const field of ["scannedAt", "tenant"]) {
    if (typeof value[field] !== "string" || !value[field]) return `it has no "${field}"`;
  }
  for (const list of ["settings", "compliancePolicies", "enrollmentConfigurations"]) {
    if (!Array.isArray(value[list])) return `its "${list}" isn't a list`;
  }
  const settings = value.settings as unknown[];
  const bad = settings.findIndex(
    (entry) => !isObject(entry) || typeof entry.key !== "string" || typeof entry.name !== "string" || !Array.isArray(entry.sources) || !Array.isArray(entry.values) || !Array.isArray(entry.recs),
  );
  if (bad !== -1) return `setting ${bad + 1} of ${settings.length} lacks a key, a name, or its lists of sources, values or recommendations`;
  return undefined;
}

/** Reads a report written by `intuneatlas scan --out`. Throws NotAReport for a file that can't be read as one. */
export async function readReportFile(path: string): Promise<ScanReport> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    throw new NotAReport(`Couldn't read the report "${path}": ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new NotAReport(`"${path}" isn't a report: it isn't JSON. A report is what \`intuneatlas scan --out <file>\` writes.`);
  }
  const problem = reportProblem(parsed);
  if (problem) throw new NotAReport(`"${path}" isn't a report: ${problem}. A report is what \`intuneatlas scan --out <file>\` writes.`);
  return parsed as ScanReport;
}
