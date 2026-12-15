import assert from "node:assert/strict";
import { test } from "node:test";
import { widsOfAccessToken } from "../../src/auth/claims.js";
import { can, effectiveRole, type Capability } from "../../src/auth/roles.js";

const GLOBAL_ADMIN = "62e90394-69f5-4237-9190-012177145e10";
const INTUNE_ADMIN = "3a2c62db-5318-420d-8d74-23affee5d9d5";
const HELPDESK_ADMIN = "729827e3-9c14-49f7-bb1b-9608f156bbb8";

test("effectiveRole: an Intune or Global Administrator in Entra is an admin, anyone else a member", () => {
  assert.equal(effectiveRole([GLOBAL_ADMIN]), "admin");
  assert.equal(effectiveRole([HELPDESK_ADMIN, INTUNE_ADMIN.toUpperCase()]), "admin", "any one of them, in any case");
  assert.equal(effectiveRole([HELPDESK_ADMIN]), "member", "another directory role isn't enough");
  assert.equal(effectiveRole(undefined), "member");
  assert.equal(effectiveRole(undefined, [INTUNE_ADMIN]), "admin", "the access token's claim counts when the ID token has none");
  assert.equal(effectiveRole("not a list", [42]), "member", "a malformed claim is no claim");
});

test("widsOfAccessToken: reads the claim out of the token, and nothing out of anything else", () => {
  const token = ["header", Buffer.from(JSON.stringify({ wids: [INTUNE_ADMIN] })).toString("base64url"), "signature"].join(".");
  assert.deepEqual(widsOfAccessToken(token), [INTUNE_ADMIN]);
  assert.equal(widsOfAccessToken("not.a-token"), undefined);
  assert.equal(widsOfAccessToken(undefined), undefined);
});

test("can: anyone signed in views, notes, stages, scans, reviews and pushes — Intune decides what the push may change", () => {
  for (const capability of ["view", "note", "stage", "scan", "push"] satisfies Capability[]) {
    assert.equal(can("member", capability), true, capability);
    assert.equal(can(null, capability), false, `${capability} needs someone signed in`);
  }
});

test("can: managing baselines takes an admin", () => {
  assert.equal(can("admin", "manageBaselines"), true);
  assert.equal(can("member", "manageBaselines"), false);
  assert.equal(can("admin", "configure"), true);
  assert.equal(can("member", "configure"), false);
});

test("can: a member edits, reverts and deletes only what they made; an admin anyone's", () => {
  for (const capability of ["editChange", "revertChange", "deleteNote"] satisfies Capability[]) {
    assert.equal(can("member", capability, { ownerId: "me", viewerId: "me" }), true, capability);
    assert.equal(can("member", capability, { ownerId: "someone-else", viewerId: "me" }), false, capability);
    assert.equal(can("admin", capability, { ownerId: "someone-else", viewerId: "me" }), true, capability);
  }
  // A row from before owners were kept is no one's.
  assert.equal(can("member", "editChange", { ownerId: "", viewerId: "" }), false);
  assert.equal(can("member", "editChange"), false);
});
