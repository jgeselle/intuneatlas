import assert from "node:assert/strict";
import { test } from "node:test";
import { filterNote, keptApart, parseRule } from "../../src/scan/filters.js";
import { fetchAssignmentFilters } from "../../src/scan/groups.js";
import { buildSettingIndex } from "../../src/scan/index.js";
import { canOverlap } from "../../src/scan/targets.js";
import type { AssignmentFilter, AssignmentTarget, GroupDirectory, RawPolicy } from "../../src/scan/types.js";

const FILTERS: Record<string, AssignmentFilter> = {
  dell: { name: "Dell devices", rule: '(device.manufacturer -eq "Dell Inc.")' },
  hp: { name: "HP devices", rule: '(device.manufacturer -eq "HP")' },
  hpOrLenovo: { name: "HP and Lenovo", rule: '(device.manufacturer -in ["HP", "LENOVO"])' },
  notDell: { name: "Not Dell", rule: '(device.manufacturer -ne "dell inc.")' },
  corporate: { name: "Corporate", rule: '(device.deviceOwnership -eq "Corporate")' },
  win11: { name: "Windows 11", rule: "(device.operatingSystemVersion -ge 10.0.22000)" },
  win10: { name: "Windows 10", rule: "(device.operatingSystemVersion -lt 10.0.22000.0)" },
  win11Early: { name: "Windows 11 before 23H2", rule: "(device.operatingSystemVersion -ge 10.0.22000) and (device.operatingSystemVersion -lt 10.0.22631)" },
  kiosk: { name: "Kiosks", rule: '(device.deviceName -startsWith "KIOSK-")' },
  lab: { name: "Lab", rule: '(device.deviceName -startsWith "LAB-")' },
  kioskFront: { name: "Front kiosks", rule: '(device.deviceName -startsWith "kiosk-front")' },
  dellCorporate: { name: "Corporate Dell", rule: '(device.manufacturer -eq "Dell Inc.") and (device.deviceOwnership -eq "Corporate")' },
  hpOrPersonal: { name: "HP or personal", rule: '(device.manufacturer -eq "HP") or (device.deviceOwnership -eq "Personal")' },
  hpOrKiosk: { name: "HP or kiosk", rule: '(device.manufacturer -eq "HP") or (device.deviceName -startsWith "KIOSK-")' },
  unreadable: { name: "Unreadable", rule: '(device.manufacturer -eq "Dell Inc.") and (device.model -eq "A") or (device.model -eq "B")' },
  unknownOperator: { name: "Unknown operator", rule: '(device.manufacturer -matches "HP")' },
};

const all = (id: string, mode: "include" | "exclude" = "include"): AssignmentTarget => ({ kind: "allDevices", filtered: true, filter: { id, mode } });
const group = (groupId: string, id?: string, mode: "include" | "exclude" = "include"): AssignmentTarget => ({ kind: "group", groupId, excluded: false, ...(id ? { filtered: true, filter: { id, mode } } : {}) });
const apart = (a: AssignmentTarget, b: AssignmentTarget) => {
  const result = keptApart(a, b, FILTERS);
  assert.equal(keptApart(b, a, FILTERS), result, "the answer doesn't depend on the order");
  return result;
};

test("parseRule: the forms Intune's rule builder and editor write", () => {
  assert.deepEqual(parseRule('(device.manufacturer -eq "Dell Inc.")'), { property: "device.manufacturer", op: "in", values: ["dell inc."] });
  assert.deepEqual(parseRule('(device.manufacturer -in ["HP","Lenovo"])'), { property: "device.manufacturer", op: "in", values: ["hp", "lenovo"] });
  assert.deepEqual(parseRule("(device.operatingSystemVersion -gt 10.0.22000.1000)"), { property: "device.operatingsystemversion", op: "gt", values: ["10.0.22000.1000"] });
  // Without the dashes, in any case, nested.
  assert.deepEqual(parseRule('((device.model startsWith "E") OR (device.model contains "Book")) and (app.osVersion ne "14")'), {
    all: [
      { any: [{ property: "device.model", op: "startsWith", values: ["e"] }, { property: "device.model", op: "contains", values: ["book"] }] },
      { property: "app.osversion", op: "notIn", values: ["14"] },
    ],
  });
});

