import assert from "node:assert/strict";
import { test } from "node:test";
import type { Role } from "../../src/auth/roles.js";
import { allows, mayReview } from "../../web/src/lib/permissions.js";
import type { Session } from "../../web/src/types.js";

const as = (role: Role, id = "me"): Session => ({ id, name: "Someone", email: "someone@example.com", role });
const ROLES = ["member", "admin"] as const;

/** Each role against something they made, something someone else made, and something made before ownership was kept. */
function table(decide: (viewer: Session, ownerId: string) => boolean): Record<string, [boolean, boolean, boolean]> {
  return Object.fromEntries(ROLES.map((role) => [role, [decide(as(role), "me"), decide(as(role), "someone-else"), decide(as(role), "")]]));
}

test("what each person is offered across the app", () => {
  const expected: Record<Role, Record<string, boolean>> = {
    member: { note: true, stage: true, scan: true, push: true, manageBaselines: false, configure: false },
    admin: { note: true, stage: true, scan: true, push: true, manageBaselines: true, configure: true },
  };
  for (const role of ROLES) {
    for (const [capability, allowed] of Object.entries(expected[role])) {
      assert.equal(allows(as(role), capability as "note"), allowed, `${role} ${capability}`);
    }
  }
  // Nobody signed in (the UI on its own, under vite dev) is offered nothing.
  for (const capability of ["view", "note", "stage", "scan", "push", "manageBaselines", "configure"] as const) assert.equal(allows(null, capability), false, capability);
});

test("editing, reverting and deleting: your own, or anything as an admin", () => {
  for (const capability of ["editChange", "revertChange", "deleteNote"] as const) {
    assert.deepEqual(
      table((viewer, ownerId) => allows(viewer, capability, ownerId)),
      {
        // Something made before ownership was kept is no one's own.
        member: [true, false, false],
        admin: [true, true, true],
      },
      capability,
    );
  }
});

test("reviewing: anyone signed in, their own change too", () => {
  assert.deepEqual(table((viewer, stagedBy) => mayReview(viewer, { stagedBy })), { member: [true, true, true], admin: [true, true, true] });
  assert.equal(mayReview(null, { stagedBy: "me" }), false);
});
