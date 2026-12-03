import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// The database lives under HOME — a scratch one, set before anything opens it.
const home = mkdtempSync(join(tmpdir(), "intuneatlas-definition-changes-"));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { getDb } = await import("../../src/storage/db.js");
const { definitionChangesFor, recordDefinitionChanges } = await import("../../src/storage/definitionChanges.js");

after(() => {
  getDb().close();
  rmSync(home, { recursive: true, force: true });
});

test("definition changes: kept under the day they were noticed, given back newest first, only for the definitions asked about", () => {
  recordDefinitionChanges([{ definitionId: "uac", kind: "optionAdded", to: "Administrator protection" }], "2026-05-01");
  recordDefinitionChanges(
    [
      { definitionId: "uac", kind: "defaultChanged", from: "Legacy", to: "Administrator protection" },
      { definitionId: "cortana", kind: "removed", from: "Allow Cortana" },
    ],
    "2026-12-03",
  );
  recordDefinitionChanges([], "2026-12-04");

  assert.deepEqual(definitionChangesFor(["uac", "not_changed"]), {
    uac: [
      { definitionId: "uac", noticedOn: "2026-12-03", kind: "defaultChanged", from: "Legacy", to: "Administrator protection" },
      { definitionId: "uac", noticedOn: "2026-05-01", kind: "optionAdded", to: "Administrator protection" },
    ],
  });
  assert.deepEqual(definitionChangesFor([]), {});
});