test("parseRule: anything not understood is no rule at all, rather than part of one", () => {
  assert.equal(parseRule(""), undefined);
  assert.equal(parseRule('(device.manufacturer -matches "HP")'), undefined, "an operator that isn't known");
  assert.equal(parseRule('(device.manufacturer -eq "HP"'), undefined, "an unclosed parenthesis");
  assert.equal(parseRule('(device.manufacturer -eq "HP") garbage'), undefined, "something left over");
  assert.equal(parseRule('(device.manufacturer -eq ["HP"])'), undefined, "a list where one value belongs");
  assert.equal(parseRule(FILTERS.unreadable!.rule), undefined, "and + or without parentheses: the order isn't documented");
});

test("keptApart: one filter, included by one assignment and excluded by the other", () => {
  assert.equal(apart(all("anything"), all("anything", "exclude")), true, "needs no rule: whatever it matches, the two take opposite halves");
  assert.equal(apart(all("dell"), all("dell")), false);
  assert.equal(apart(all("dell", "exclude"), all("dell", "exclude")), false);
});

test("keptApart: two rules that no device can pass together", () => {
  assert.equal(apart(all("dell"), all("hp")), true);
  assert.equal(apart(all("dell"), all("hpOrLenovo")), true);
  assert.equal(apart(all("dell"), all("notDell")), true, "values are compared without regard to case");
  assert.equal(apart(all("dell", "exclude"), all("notDell", "exclude")), true, "excluding 'not Dell' leaves only Dell");
  assert.equal(apart(all("win11"), all("win10")), true, "10.0.22000 and 10.0.22000.0 are the same version");
  assert.equal(apart(all("win11Early"), all("win10")), true);
  assert.equal(apart(all("kiosk"), all("lab")), true);
  assert.equal(apart(all("dellCorporate"), all("hpOrPersonal")), true, "every way of passing one fails the other");
});

test("keptApart: not when a device could pass both, or when that can't be ruled out", () => {
  assert.equal(apart(all("dell"), all("corporate")), false, "different properties: a corporate Dell passes both");
  assert.equal(apart(all("hp"), all("hpOrLenovo")), false);
  assert.equal(apart(all("hp"), all("notDell")), false);
  assert.equal(apart(all("dell", "exclude"), all("hp", "exclude")), false, "a Lenovo passes both");
  assert.equal(apart(all("win11"), all("win11Early")), false);
  assert.equal(apart(all("kiosk"), all("kioskFront")), false, "one prefix inside the other");
  assert.equal(apart(all("dellCorporate"), all("hpOrKiosk")), false, "a corporate Dell kiosk");
  assert.equal(apart(all("dell"), all("unreadable")), false, "a rule that isn't understood proves nothing");
  assert.equal(apart(all("dell"), all("unknownOperator")), false);
  assert.equal(apart(all("dell"), all("gone")), false, "a filter the scan has no rule for");
  assert.equal(apart(all("dell"), { kind: "allDevices" }), false, "no filter on one side");
  assert.equal(apart(all("dell"), { kind: "allDevices", filtered: true }), false, "a scan from before filters were read");
});

const DIRECTORY: GroupDirectory = { available: true, names: {}, contains: {}, filters: FILTERS };

test("canOverlap: filters decide only where both assignments have one; groups and exclusions decide the rest", () => {
  assert.equal(canOverlap([all("dell")], [all("hp")], DIRECTORY), false);
  assert.equal(canOverlap([group("laptops", "dell")], [group("laptops", "hp")], DIRECTORY), false, "one group, split by manufacturer");
  assert.equal(canOverlap([group("laptops", "dell")], [group("laptops")], DIRECTORY), true, "the unfiltered policy reaches the Dell ones too");
  assert.equal(canOverlap([group("laptops", "dell")], [group("laptops", "corporate")], DIRECTORY), true);
  assert.equal(canOverlap([all("dell")], [all("hp"), group("pilot")], DIRECTORY), true, "the second policy also goes to a group without a filter");
  assert.equal(canOverlap([all("dell")], [all("hp"), group("pilot", "dell")], DIRECTORY), true);
  assert.equal(canOverlap([all("dell"), { kind: "group", groupId: "pilot", excluded: true }], [all("hp"), group("pilot", "dell")], DIRECTORY), false, "and the first policy excludes that group");
  assert.equal(canOverlap([group("sales", "dell")], [group("finance", "dell")], DIRECTORY), false, "different groups stay apart, same filter or not");
  assert.equal(canOverlap([all("dell")], [all("hp")]), true, "without the filters' rules nothing is proven");
});

