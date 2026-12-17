import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { fetchScopeTagChoices, scopeTagIdsFrom } from "../../src/push/scopeTags.js";

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const forbidden = () => json({ error: { code: "Forbidden", message: "User is not authorized to perform this operation" } }, 403);
const DEFAULT = { id: "0", displayName: "Default" };
const BERLIN = { id: "7", displayName: "Berlin" };
const MUNICH = { id: "8", displayName: "Munich" };

/** Graph as it answers about scope tags; `answers` by the part of the path that tells the requests apart. */
function graph(answers: Record<string, (init?: RequestInit) => Response>): string[] {
  const asked: string[] = [];
  global.fetch = (async (url: string | URL, init?: RequestInit) => {
    const path = decodeURIComponent(String(url)).split("/deviceManagement/")[1]!;
    asked.push(`${init?.method ?? "GET"} ${path.split("?")[0]}`);
    const key = Object.keys(answers).find((k) => path.startsWith(k));
    return key ? answers[key]!(init) : json({ error: { message: `unexpected ${path}` } }, 404);
  }) as typeof fetch;
  return asked;
}

test("scope tags: someone whose role isn't scoped is offered every tag, starting from Default", async () => {
  graph({ scopedForResource: () => json({ value: false }), roleScopeTags: () => json({ value: [MUNICH, DEFAULT, BERLIN] }) });
  assert.deepEqual(await fetchScopeTagChoices("token"), {
    tags: [{ id: "0", name: "Default" }, { id: "7", name: "Berlin" }, { id: "8", name: "Munich" }],
    preselected: ["0"],
  });
});

test("scope tags: someone scoped is offered the tags on the policies they can see, starting from the ones certain to be theirs", async () => {
  // As Intune answers them (confirmed live): the list of tags is refused, names by id are given.
  const asked = graph({
    scopedForResource: () => json({ value: true }),
    "roleScopeTags/getRoleScopeTagsById": (init) => {
      assert.deepEqual(JSON.parse(String(init?.body)), { roleScopeTagIds: ["7", "8"] });
      return json({ value: [BERLIN, MUNICH] });
    },
    roleScopeTags: forbidden,
    // One policy only Berlin's: Berlin is theirs. One shared with Munich: visible through Berlin, so Munich may not be.
    configurationPolicies: () => json({ value: [{ id: "a", roleScopeTagIds: ["7"] }, { id: "b", roleScopeTagIds: ["7", "8"] }] }),
    deviceCompliancePolicies: () => json({ value: [] }),
    compliancePolicies: forbidden,
  });
  assert.deepEqual(await fetchScopeTagChoices("token"), { tags: [{ id: "7", name: "Berlin" }, { id: "8", name: "Munich" }], preselected: ["7"] });
  assert.equal(asked.includes("GET roleScopeTags"), false, "the list they may not read isn't asked for");
});

test("scope tags: nothing is offered without the permission, in a tenant with only Default, or to someone scoped who sees no policy", async () => {
  const none = { tags: [], preselected: [] };
  graph({ scopedForResource: forbidden });
  assert.deepEqual(await fetchScopeTagChoices("token"), none);

  graph({ scopedForResource: () => json({ value: false }), roleScopeTags: () => json({ value: [DEFAULT] }) });
  assert.deepEqual(await fetchScopeTagChoices("token"), none);

  graph({ scopedForResource: () => json({ value: true }), configurationPolicies: () => json({ value: [] }), deviceCompliancePolicies: () => json({ value: [] }), compliancePolicies: () => json({ value: [] }) });
  assert.deepEqual(await fetchScopeTagChoices("token"), none);

  graph({ scopedForResource: () => json({ value: false }), roleScopeTags: forbidden });
  assert.deepEqual(await fetchScopeTagChoices("token"), none);
});

test("scope tags: a request names them as Intune's ids or not at all", () => {
  assert.deepEqual(scopeTagIdsFrom(["7", "0", "7"]), ["7", "0"]);
  for (const not of [undefined, null, [], "7", [7], ["7", "x"], ["7'); drop"], [""], [{ id: "7" }]]) assert.equal(scopeTagIdsFrom(not), undefined, JSON.stringify(not));
});
