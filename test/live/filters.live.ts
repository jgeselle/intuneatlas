import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { GRAPH_BETA_BASE, type SeedClient } from "../../scripts/seed-tenant/client.js";
import { seedFilters, type SeededFilters } from "../../scripts/seed-tenant/scenarios/filters.js";
import { filterNote } from "../../src/scan/filters.js";
import { summarizeSources } from "../../src/scan/index.js";
import type { ScanReport } from "../../src/scan/report.js";
import { remove, scanUntil, writeClient } from "./tenant.js";

// Real filters on real assignments: that Graph hands them to the read-only app in the shape
// the scan expects, and that the pairs they keep apart stop being conflicts.

let client: SeedClient;
let report: ScanReport;
const seeded: SeededFilters = { filters: [], pairs: [] };

const sourcesOf = (pair: SeededFilters["pairs"][number]) =>
  (report.settings.find((s) => s.definitionId === pair.definitionId || s.key.startsWith(pair.definitionId + "::"))?.sources ?? []).filter((s) => pair.policyIds.includes(s.policyId));

before(async () => {
  client = await writeClient();
  await seedFilters(client, seeded);
  const policyIds = seeded.pairs.flatMap((p) => p.policyIds);
  report = await scanUntil((r) => {
    const sources = r.settings.flatMap((s) => s.sources).filter((s) => policyIds.includes(s.policyId));
    const absent = policyIds.filter((id) => !sources.some((s) => s.policyId === id));
    if (absent.length) return `${absent.length} of ${policyIds.length} policies not in the scan`;
    const unassigned = sources.filter((s) => !s.deployed);
    return unassigned.length ? `${unassigned.length} policies not assigned yet` : undefined;
  });
});

after(async () => {
  if (!client) return;
  await remove(client, [
    ...seeded.pairs.flatMap((p) => p.policyIds).map((id) => ({ path: `/deviceManagement/configurationPolicies/${id}`, base: GRAPH_BETA_BASE })),
    ...seeded.filters.map((f) => ({ path: `/deviceManagement/assignmentFilters/${f.id}`, base: GRAPH_BETA_BASE })),
    ...(seeded.group ? [{ path: `/groups/${seeded.group.id}` }] : []),
  ]);
});

test("live: each filtered assignment comes back with its filter and which way round it is used", () => {
  for (const pair of seeded.pairs) {
    const sources = sourcesOf(pair);
    assert.equal(sources.length, 2, `${pair.label}: both policies set the setting`);
    for (const source of sources) {
      assert.equal(source.targets?.length, 1);
      const target = source.targets![0]!;
      assert.deepEqual({ kind: target.kind, groupId: target.kind === "group" ? target.groupId : undefined }, { kind: "group", groupId: seeded.group!.id });
      assert.ok(target.filter, `${pair.label}: the assignment carries its filter`);
      assert.ok(seeded.filters.some((f) => f.id === target.filter!.id), `${pair.label}: and it is one of the filters created`);
    }
  }
  const halves = sourcesOf(seeded.pairs.find((p) => p.label === "halves")!).map((s) => s.targets![0]!.filter!.mode).sort();
  assert.deepEqual(halves, ["exclude", "include"]);
});

test("live: the scan read the name and rule of every filter in use, with the read-only app", () => {
  for (const filter of seeded.filters) {
    const read = report.groups?.filters?.[filter.id];
    assert.ok(read, `${filter.displayName} was read`);
    assert.equal(read.name, filter.displayName);
    assert.match(read.rule, /^\(device\.(manufacturer|deviceOwnership) -eq "/);
  }
  const target = sourcesOf(seeded.pairs[0]!)[0]!.targets![0]!;
  assert.match(filterNote(target, report.groups?.filters), /^ \(filter: \[intuneatlas-test\] (Dell|HP) devices\)$/);
});

test("live: pairs their filters keep apart are no conflict; the pair a device can pass together is", () => {
  for (const pair of seeded.pairs) {
    // Judged on the pair alone: the tenant's other test policies may set the same setting.
    const { conflict } = summarizeSources(sourcesOf(pair), report.groups);
    assert.equal(conflict, pair.conflict, `${pair.label}: ${pair.conflict ? "a conflict" : "no conflict"}`);
  }
});
