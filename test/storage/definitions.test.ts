import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// The database lives under HOME — a scratch one, set before anything opens it.
const home = mkdtempSync(join(tmpdir(), "intuneatlas-definitions-"));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { getDb } = await import("../../src/storage/db.js");
const { definitionStore } = await import("../../src/storage/definitions.js");

after(() => {
  getDb().close();
  rmSync(home, { recursive: true, force: true });
});

test("definitionStore: keeps an answer, replaces it, and stops returning it once it's too old", () => {
  assert.equal(definitionStore.get("configurationSettings/a", 1000), undefined);
  definitionStore.set("configurationSettings/a", '{"v":1}');
  definitionStore.set("configurationSettings/a", '{"v":2}');
  assert.equal(definitionStore.get("configurationSettings/a", 60_000), '{"v":2}');
  assert.equal(definitionStore.get("configurationSettings/a", 0), undefined);
});

test("definitionStore: many entries go in together", () => {
  definitionStore.setMany(Array.from({ length: 500 }, (_, i) => [`configurationSettings/many_${i}`, `{"i":${i}}`]));
  assert.equal(definitionStore.get("configurationSettings/many_499", 60_000), '{"i":499}');
});

test("definitionStore.catalog: the Settings Catalog definitions of the last download only — not one kept since from a policy", async () => {
  getDb().exec("DELETE FROM definition_cache");
  assert.equal(definitionStore.catalog!(), undefined, "no download yet");
  definitionStore.setMany([
    ["configurationSettings/x", '{"displayName":"X"}'],
    ["complianceSettings/linux", '{"displayName":"Linux"}'],
    ["category/c", '"Defender"'],
    ["catalog", '{"definitions":2}'],
  ]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  definitionStore.set("configurationSettings/from_a_policy", '{"displayName":"Newer than the catalog"}');
  assert.deepEqual(definitionStore.catalog!(), new Map([["x", '{"displayName":"X"}']]));
});
