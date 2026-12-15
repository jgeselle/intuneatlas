import assert from "node:assert/strict";
import { test } from "node:test";
import { identityFromAccount } from "../../src/auth/webSession.js";

// Minimal shape identityFromAccount actually reads — not the full
// @azure/msal-node AccountInfo type, which carries a lot more than this.
function account(overrides: { localAccountId: string; name?: string; username: string; wids?: string[] }) {
  return {
    localAccountId: overrides.localAccountId,
    name: overrides.name,
    username: overrides.username,
    idTokenClaims: overrides.wids ? { wids: overrides.wids } : undefined,
  } as unknown as Parameters<typeof identityFromAccount>[0];
}

test("identityFromAccount: id comes from localAccountId (the oid claim), not the display name", () => {
  const identity = identityFromAccount(account({ localAccountId: "oid-123", name: "Jan Janssen", username: "jan@contoso.com" }));
  assert.equal(identity.id, "oid-123");
  assert.equal(identity.name, "Jan Janssen");
  assert.notEqual(identity.id, identity.name);
});

test("identityFromAccount: two users sharing a display name resolve to different ids", () => {
  // The exact scenario the display-name-keyed ownership bug allowed: two
  // real people named "Jan Janssen" in the same tenant must not collide.
  const jan1 = identityFromAccount(account({ localAccountId: "oid-aaa", name: "Jan Janssen", username: "jan1@contoso.com" }));
  const jan2 = identityFromAccount(account({ localAccountId: "oid-bbb", name: "Jan Janssen", username: "jan2@contoso.com" }));
  assert.equal(jan1.name, jan2.name);
  assert.notEqual(jan1.id, jan2.id);
});

test("identityFromAccount: renaming a user (name changes) doesn't change id", () => {
  const before = identityFromAccount(account({ localAccountId: "oid-123", name: "Jan Janssen", username: "jan@contoso.com" }));
  const after = identityFromAccount(account({ localAccountId: "oid-123", name: "Jan Something-Else", username: "jan@contoso.com" }));
  assert.equal(before.id, after.id);
  assert.notEqual(before.name, after.name);
});

test("identityFromAccount: falls back to username for name when Entra doesn't supply one, but id is always localAccountId", () => {
  const identity = identityFromAccount(account({ localAccountId: "oid-123", username: "jan@contoso.com" }));
  assert.equal(identity.name, "jan@contoso.com");
  assert.equal(identity.id, "oid-123");
});

test("identityFromAccount: an Intune Administrator in Entra, by the ID token's or the access token's wids, is an admin", () => {
  const INTUNE_ADMIN = "3a2c62db-5318-420d-8d74-23affee5d9d5";
  assert.equal(identityFromAccount(account({ localAccountId: "oid-1", username: "a@x.com", wids: [INTUNE_ADMIN] })).role, "admin");
  const accessToken = ["h", Buffer.from(JSON.stringify({ wids: [INTUNE_ADMIN] })).toString("base64url"), "s"].join(".");
  assert.equal(identityFromAccount(account({ localAccountId: "oid-1", username: "a@x.com" }), accessToken).role, "admin");
  assert.equal(identityFromAccount(account({ localAccountId: "oid-1", username: "a@x.com" })).role, "member");
});

test("sessions: one ends when it is as old as its cookie may get, and old ones are cleared when a new one starts", async () => {
  const { createSessionStore } = await import("../../src/auth/webSession.js");
  let now = 1_000;
  const week = 7 * 24 * 60 * 60 * 1000;
  const sessions = createSessionStore<string>(week, () => now);

  sessions.start("a", "Ada");
  assert.equal(sessions.get("a"), "Ada");
  assert.equal(sessions.get("unknown"), undefined);
  assert.equal(sessions.get(undefined), undefined);

  now += week - 1;
  assert.equal(sessions.get("a"), "Ada", "still good a moment before the week is up");
  // Using a session doesn't make it last longer: its cookie has the same seven days.
  now += 1;
  assert.equal(sessions.get("a"), undefined);
  assert.equal(sessions.size, 0, "asked for after its time, it is gone");

  // Sessions nobody comes back for — a browser that was closed for good — go when the next person signs in.
  sessions.start("b", "Bo");
  sessions.start("c", "Cy");
  now += week;
  sessions.start("d", "Di");
  assert.equal(sessions.size, 1);
  assert.equal(sessions.get("d"), "Di");

  sessions.end("d");
  sessions.end(undefined);
  assert.equal(sessions.get("d"), undefined);
});

test("sessions: only Entra saying the person must sign in again ends one — not Entra being out of reach", async () => {
  const { signInEnded } = await import("../../src/auth/webSession.js");
  const { InteractionRequiredAuthError, ServerError } = await import("@azure/msal-node");

  // The account was disabled, or its sessions revoked: AADSTS50057 / AADSTS50173 come back as invalid_grant.
  assert.equal(signInEnded(new InteractionRequiredAuthError("invalid_grant", "AADSTS50173: The provided grant has expired due to it being revoked.")), true);
  assert.equal(signInEnded(new InteractionRequiredAuthError("interaction_required", "AADSTS50076: multi-factor authentication is required.")), true);

  assert.equal(signInEnded(new ServerError("temporarily_unavailable", "AADSTS90033: A transient error has occurred.")), false);
  assert.equal(signInEnded(new TypeError("fetch failed")), false);
  assert.equal(signInEnded(new Error("invalid_grant")), false, "a message that only mentions it is not Entra saying so");
  assert.equal(signInEnded(undefined), false);
});
