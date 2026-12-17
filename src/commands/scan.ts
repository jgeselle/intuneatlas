import { writeFile } from "node:fs/promises";
import { fetchPolicyAudit } from "../scan/audit.js";
import { resolveAuth, type ResolveAuthOptions } from "../auth/index.js";
import { baselineDirs, loadBaselines } from "../baselines/loader.js";
import { applyBaselinesToReport, baselineDefinitionIds, buildReport } from "../scan/report.js";
import { mergeWithPrevious } from "../scan/merge.js";
import { getLatestScan, recordScan } from "../storage/scans.js";

export interface ScanOptions extends ResolveAuthOptions {
  out?: string;
  baseline?: string;
}

export async function runScan(options: ScanOptions): Promise<void> {
  const auth = await resolveAuth(options);
  const token = await auth.getToken();

  // Scanning and evaluating are deliberately separate: recordScan persists
  // only the raw report, so evaluating against a different baseline
  // selection later never needs another scan.
  // (The baselines are read first only so the scan can also look up the
  // definitions they mention — what a setting is called, not how it's judged.)
  const baselineRules = await loadBaselines(baselineDirs(auth.tenantId, options.baseline));
  // Set into the stored scan: whoever scans may see only part of the tenant (see scan/merge.ts).
  const previous = getLatestScan(auth.tenantId);
  const rawReport = await mergeWithPrevious(token, previous, await buildReport(token, auth.flow, auth.tenantId, baselineDefinitionIds(baselineRules)));
  recordScan(rawReport, await fetchPolicyAudit(token, previous?.scannedAt));

  const report = applyBaselinesToReport(rawReport, baselineRules);
  const json = JSON.stringify(report, null, 2);

  if (options.out) {
    await writeFile(options.out, json, "utf8");
    console.error(
      `Wrote ${report.settingCount} settings (${report.conflictCount} conflicts, ${report.belowBaselineCount} differing from baseline) from ${report.policyCount} configuration policies, ` +
        `${report.legacyPolicyCount} legacy device configuration profiles, ${Object.values(report.policies ?? {}).filter((p) => p.kind === "adminTemplate").length} Administrative Templates profiles, ` +
        `${report.compliancePolicies.length} compliance policies, and ` +
        `${report.enrollmentConfigurations.length} enrollment configs to ${options.out}`,
    );
  } else {
    console.log(json);
  }
}