const policy = (id: string, value: string, assignments: AssignmentTarget[]): RawPolicy => ({
  id,
  name: id,
  platform: "windows10",
  assignments,
  settings: [{ settingDefinitionId: "def-x", name: "X", cspPath: "./x", category: "C", value }],
});

test("a setting two policies set differently is no conflict when their filters keep them apart", () => {
  const [split] = buildSettingIndex([policy("dell", "1", [all("dell")]), policy("hp", "2", [all("hp")])], DIRECTORY);
  assert.equal(split!.conflict, false);
  assert.equal(split!.state, "Not checked");

  const [meeting] = buildSettingIndex([policy("dell", "1", [all("dell")]), policy("corporate", "2", [all("corporate")])], DIRECTORY);
  assert.equal(meeting!.state, "Conflict");

  const [unread] = buildSettingIndex([policy("dell", "1", [all("dell")]), policy("hp", "2", [all("hp")])], { available: true, names: {}, contains: {} });
  assert.equal(unread!.state, "Conflict", "as before, when the scan didn't read the filters");
});

test("filterNote: names the filter and which way round it is used", () => {
  assert.equal(filterNote({ kind: "allDevices" }, FILTERS), "");
  assert.equal(filterNote(all("dell"), FILTERS), " (filter: Dell devices)");
  assert.equal(filterNote(all("dell", "exclude"), FILTERS), " (excluding filter: Dell devices)");
  assert.equal(filterNote(all("gone"), FILTERS), " (filtered)");
  assert.equal(filterNote({ kind: "allDevices", filtered: true }, FILTERS), " (filtered)");
});

