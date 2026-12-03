import assert from "node:assert/strict";
import { test } from "node:test";
import { definitionChanges } from "../../src/knowledge/definitionChanges.js";

const UAC = "uac_type";
const def = (fields: Record<string, unknown>) => JSON.stringify({ id: UAC, displayName: "Type Of Admin Approval Mode", ...fields });
const legacy = { itemId: `${UAC}_1`, displayName: "Legacy Admin Approval Mode" };
const protection = { itemId: `${UAC}_2`, displayName: "Admin Approval Mode with Administrator protection" };
const catalog = (entries: Record<string, string>) => new Map(Object.entries(entries));

test("definitionChanges: an option added, taken out or renamed, and the default moving", () => {
  const before = catalog({ [UAC]: def({ options: [legacy, { itemId: `${UAC}_3`, displayName: "Old option" }], defaultOptionId: `${UAC}_1` }) });
  const after = catalog({ [UAC]: def({ options: [{ ...legacy, displayName: "Legacy mode" }, protection], defaultOptionId: `${UAC}_2` }) });
  assert.deepEqual(definitionChanges(before, after), [
    { definitionId: UAC, kind: "optionRenamed", from: "Legacy Admin Approval Mode", to: "Legacy mode" },
    { definitionId: UAC, kind: "optionAdded", to: "Admin Approval Mode with Administrator protection" },
    { definitionId: UAC, kind: "optionRemoved", from: "Old option" },
    { definitionId: UAC, kind: "defaultChanged", from: "Legacy Admin Approval Mode", to: "Admin Approval Mode with Administrator protection" },
  ]);
});

test("definitionChanges: a new name, a new range, and a definition no longer in the catalog", () => {
  const before = catalog({
    defer: JSON.stringify({ displayName: "Defer quality updates", valueDefinition: { minimumValue: 0, maximumValue: 30 } }),
    gone: JSON.stringify({ displayName: "Allow Cortana" }),
  });
  const after = catalog({ defer: JSON.stringify({ displayName: "Defer quality updates (days)", valueDefinition: { minimumValue: 0, maximumValue: 35 } }) });
  assert.deepEqual(definitionChanges(before, after), [
    { definitionId: "defer", kind: "renamed", from: "Defer quality updates", to: "Defer quality updates (days)" },
    { definitionId: "defer", kind: "rangeChanged", from: "0–30", to: "0–35" },
    { definitionId: "gone", kind: "removed", from: "Allow Cortana" },
  ]);
});

test("definitionChanges: a reworded description, or a definition new to the catalog, is no change", () => {
  const before = catalog({ [UAC]: def({ description: "Old words.", options: [legacy] }) });
  const after = catalog({ [UAC]: def({ description: "New words.", options: [legacy] }), brand_new: def({}) });
  assert.deepEqual(definitionChanges(before, after), []);
  assert.deepEqual(definitionChanges(after, after), []);
});
