import assert from "node:assert/strict";
import { test } from "node:test";
import { graphGet } from "../src/graph.js";
import { GraphError, graphAnswered } from "../src/graphError.js";
import { graphWrite } from "../src/push/graphWrite.js";

/**
 * What a scan or a push does next ("this policy is gone", "this person may
 * not read it") is decided by the status Graph answered with — carried on
 * the error, not read back out of its message.
 */
test("GraphError", async (t) => {
  const originalFetch = global.fetch;
  t.after(() => {
    global.fetch = originalFetch;
  });
  const answer = (status: number, body: string) => {
    global.fetch = (async () => new Response(body, { status })) as typeof fetch;
  };

  await t.test("a read Graph refuses carries the status, Graph's code and the answer", async () => {
    const body = JSON.stringify({ error: { code: "Forbidden", message: "No access." } });
    answer(403, body);
    const error = await graphGet("token", "/thing").then(
      () => undefined,
      (err: unknown) => err,
    );
    assert.ok(error instanceof GraphError);
    assert.equal(error.status, 403);
    assert.equal(error.code, "Forbidden");
    assert.equal(error.body, body);
    assert.ok(graphAnswered(error, 403));
    assert.ok(!graphAnswered(error, 400, 404));
  });

  await t.test("a write Graph refuses carries them too", async () => {
    answer(404, "not json");
    const error = await graphWrite("token", "PATCH", "/thing", {}).then(
      () => undefined,
      (err: unknown) => err,
    );
    assert.ok(error instanceof GraphError);
    assert.equal(error.status, 404);
    assert.equal(error.code, undefined);
    assert.ok(graphAnswered(error, 400, 404));
  });

  await t.test("an error that only mentions a status in its text is not Graph answering", () => {
    assert.ok(!graphAnswered(new Error("Graph request to https://x failed: 404 Not Found"), 404));
    assert.ok(!graphAnswered("failed: 404", 404));
  });
});
