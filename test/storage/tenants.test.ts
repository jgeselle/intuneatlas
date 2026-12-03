import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";

// The database lives under HOME — a scratch one, set before anything opens it.
const home = mkdtempSync(join(tmpdir(), "intuneatlas-tenants-"));
process.env.HOME = home;
process.env.USERPROFILE = home;

// A database from before tenants were kept apart: a note, a staged change and a reminder with no tenant, two
// tenants scanned (fabrikam last), and the baselines of every tenant in one shared folder.
mkdirSync(join(home, ".intuneatlas", "baselines", "oib", "windows-4.0.1"), { recursive: true });
writeFileSync(join(home, ".intuneatlas", "baselines", "oib", "windows-4.0.1", "p.json"), "{}");
{
  const old = new DatabaseSync(join(home, ".intuneatlas", "intuneatlas.db"));
  old.exec(`
    CREATE TABLE scans (id INTEGER PRIMARY KEY AUTOINCREMENT, scanned_at TEXT NOT NULL, flow TEXT NOT NULL, tenant TEXT NOT NULL, policy_count INTEGER NOT NULL, setting_count INTEGER NOT NULL DEFAULT 0, conflict_count INTEGER NOT NULL DEFAULT 0, below_baseline_count INTEGER NOT NULL DEFAULT 0);
    INSERT INTO scans (scanned_at, flow, tenant, policy_count) VALUES ('2026-12-01T08:00:00Z', 'test', 'contoso', 1), ('2026-12-02T08:00:00Z', 'test', 'fabrikam', 1);
    CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, target_key TEXT NOT NULL, author TEXT NOT NULL, author_id TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, text TEXT NOT NULL);
    INSERT INTO notes (target_key, author, author_id, created_at, text) VALUES ('cam::windows10', 'Alex', 'oid', '2026-11-01', 'From before');
    CREATE TABLE staged_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, target_key TEXT NOT NULL, target_name TEXT NOT NULL, rule_id TEXT NOT NULL, from_value TEXT NOT NULL, to_value TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', reviewed_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE UNIQUE INDEX idx_staged_changes_target ON staged_changes(target_key);
    INSERT INTO staged_changes (target_key, target_name, rule_id, from_value, to_value, created_at, updated_at) VALUES ('cam::windows10::new::a', 'Camera', 'manual', 'Block', 'Allow', '2026-11-01', '2026-11-01');
    CREATE TABLE reminders (id INTEGER PRIMARY KEY AUTOINCREMENT, target_key TEXT NOT NULL, target_name TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', due_on TEXT NOT NULL, repeat_months INTEGER, created_by TEXT NOT NULL, created_by_id TEXT NOT NULL, created_at TEXT NOT NULL);
    INSERT INTO reminders (target_key, target_name, due_on, created_by, created_by_id, created_at) VALUES ('cam::windows10', 'Camera', '2027-01-01', 'Alex', 'oid', '2026-11-01');
  `);
  old.close();
}

const { getDb } = await import("../../src/storage/db.js");
const { addNote, deleteNote, getAllNotes, getNoteById } = await import("../../src/storage/notes.js");
const { getAllChanges, getChangeById, revertChange, stageChange, updateReason } = await import("../../src/storage/changes.js");
const { addReminder, deleteReminder, getReminder, listReminders } = await import("../../src/storage/reminders.js");
const { userBaselinesDir } = await import("../../src/baselines/loader.js");
getDb();

after(() => {
  getDb().close();
  rmSync(home, { recursive: true, force: true });
});

test("tenants: what was stored before tenants were kept apart becomes the tenant scanned last's — baselines too", () => {
  assert.deepEqual(Object.keys(getAllNotes("fabrikam")), ["cam::windows10"]);
  assert.deepEqual(Object.keys(getAllChanges("fabrikam")), ["cam::windows10::new::a"]);
  assert.equal(listReminders("fabrikam").length, 1);
  assert.deepEqual([getAllNotes("contoso"), getAllChanges("contoso"), listReminders("contoso")], [{}, {}, []]);

  assert.equal(existsSync(join(userBaselinesDir("fabrikam"), "oib", "windows-4.0.1", "p.json")), true);
  assert.equal(existsSync(join(home, ".intuneatlas", "baselines")), false, "moved, not copied");
  assert.equal(existsSync(userBaselinesDir("contoso")), false);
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
  assert.deepEqual(getAllNotes("fabrikam")["cam::windows10"].map((n) => n.text), ["From before"]);

  const [reminder] = addReminder("contoso", { targetKey: "cam::windows10", targetName: "Camera", dueOn: "2027-02-01" }, "oid", "Alex");
  assert.equal(getReminder("fabrikam", reminder.id), undefined);
  deleteReminder("fabrikam", reminder.id);
  assert.equal(listReminders("contoso").length, 1);
});
