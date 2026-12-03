import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// The database lives under HOME — a scratch one, set before anything opens it.
const home = mkdtempSync(join(tmpdir(), "intuneatlas-tenants-"));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { getDb } = await import("../../src/storage/db.js");
const { addNote, deleteNote, getAllNotes, getNoteById } = await import("../../src/storage/notes.js");
const { getAllChanges, getChangeById, revertChange, stageChange, updateReason } = await import("../../src/storage/changes.js");
const { addReminder, deleteReminder, getReminder, listReminders } = await import("../../src/storage/reminders.js");
getDb();

after(() => {
  getDb().close();
  rmSync(home, { recursive: true, force: true });
});

test("tenants: the same setting noted, staged and reminded in two tenants stays two tenants' own", () => {
  const camera = { targetKey: "cam::windows10::p1", targetName: "Allow Camera", settingKey: "cam::windows10", policyId: "p1", policyName: "P1", ruleId: "manual", from: "Block", to: "Allow" };
  const contosoChange = stageChange("contoso", camera, "oid", "Alex");
  const fabrikamChange = stageChange("fabrikam", { ...camera, to: "Block" }, "oid", "Alex");
  assert.notEqual(contosoChange.id, fabrikamChange.id, "staging it in one tenant doesn't replace the other's");
  assert.equal(getAllChanges("contoso")["cam::windows10::p1"].to, "Allow");
  assert.equal(getAllChanges("fabrikam")["cam::windows10::p1"].to, "Block");

  // By id, from the wrong tenant: as if it didn't exist — nothing read, changed or deleted.
  assert.equal(getChangeById("contoso", fabrikamChange.id), undefined);
  assert.throws(() => updateReason("contoso", fabrikamChange.id, "Sneaky"), /No staged change/);
  assert.equal(revertChange("contoso", fabrikamChange.id), undefined);
  assert.equal(getChangeById("fabrikam", fabrikamChange.id)?.reason, "");

  const [note] = addNote("contoso", "cam::windows10", "oid", "Alex", "Contoso only");
  assert.equal(getNoteById("fabrikam", note.id), undefined);
  assert.equal(deleteNote("fabrikam", note.id), undefined);
  assert.deepEqual(getAllNotes("contoso")["cam::windows10"].map((n) => n.text), ["Contoso only"]);
  assert.deepEqual(getAllNotes("fabrikam"), {});

  const [reminder] = addReminder("contoso", { targetKey: "cam::windows10", targetName: "Camera", dueOn: "2027-02-01" }, "oid", "Alex");
  assert.equal(getReminder("fabrikam", reminder.id), undefined);
  deleteReminder("fabrikam", reminder.id);
  assert.equal(listReminders("contoso").length, 1);
});

test("tenants: named by domain or by id, a tenant is known by its id", async () => {
  const { tenantIdOf, chosenTenant } = await import("../../src/storage/tenants.js");
  const ID = "72ae02b4-50e5-45b2-884b-87b35ee5ffed";
  let lookups = 0;
  const lookup = async (domain: string) => {
    lookups++;
    assert.equal(domain, "northwind.onmicrosoft.com");
    return ID.toUpperCase();
  };
  assert.equal(await tenantIdOf(" Northwind.onmicrosoft.com ", lookup), ID);
  assert.equal(await tenantIdOf("northwind.onmicrosoft.com", lookup), ID);
  assert.equal(lookups, 1, "looked up once, then remembered — offline commands keep working");
  assert.equal(await tenantIdOf(ID.toUpperCase(), lookup), ID, "an id needs no lookup");
  assert.equal(lookups, 1);

  assert.equal(await chosenTenant("NORTHWIND.onmicrosoft.com"), ID, "the remembered id, whatever the case");
});