test("fetchAssignmentFilters: the filters assignments use, and no request when none does", async (t) => {
  const original = global.fetch;
  t.after(() => {
    global.fetch = original;
  });
  const seen: string[] = [];
  let status = 200;
  global.fetch = (async (url: string | URL) => {
    seen.push(String(url));
    const body = status === 200 ? { value: [{ id: "dell", displayName: "Dell devices", rule: FILTERS.dell!.rule }, { id: "unused", displayName: "Unused", rule: "(device.model -eq \"X\")" }] } : { error: { code: "Forbidden", message: "no" } };
    return new Response(JSON.stringify(body), { status, statusText: status === 200 ? "OK" : "Forbidden", headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  assert.deepEqual(await fetchAssignmentFilters("token", [{ kind: "allDevices" }, group("pilot")]), {});
  assert.deepEqual(seen, []);

  assert.deepEqual(await fetchAssignmentFilters("token", [all("dell")]), { dell: FILTERS.dell });
  assert.equal(seen.length, 1);
  assert.match(seen[0]!, /\/beta\/deviceManagement\/assignmentFilters\?/);

  status = 403;
  assert.deepEqual(await fetchAssignmentFilters("token", [all("dell")]), {}, "refused: the scan goes on without them");
});

// ── "Only on proof", checked against devices ──────────────────────────────
// Random rules over a small vocabulary, and every device that vocabulary can describe:
// whenever two assignments are said to be kept apart, no such device may pass both.

type Device = Record<string, string | null>;
const VALUES: Record<string, Array<string | null>> = {
  "device.manufacturer": ["dell", "hp", "lenovo", null],
  "device.devicename": ["kiosk-1", "kiosk-front-2", "lab-1", "pc"],
  "device.operatingsystemversion": ["10.0.19045", "10.0.22000", "10.0.22000.1", "10.0.22631"],
};

function random(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

/** A rule and, written separately from the code under test, what it means for a device. */
interface Sample {
  rule: string;
  matches: (d: Device) => boolean;
}

const versionOf = (v: string) => v.split(".").map(Number);
const compare = (a: string, b: string) => {
  const [x, y] = [versionOf(a), versionOf(b)];
  for (let i = 0; i < 4; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

function sample(next: () => number, depth = 0): Sample {
  const pick = <T,>(items: T[]): T => items[Math.floor(next() * items.length)]!;
  if (depth < 2 && next() < 0.45) {
    const parts = [sample(next, depth + 1), sample(next, depth + 1), ...(next() < 0.3 ? [sample(next, depth + 1)] : [])];
    const and = next() < 0.5;
    return { rule: "(" + parts.map((p) => p.rule).join(and ? " and " : " -or ") + ")", matches: (d) => (and ? parts.every((p) => p.matches(d)) : parts.some((p) => p.matches(d))) };
  }
  const property = pick(Object.keys(VALUES));
  const text = VALUES[property]!.filter((v): v is string => v !== null);
  if (property.endsWith("version")) {
    const op = pick(["eq", "ne", "gt", "ge", "lt", "le"]);
    const v = pick([...text, "10.0.22000.0", "10.0.20000"]);
    const test = (d: number) => (op === "eq" ? d === 0 : op === "ne" ? d !== 0 : op === "gt" ? d > 0 : op === "ge" ? d >= 0 : op === "lt" ? d < 0 : d <= 0);
    return { rule: `(${property} -${op} ${v})`, matches: (d) => test(compare(d[property]!, v)) };
  }
  const op = pick(["eq", "ne", "in", "notIn", "startsWith", "contains", "notContains"]);
  if (op === "in" || op === "notIn") {
    const list = [pick(text), pick(text)];
    return { rule: `(${property} -${op} [${list.map((v) => `"${v.toUpperCase()}"`).join(", ")}])`, matches: (d) => list.includes(d[property] ?? "\u0000") === (op === "in") };
  }
  if (op === "eq" || op === "ne") {
    const v = pick(VALUES[property]!);
    return { rule: `(${property} -${op} ${v === null ? "null" : `"${v}"`})`, matches: (d) => (d[property] === v) === (op === "eq") };
  }
  const v = pick(text).slice(0, 1 + Math.floor(next() * 6));
  const has = (d: Device) => d[property] !== null && (op === "startsWith" ? d[property]!.startsWith(v) : d[property]!.includes(v));
  return { rule: `(${property} -${op} "${v}")`, matches: (d) => has(d) === (op !== "notContains") };
}

test("keptApart: never claimed for two rules that some device passes together", () => {
  const devices: Device[] = [];
  for (const manufacturer of VALUES["device.manufacturer"]!)
    for (const devicename of VALUES["device.devicename"]!)
      for (const version of VALUES["device.operatingsystemversion"]!) devices.push({ "device.manufacturer": manufacturer, "device.devicename": devicename, "device.operatingsystemversion": version });

  const next = random(20261217);
  let claimed = 0;
  let trulyApart = 0;
  for (let i = 0; i < 4000; i++) {
    const [a, b] = [sample(next), sample(next)];
    const [modeA, modeB] = [next() < 0.7 ? "include" : "exclude", next() < 0.7 ? "include" : "exclude"] as const;
    assert.ok(parseRule(a.rule), `not read: ${a.rule}`);
    const filters = { a: { name: "a", rule: a.rule }, b: { name: "b", rule: b.rule } };
    const passes = (s: Sample, mode: string, d: Device) => s.matches(d) === (mode === "include");
    const shared = devices.find((d) => passes(a, modeA, d) && passes(b, modeB, d));
    if (!shared) trulyApart++;
    if (keptApart(all("a", modeA), all("b", modeB), filters)) {
      claimed++;
      assert.equal(shared, undefined, `kept apart, but ${JSON.stringify(shared)} passes both:\n  ${modeA} ${a.rule}\n  ${modeB} ${b.rule}`);
    }
  }
  // And it is not vacuous: a good share of the pairs that really are apart are recognised.
  assert.ok(claimed > 200, `only ${claimed} of ${trulyApart} recognised`);
});
