import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { graphWrite } from "../../src/push/graphWrite.js";
import { pushToExistingPolicy, PushRefused } from "../../src/push/index.js";

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

// As Intune answers someone whose role covers one scope tag (test/live/scoped.live.ts): 400, with its reason as JSON inside the message.
const intune = (message: string, code = "ConditionNotMet") =>
  new Response(JSON.stringify({ error: { code, message: JSON.stringify({ _version: 3, Message: `${message} - Operation ID (for customer support): 0000 - Activity ID: 0000`, CustomApiErrorPhrase: "" }) } }), {
    status: 400,
    statusText: "Bad Request",
    headers: { "content-type": "application/json" },
  });
const answering = (response: () => Response) => {
  global.fetch = (async () => response()) as typeof fetch;
};
const refused = (says: RegExp) => (err: unknown) => err instanceof PushRefused && says.test(err.message) && !/graph\.microsoft\.com|Operation ID/.test(err.message);

test("push: a write Intune refuses because of the person's role is declined with the reason, not Graph's raw answer", async () => {
  answering(() => intune("Resource does not contain a tag allowed by the current role."));
  await assert.rejects(graphWrite("token", "PUT", "/deviceManagement/configurationPolicies/p1", {}), refused(/isn't within the scope tags your Intune role covers/));

  answering(() => intune("Scope Group violation"));
  await assert.rejects(graphWrite("token", "PATCH", "/deviceManagement/configurationPolicies/p1", {}), refused(/assigned to a group outside the groups your Intune role covers/));

  answering(() => intune("Added a tag which is not allowed by the current role: 0", "BadRequest"));
  await assert.rejects(graphWrite("token", "POST", "/deviceManagement/configurationPolicies", {}), refused(/one of the scope tags chosen isn't one your Intune role covers/));

  answering(() => intune("Must define one or more tags allowed by the current role.", "BadRequest"));
  await assert.rejects(graphWrite("token", "POST", "/deviceManagement/configurationPolicies", {}), refused(/carries none of them/));
});

test("push: any other refusal still comes through as Graph's own error", async () => {
  answering(() => intune("Setting instance is not valid.", "BadRequest"));
  await assert.rejects(graphWrite("token", "PUT", "/deviceManagement/configurationPolicies/p1", {}), (err: unknown) => !(err instanceof PushRefused) && err instanceof Error && /Setting instance is not valid/.test(err.message));
});

test("push: a policy outside the person's scope tags is said to be outside them, not to no longer exist", async () => {
  // Reading it is refused the same way as writing it.
  answering(() => intune("Resource does not contain a tag allowed by the current role."));
  const node = { kind: "simple" as const, definitionId: "x", name: "X", value: 1 };
  await assert.rejects(pushToExistingPolicy("token", { policyId: "p1", definitionId: "x", node, from: "0" }), refused(/isn't within the scope tags your Intune role covers/));
  await assert.rejects(pushToExistingPolicy("token", { policyId: "p1", definitionId: "compliance.windows10.passwordMinimumLength", node, from: "0" }), refused(/isn't within the scope tags/));

  // One that really is gone still says so.
  answering(() => intune("Not found", "ResourceNotFound"));
  await assert.rejects(pushToExistingPolicy("token", { policyId: "p1", definitionId: "compliance.windows10.passwordMinimumLength", node, from: "0" }), (err: unknown) => err instanceof PushRefused && /no longer exists/.test(err.message));
});
