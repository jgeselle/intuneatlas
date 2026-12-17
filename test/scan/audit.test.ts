import assert from "node:assert/strict";
import { test } from "node:test";
import { changedBy, fetchPolicyAudit } from "../../src/scan/audit.js";

/** Graph answering the audit log with `answer`; records what was asked. */
function graph(t: { after: (fn: () => void) => void }, answer: (url: string) => Response) {
  const original = global.fetch;
  t.after(() => {
    global.fetch = original;
  });
  const asked: string[] = [];
  global.fetch = (async (input: string | URL) => {
    asked.push(decodeURIComponent(String(input)));
    return answer(String(input));
  }) as typeof fetch;
  return asked;
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
// As Graph answered in the test tenant: the policy first, then what of it was touched; an app has no sign-in name.
const event = (at: string, op: string, actor: Record<string, unknown>, resourceIds: string[], result = "Success") => ({
  activityDateTime: at,
  activityOperationType: op,
  activityResult: result,
  actor: { userPrincipalName: null, applicationDisplayName: null, servicePrincipalName: null, ...actor },
  resources: resourceIds.map((resourceId) => ({ resourceId })),
});

test("audit: the log is asked for since the scan before, and each event names who did what to which policy", async (t) => {
  const asked = graph(t, () =>
    json(200, {
      value: [
        event("2026-12-10T09:00:00Z", "Patch", { userPrincipalName: "kim@contoso.com", applicationDisplayName: "Microsoft Intune portal extension" }, ["p1"]),
        event("2026-12-10T10:00:00Z", "Create", { applicationDisplayName: "Seeder" }, ["p2", "assignment-1"]),
        event("2026-12-10T11:00:00Z", "Delete", { userPrincipalName: "sam@contoso.com" }, ["p3"]),
        event("2026-12-10T12:00:00Z", "Patch", { userPrincipalName: "kim@contoso.com" }, ["p4"], "Failure"),
        event("2026-12-10T13:00:00Z", "Patch", {}, ["p5"]),
      ],
    }),
  );
  const events = await fetchPolicyAudit("token", "2026-12-09T08:00:00.000Z", new Date("2026-12-11T00:00:00Z"));
  assert.match(asked[0], /\/beta\/deviceManagement\/auditEvents\?\$filter=activityDateTime ge 2026-12-09T08:00:00\.000Z&\$select=/);
  assert.deepEqual(events, [
    { at: "2026-12-10T09:00:00Z", policyId: "p1", by: "kim@contoso.com", deleted: false },
    { at: "2026-12-10T10:00:00Z", policyId: "p2", by: "Seeder", deleted: false },
    { at: "2026-12-10T10:00:00Z", policyId: "assignment-1", by: "Seeder", deleted: false },
    { at: "2026-12-10T11:00:00Z", policyId: "p3", by: "sam@contoso.com", deleted: true },
  ]);
});

test("audit: no earlier scan asks nothing; a scan long ago asks for thirty days; a log that can't be read is no error", async (t) => {
  const asked = graph(t, () => json(403, { error: { code: "Forbidden", message: "Application must have one of the following scopes: DeviceManagementApps.Read.All" } }));
  assert.equal(await fetchPolicyAudit("token", undefined), undefined);
  assert.deepEqual(asked, []);
  assert.equal(await fetchPolicyAudit("token", "2026-01-01T00:00:00Z", new Date("2026-12-11T00:00:00Z")), undefined);
  assert.match(asked[0], /activityDateTime ge 2026-11-11T00:00:00\.000Z/);
});

test("audit: who changed a policy is everyone who wrote to it after the earlier scan and up to the later, each once", () => {
  const events = [
    { at: "2026-12-10T08:00:00Z", policyId: "p", by: "at-the-earlier-scan", deleted: false },
    { at: "2026-12-10T10:00:00Z", policyId: "p", by: "sam", deleted: false },
    { at: "2026-12-10T09:00:00.5Z", policyId: "p", by: "kim", deleted: false },
    { at: "2026-12-10T11:00:00Z", policyId: "p", by: "kim", deleted: false },
    { at: "2026-12-10T11:30:00Z", policyId: "other", by: "lee", deleted: false },
    { at: "2026-12-10T12:00:00Z", policyId: "p", by: "ada", deleted: true },
    { at: "2026-12-10T13:00:00Z", policyId: "p", by: "after-the-later-scan", deleted: false },
  ];
  const window = { since: "2026-12-10T08:00:00.000Z", until: "2026-12-10T12:30:00.000Z" };
  assert.deepEqual(changedBy(events, "p", window), ["kim", "sam"]);
  assert.deepEqual(changedBy(events, "p", { ...window, deleted: true }), ["ada"]);
  assert.deepEqual(changedBy(undefined, "p", window), []);
});
