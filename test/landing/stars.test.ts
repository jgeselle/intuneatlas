import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Plain JavaScript, run by Cloudflare — loaded by path so it needs no types here.
const load = (path: string) => import(new URL(path, import.meta.url).href);
const { onRequest } = await load("../../functions/index.js");
const { refreshStars } = await load("../../infra/stars-worker/worker.js");

const PAGE = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
const kv = (initial: Record<string, string> = {}) => {
  const values = new Map(Object.entries(initial));
  const writes: string[] = [];
  return { values, writes, get: async (key: string) => values.get(key) ?? null, put: async (key: string, value: string) => void (values.set(key, value), writes.push(value)) };
};
const visit = async (env: object, headers: Record<string, string> = {}) => {
  let asked: Request | undefined;
  const response: Response = await onRequest({
    request: new Request("https://intuneatlas.com/", { headers }),
    env,
    next: async (request: Request) => ((asked = request), new Response(PAGE, { headers: { "content-type": "text/html", ETag: '"deploy"' } })),
  });
  return { response, html: await response.text(), asked: asked! };
};
const shown = (html: string) => html.match(/<b id="live-stars">([^<]*)<\/b>/)?.[1];

test("the landing page shows the saved star count — and, with none to read, the real one it was deployed with", async () => {
  assert.equal(shown((await visit({ LIVE: kv({ stars: "1284" }) })).html), "1,284");

  const deployed = shown(PAGE);
  assert.match(deployed ?? "", /^[\d,]+$/);
  assert.equal(shown((await visit({})).html), deployed, "the namespace isn't bound");
  assert.equal(shown((await visit({ LIVE: kv() })).html), deployed, "nothing saved yet");
  assert.equal(shown((await visit({ LIVE: kv({ stars: "<script>" }) })).html), deployed, "only ever a number");
  assert.equal(shown((await visit({ LIVE: { get: async () => Promise.reject(new Error("KV is down")) } })).html), deployed);
});

test("the landing page is always sent whole, with the site's security headers and nothing a browser could revalidate an old count against", async () => {
  const { response, asked } = await visit({ LIVE: kv({ stars: "7" }) }, { "If-None-Match": '"deploy"' });
  assert.equal(asked.headers.get("If-None-Match"), null);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("ETag"), null);
  assert.match(response.headers.get("Content-Security-Policy") ?? "", /default-src 'none'/);

  // What the Function sets by hand is what _headers gives every other page.
  const headersFile = readFileSync(new URL("../../_headers", import.meta.url), "utf8");
  for (const name of ["X-Content-Type-Options", "Referrer-Policy", "Permissions-Policy", "Content-Security-Policy"]) {
    assert.ok(headersFile.includes(`${name}: ${response.headers.get(name)}`), name);
  }
});

test("the star count worker saves what GitHub says, writes only a changed number, and keeps the last one when GitHub refuses", async () => {
  const github = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
  const store = kv();
  assert.equal(await refreshStars({ LIVE: store }, github(200, { stargazers_count: 12 })), 12);
  await refreshStars({ LIVE: store }, github(200, { stargazers_count: 12 }));
  assert.deepEqual(store.writes, ["12"], "the same number isn't written twice");

  await assert.rejects(refreshStars({ LIVE: store }, github(403, { message: "rate limit exceeded" })), /GitHub answered 403/);
  await assert.rejects(refreshStars({ LIVE: store }, github(200, { message: "no count" })), /no star count/);
  assert.equal(store.values.get("stars"), "12");

  await refreshStars({ LIVE: store }, github(200, { stargazers_count: 13 }));
  assert.deepEqual(store.writes, ["12", "13"]);
});
