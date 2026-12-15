import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { NotAReport, readReportFile, reportProblem } from "../../src/scan/reportFile.js";

const dir = mkdtempSync(join(tmpdir(), "intuneatlas-report-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, content: string) => {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
};

const setting = { key: "a::windows10", name: "A", cspPath: "", category: "C", platform: "windows10", values: ["1"], sources: [], conflict: false, state: "Not checked", recs: [] };
const report = { scannedAt: "2026-10-15T00:00:00Z", flow: "device-code", tenant: "contoso", policyCount: 1, legacyPolicyCount: 0, settingCount: 1, conflictCount: 0, belowBaselineCount: 0, settings: [setting], compliancePolicies: [], enrollmentConfigurations: [] };

test("a report file: what `scan --out` writes is read as it is", async () => {
  assert.equal(reportProblem(report), undefined);
  assert.deepEqual(await readReportFile(file("report.json", JSON.stringify(report))), report);
});

test("a report file: something else is refused, saying what is wrong with it", async () => {
  const cases: Array<[string, unknown, RegExp]> = [
    ["a list", [report], /isn't a JSON object/],
    ["nothing", null, /isn't a JSON object/],
    ["no scan time", { ...report, scannedAt: undefined }, /has no "scannedAt"/],
    ["no tenant", { ...report, tenant: "" }, /has no "tenant"/],
    ["settings by key", { ...report, settings: { a: setting } }, /"settings" isn't a list/],
    ["no enrollment list", { ...report, enrollmentConfigurations: undefined }, /"enrollmentConfigurations" isn't a list/],
    ["a setting without sources", { ...report, settings: [setting, { ...setting, sources: undefined }] }, /setting 2 of 2 lacks/],
    ["a setting that is text", { ...report, settings: ["a"] }, /setting 1 of 1 lacks/],
  ];
  for (const [name, value, expected] of cases) {
    assert.match(reportProblem(value) ?? "", expected, name);
    await assert.rejects(readReportFile(file("bad.json", JSON.stringify(value) ?? "null")), (err: unknown) => err instanceof NotAReport && /isn't a report: .*scan --out/.test(err.message), name);
  }
});

test("a report file: one that isn't JSON, or isn't there, says so by name", async () => {
  await assert.rejects(readReportFile(file("notes.txt", "scanned on Tuesday")), /notes\.txt" isn't a report: it isn't JSON/);
  await assert.rejects(readReportFile(join(dir, "missing.json")), (err: unknown) => err instanceof NotAReport && /Couldn't read the report ".*missing\.json"/.test(err.message));
});
