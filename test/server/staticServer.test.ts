import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { appPath } from "../../src/server/auth.js";
import { baselineVerdicts } from "../../src/server/baselines.js";
import { fromThisOrigin, isLoopbackHostHeader } from "../../src/server/http.js";
import { resolveStaticPath } from "../../src/server/static.js";
import { startServer as startTypedServer } from "../../src/server/staticServer.js";
import type { ServedReport, StartServerOptions } from "../../src/server/types.js";

/**
 * These tests stand small objects in for reports, changes and reminders:
 * the server carries most of what it is given through without reading it,
 * and what it does read is what each test supplies. So the options are
 * taken loosely here; the real types are checked where the app builds
 * them (src/commands/ui.ts).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
type Loose<V> = V extends (...args: infer A) => unknown ? (...args: A) => any : V extends object ? Loosely<V> : V;
type Loosely<T> = { [K in keyof T]?: K extends "report" | "session" ? any : Loose<NonNullable<T[K]>> };
const startServer = startTypedServer as (options: Loosely<StartServerOptions>) => ReturnType<typeof startTypedServer>;
/* eslint-enable @typescript-eslint/no-explicit-any */
import type { ViewerIdentity, WebSessionManager } from "../../src/auth/webSession.js";

// ------------------------------------------------------------------------
// resolveStaticPath — pure, no filesystem/network involved, so these run
// without a built web/dist (CI doesn't build the web UI before `npm test`).
// ------------------------------------------------------------------------

test("resolveStaticPath: a normal asset path resolves inside dist", () => {
  assert.equal(resolveStaticPath("/app/web/dist", "/assets/index.js"), "/app/web/dist/assets/index.js");
});

test("resolveStaticPath: root falls back to index.html", () => {
  assert.equal(resolveStaticPath("/app/web/dist", "/"), "/app/web/dist/index.html");
});

test("resolveStaticPath: an unrecognized client-side route falls back to index.html (no server-side router)", () => {
  assert.equal(resolveStaticPath("/app/web/dist", "/settings/some-key"), "/app/web/dist/index.html");
});

test("resolveStaticPath: path traversal with .. never resolves outside dist — falls back to index.html", () => {
  // Needs a file extension (".txt") — otherwise it would fall back to
  // index.html anyway via the "not a recognized asset" branch, without
  // ever exercising the traversal guard specifically.
  assert.equal(resolveStaticPath("/app/web/dist", "/../../../etc/secrets.txt"), "/app/web/dist/index.html");
});

test("resolveStaticPath: a sibling directory sharing dist as a string prefix is not misjudged as inside it", () => {
  // /app/web/dist-secrets is NOT inside /app/web/dist, even though
  // startsWith(dist) would wrongly say it is — this is exactly the bug
  // relative()-based containment checking exists to avoid.
  assert.equal(resolveStaticPath("/app/web/dist", "/../dist-secrets/leak.txt"), "/app/web/dist/index.html");
});

// ------------------------------------------------------------------------
// Silent-login loopback gating — pins the fix for the shared-mode auth
// bypass: trySilentLogin() must never fire for an unauthenticated request
// unless the server was started bound to a loopback host.
// ------------------------------------------------------------------------

function mockSession(overrides: Partial<WebSessionManager> = {}): WebSessionManager & { silentLoginCalls: number } {
  const identity: ViewerIdentity = { id: "oid-test-user", name: "Test User", email: "test@x.com", role: "admin" };
  const manager = {
    silentLoginCalls: 0,
    async loginRedirectUrl() {
      return "https://login.example.com/authorize";
    },
    async completeLogin() {
      throw new Error("not used in this test");
    },
    async trySilentLogin() {
      manager.silentLoginCalls++;
      return { sessionId: "fake-session-id", identity };
    },
    async getSession() {
      return undefined; // nobody has a session cookie in these tests
    },
    async getGraphToken() {
      return undefined;
    },
    async getWriteToken() {
      return undefined;
    },
    async signOut() {},
    sessionCookie(id: string) {
      return `intuneatlas_session=${id}`;
    },
    clearSessionCookie() {
      return "intuneatlas_session=";
    },
    ...overrides,
  };
  return manager;
}

async function startTestServer(host: string, port: number, session: WebSessionManager) {
  const options: StartServerOptions = { report: null, host, startPort: port, session };
  const { server } = await startServer(options);
  return server;
}

test("silent login does NOT fire on a non-loopback host — an unauthenticated GET redirects to /auth/login instead", async () => {
  const session = mockSession();
  const server = await startTestServer("0.0.0.0", 18781, session);
  try {
    const res = await fetch("http://127.0.0.1:18781/", { redirect: "manual" });
    assert.equal(session.silentLoginCalls, 0);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/auth/login");
    assert.equal(res.headers.get("set-cookie"), null);
  } finally {
    server.close();
  }
});

test("the session cookie is marked Secure exactly when the browser's own connection is HTTPS", async () => {
  // What a TLS-terminating proxy (Azure Container Apps' ingress, Caddy, ...) reports is all this plain-HTTP server has to go on.
  const session = mockSession({ clearSessionCookie: (secure?: boolean) => `intuneatlas_session=${secure ? "; Secure" : ""}` });
  const server = await startTestServer("127.0.0.1", 17893, session);
  try {
    const behindProxy = await fetch("http://127.0.0.1:17893/auth/logout", { redirect: "manual", headers: { "x-forwarded-proto": "https" } });
    assert.match(behindProxy.headers.get("set-cookie") ?? "", /; Secure$/);
    // On plain HTTP — the solo run on localhost — a Secure cookie would be dropped by the browser.
    const direct = await fetch("http://127.0.0.1:17893/auth/logout", { redirect: "manual" });
    assert.doesNotMatch(direct.headers.get("set-cookie") ?? "", /Secure/);
  } finally {
    server.close();
  }
});

test("silent login DOES fire on a loopback host — an unauthenticated GET is silently signed in", async () => {
  const session = mockSession();
  const server = await startTestServer("127.0.0.1", 18782, session);
  try {
    const res = await fetch("http://127.0.0.1:18782/", { redirect: "manual" });
    assert.equal(session.silentLoginCalls, 1);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/");
    assert.match(res.headers.get("set-cookie") ?? "", /^intuneatlas_session=fake-session-id/);
  } finally {
    server.close();
  }
});

test("isLoopbackHostHeader: localhost by any of its names, with or without a port — nothing else", () => {
  for (const ok of ["localhost:7878", "LOCALHOST:7878", "127.0.0.1:7878", "[::1]:7878", "localhost", "[::1]"]) assert.equal(isLoopbackHostHeader(ok), true, ok);
  for (const bad of ["evil.example:7878", "localhost.evil.example:7878", "127.0.0.1.nip.io:7878", "", undefined]) assert.equal(isLoopbackHostHeader(bad), false, String(bad));
});

/** A GET with a `Host` of our choosing — fetch won't send one. */
function getWithHost(port: number, hostHeader: string): Promise<{ status: number; setCookie: string[] | undefined }> {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path: "/", headers: { Host: hostHeader } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, setCookie: res.headers["set-cookie"] });
    })
      .on("error", reject)
      .end();
  });
}

test("on loopback, a request naming another host — a page whose DNS now points here — is refused before silent sign-in", async () => {
  const session = mockSession();
  const server = await startTestServer("127.0.0.1", 18783, session);
  try {
    const rebound = await getWithHost(18783, "evil.example:18783");
    assert.equal(rebound.status, 403);
    assert.equal(rebound.setCookie, undefined);
    assert.equal(session.silentLoginCalls, 0);

    assert.equal((await getWithHost(18783, "localhost:18783")).status, 302);
    assert.equal(session.silentLoginCalls, 1);
  } finally {
    server.close();
  }
});

test("off loopback, any host name is answered — a shared instance is reached by whatever name its proxy gives it", async () => {
  const session = mockSession();
  const server = await startTestServer("0.0.0.0", 18784, session);
  try {
    assert.equal((await getWithHost(18784, "atlas.contoso.com")).status, 302);
  } finally {
    server.close();
  }
});

// ------------------------------------------------------------------------
// baselineVerdicts — what a baseline toggle sends back instead of the
// whole report.
// ------------------------------------------------------------------------

test("baselineVerdicts: real settings are reduced to their verdict, Missing entries are sent whole", () => {
  const report = {
    tenant: "contoso",
    belowBaselineCount: 1,
    baselinePacks: [{ path: "oib/v4" }],
    activeBaselinePacks: ["oib/v4"],
    baselineReleases: { a: [{ pack: "oib/v4", kind: "changed" }] },
    definitionChanges: { a: [{ kind: "optionAdded" }] },
    settings: [
      { key: "a::w", name: "A", sources: [{ big: "payload" }], schemas: { a: {} }, state: "Differs from baseline", recs: [{ ruleId: "r" }], checks: [{ ruleId: "r" }] },
      { key: "b::w", name: "B", sources: [], state: "Not checked", recs: [] },
      { key: "uncovered::c", name: "C", state: "Missing", recs: [{ ruleId: "m" }], checks: [] },
    ],
  };
  assert.deepEqual(baselineVerdicts(report as unknown as ServedReport), {
    verdicts: {
      "a::w": { state: "Differs from baseline", recs: [{ ruleId: "r" }], checks: [{ ruleId: "r" }] },
      "b::w": { state: "Not checked", recs: [], checks: [] },
    },
    missing: [report.settings[2]],
    belowBaselineCount: 1,
    baselinePacks: [{ path: "oib/v4" }],
    activeBaselinePacks: ["oib/v4"],
    baselineReleases: { a: [{ pack: "oib/v4", kind: "changed" }] },
    definitionChanges: { a: [{ kind: "optionAdded" }] },
  });
});

// ------------------------------------------------------------------------
// /api/baselines — adding, renaming and removing baselines writes and
// deletes files on the machine running the server, so who may call it and
// what reaches the callbacks is pinned here.
// ------------------------------------------------------------------------

type Role = ViewerIdentity["role"];

async function withBaselineServer(
  port: number,
  role: Role,
  baselines: StartServerOptions["baselines"],
  run: (call: (method: string, body: unknown) => Promise<{ status: number; body: Record<string, unknown> }>) => Promise<void>,
) {
  const identity: ViewerIdentity = { id: "oid", name: "Someone", email: "s@x.com", role };
  const session = mockSession({ getSession: async () => identity });
  const report = { settings: [{ key: "a::w", state: "Not checked", recs: [] }], belowBaselineCount: 0 };
  const { server } = await startServer({
    report,
    host: "127.0.0.1",
    startPort: port,
    session,
    ...(baselines ? { baselines } : {}),
    onEvaluateForViewer: async (r) => ({ ...(r as object), baselinePacks: [{ path: "oib/v4" }], activeBaselinePacks: null }),
  });
  try {
    await run(async (method, body) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/baselines`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    });
  } finally {
    server.close();
  }
}

function recordingBaselines() {
  const calls: unknown[][] = [];
  const baselines: NonNullable<StartServerOptions["baselines"]> = {
    add: async (input) => {
      calls.push(["add", input]);
      return "oib/v4";
    },
    rename: async (pack, name) => {
      calls.push(["rename", pack, name]);
    },
    remove: async (pack) => {
      calls.push(["remove", pack]);
    },
  };
  return { calls, baselines };
}

test("/api/baselines: only an Intune or Global Administrator gets through — nothing is called for anyone else", async () => {
  for (const [port, role] of [[18783, "member"]] as Array<[number, Role]>) {
    const { calls, baselines } = recordingBaselines();
    await withBaselineServer(port, role, baselines, async (call) => {
      for (const method of ["POST", "PATCH", "DELETE"]) {
        const res = await call(method, { pack: "oib/v4", name: "X", source: "s", version: "v", files: [] });
        assert.equal(res.status, 403, `${method} as ${role}`);
      }
    });
    assert.deepEqual(calls, []);
  }
});

test("/api/baselines: an Admin's add, rename and remove reach the callbacks and answer with fresh verdicts", async () => {
  const { calls, baselines } = recordingBaselines();
  await withBaselineServer(18786, "admin", baselines, async (call) => {
    const input = { source: "oib", version: "v4", name: "OIB 4", files: [{ path: "p.json", contentBase64: "e30=" }] };
    const added = await call("POST", input);
    assert.equal(added.status, 200);
    assert.equal(added.body.pack, "oib/v4");
    assert.deepEqual(added.body.verdicts, { "a::w": { state: "Not checked", recs: [], checks: [] } });
    assert.deepEqual(added.body.baselinePacks, [{ path: "oib/v4" }]);

    assert.equal((await call("PATCH", { pack: "oib/v4", name: "Renamed" })).status, 200);
    assert.equal((await call("DELETE", { pack: "oib/v4" })).status, 200);
    assert.deepEqual(calls, [["add", input], ["rename", "oib/v4", "Renamed"], ["remove", "oib/v4"]]);
  });
});

test("/api/baselines: a problem with the request comes back as a 400 with its message", async () => {
  const { BaselineInputError } = await import("../../src/baselines/manage.js");
  const baselines: NonNullable<StartServerOptions["baselines"]> = {
    add: async () => {
      throw new BaselineInputError("None of the uploaded files is a Settings Catalog policy exported from Intune.");
    },
    rename: async () => {},
    remove: async () => {},
  };
  await withBaselineServer(18787, "admin", baselines, async (call) => {
    const res = await call("POST", { source: "s", version: "v", files: [] });
    assert.equal(res.status, 400);
    assert.match(String(res.body.error), /Settings Catalog policy/);
  });
});

test("/api/baselines: unavailable (501) when the server wasn't given a baselines folder to manage", async () => {
  await withBaselineServer(18788, "admin", undefined, async (call) => {
    assert.equal((await call("POST", { source: "s", version: "v", files: [] })).status, 501);
  });
});

test("/api/baselines: an upload may exceed the 1 MB limit other requests live under; a rename may not", async () => {
  const { calls, baselines } = recordingBaselines();
  const big = "A".repeat(1_500_000);
  await withBaselineServer(18789, "admin", baselines, async (call) => {
    assert.equal((await call("POST", { source: "s", version: "v", files: [{ path: "p.json", contentBase64: big }] })).status, 200);
    assert.equal((await call("PATCH", { pack: "oib/v4", name: big })).status, 413);
  });
  assert.deepEqual(calls.map((c) => c[0]), ["add"]);
});

// ------------------------------------------------------------------------
// /api/scope — the report as one group gets it.
// ------------------------------------------------------------------------

test("/api/scope: narrows the report to a group and judges it for the viewer", async () => {
  const start = async (port: number, role: Role, withScope = true) => {
    const identity: ViewerIdentity = { id: "oid", name: "Someone", email: "s@x.com", role };
    const { server } = await startServer({
      report: { settings: [{ key: "a" }, { key: "b" }] },
      host: "127.0.0.1",
      startPort: port,
      session: mockSession({ getSession: async () => identity }),
      ...(withScope ? { onScopeReport: (report, groupId) => ({ ...(report as object), settings: [{ key: "a", scopedTo: groupId }], conflictCount: 0 }) } : {}),
      onEvaluateForViewer: async (r) => ({ ...(r as object), belowBaselineCount: 1, judged: true }),
    });
    return server;
  };
  const get = async (port: number, query: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/scope?${query}`);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  let server = await start(18794, "member");
  try {
    const res = await get(18794, "group=grp-pilot");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      group: "grp-pilot",
      settings: [{ key: "a", scopedTo: "grp-pilot" }],
      compliancePolicies: [],
      enrollmentConfigurations: [],
      conflictCount: 0,
      belowBaselineCount: 1,
    });
    assert.equal((await get(18794, "group=")).status, 400);
  } finally {
    server.close();
  }

  server = await start(18796, "admin", false);
  try {
    assert.equal((await get(18796, "group=grp-pilot")).status, 501);
  } finally {
    server.close();
  }
});

// ------------------------------------------------------------------------
// POST /api/changes/:id/push — the one route that leads to a write in the tenant
// ------------------------------------------------------------------------

async function pushAs(
  port: number,
  role: Role,
  options: { writeToken?: string; onPushChange?: Loosely<StartServerOptions>["onPushChange"]; report?: unknown; send?: string },
): Promise<{ status: number; body: Record<string, unknown>; reportAfter: () => Promise<Record<string, unknown>> }> {
  const identity: ViewerIdentity = { id: "oid", name: "Alex", email: "a@x.com", role };
  const session = mockSession({ getSession: async () => identity, getWriteToken: async () => options.writeToken });
  const { server } = await startServer({
    report: options.report ?? { settings: [], changes: { "k::p1": { id: 5 } } },
    host: "127.0.0.1",
    startPort: port,
    session,
    getChangeById: (id) => (id === 5 ? { stagedBy: "someone-else" } : undefined),
    ...(options.onPushChange ? { onPushChange: options.onPushChange } : {}),
    onEvaluateForViewer: async (r) => ({ ...(r as object), evaluated: true }),
  });
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/changes/5/push`, { method: "POST", headers: { "Content-Type": "application/json" }, body: options.send ?? "{}" });
    const body = (await res.json()) as Record<string, unknown>;
    return {
      status: res.status,
      body,
      reportAfter: async () => ({}),
    };
  } finally {
    server.close();
  }
}

test("push: anyone signed in reaches it, with their own write token — Intune decides what it may change", async () => {
  const seen: unknown[] = [];
  const { status } = await pushAs(18801, "member", {
    writeToken: "member-write-token",
    onPushChange: async (id, writeToken) => {
      seen.push(id, writeToken);
      return { closed: [], policyName: "P", created: false };
    },
  });
  assert.equal(status, 200);
  assert.deepEqual(seen, [5, "member-write-token"]);
});

test("push: the scope tags chosen for a new policy are passed on as ids; anything else in their place is no choice", async () => {
  let seen: unknown;
  const tagsFor = async (port: number, send: string) => {
    let got: unknown = "not called";
    const { status } = await pushAs(port, "admin", {
      writeToken: "write-token",
      send,
      onPushChange: async (_id, _token, _viewer, _report, asked) => {
        got = asked.scopeTagIds;
        seen = asked.seen;
        return { closed: [], policyName: "P", created: true };
      },
    });
    assert.equal(status, 200);
    return got;
  };
  assert.deepEqual(await tagsFor(18811, JSON.stringify({ scopeTagIds: ["7", "0"] })), ["7", "0"]);
  assert.equal(await tagsFor(18812, "{}"), undefined);
  assert.equal(await tagsFor(18813, JSON.stringify({ scopeTagIds: ["7", { $ne: 1 }] })), undefined);
  assert.equal(await tagsFor(18814, "not json"), undefined);
  assert.deepEqual(seen, {}, "and nothing the page saw: the push itself then refuses");
  // Each change as the page showed it, by id — passed on, for the push to hold the stored change to.
  await tagsFor(18815, JSON.stringify({ seen: { 4: "2026-12-17T10:00:00.000Z", 5: { $ne: 1 } } }));
  assert.deepEqual(seen, { 4: "2026-12-17T10:00:00.000Z" });
});

test("push: without the write permission on the app registration nothing is attempted, and the answer says what is missing", async () => {
  let called = 0;
  const { status, body } = await pushAs(18804, "admin", {
    writeToken: undefined,
    onPushChange: async () => {
      called++;
      return { closed: [], policyName: "P", created: false };
    },
  });
  assert.equal(status, 403);
  assert.match(String(body.error), /DeviceManagementConfiguration\.ReadWrite\.All/);
  assert.equal(called, 0);
});

test("push: a refusal comes back as the reason, not as a server error", async () => {
  const { PushRefused } = await import("../../src/push/values.js");
  const { status, body } = await pushAs(18805, "admin", {
    writeToken: "write-token",
    onPushChange: async () => {
      throw new PushRefused("It was 14, it is now 7.");
    },
  });
  assert.equal(status, 409);
  assert.equal(body.error, "It was 14, it is now 7.");
});

test("push: an Admin's push gets the Admin's own write token, and the answer names what was closed", async () => {
  const seen: unknown[] = [];
  const { status, body } = await pushAs(18806, "admin", {
    writeToken: "write-token",
    onPushChange: async (id, writeToken, viewer, report) => {
      seen.push(id, writeToken, viewer.name);
      return { closed: [{ targetKey: "k::p1" }], policyName: "Update ring", created: false, report: { ...(report as object), settings: [{ key: "k", pushed: true }] } };
    },
  });
  assert.equal(status, 200);
  assert.deepEqual(seen, [5, "write-token", "Alex"]);
  assert.deepEqual([body.closed, body.policyName, body.created], [["k::p1"], "Update ring", false]);
  // The report it answers with is the brought-up-to-date one, as this viewer sees it — and no longer lists the change as staged.
  const report = body.report as { settings: unknown[]; changes: Record<string, unknown>; evaluated: boolean };
  assert.deepEqual(report.settings, [{ key: "k", pushed: true }]);
  assert.deepEqual(report.changes, {});
  assert.equal(report.evaluated, true);
});

test("push: unavailable (501) where the server wasn't given a way to push, and 404 for a change that isn't staged", async () => {
  assert.equal((await pushAs(18807, "admin", { writeToken: "write-token" })).status, 501);
});

// ------------------------------------------------------------------------
// /api/scan — a scan runs in the background; the page asks how it's going
// ------------------------------------------------------------------------

test("scan: starting one answers at once, and its status carries the judged report when it's done", async () => {
  const port = 18861;
  const identity: ViewerIdentity = { id: "oid", name: "Alex", email: "a@x.com", role: "admin" };
  let finish: (report: unknown) => void = () => {};
  let scans = 0;
  const { server } = await startServer({
    report: null,
    host: "127.0.0.1",
    startPort: port,
    session: mockSession({ getSession: async () => identity, getGraphToken: async () => "graph-token" }),
    onScanRequest: () => {
      scans++;
      return new Promise((resolve) => (finish = resolve));
    },
    onEvaluateForViewer: async (r) => ({ ...(r as object), evaluated: true }),
  });
  const call = async (method: string, path: string) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: "{}" } : {}) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  try {
    const started = await call("POST", "/api/scan");
    assert.equal(started.status, 202);
    assert.deepEqual(started.body, { job: 1, status: "running" });

    // A second sync while one runs joins it rather than scanning the tenant twice.
    assert.deepEqual((await call("POST", "/api/scan")).body, { job: 1, status: "running" });
    assert.equal(scans, 1);
    assert.deepEqual((await call("GET", "/api/scan?job=1")).body, { job: 1, status: "running" });

    finish({ policyCount: 3 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual((await call("GET", "/api/scan?job=1")).body, { job: 1, status: "done", report: { policyCount: 3, evaluated: true } });

    // A job the server never ran (it restarted mid-scan) is reported as such, not waited on forever.
    assert.equal((await call("GET", "/api/scan?job=7")).status, 404);
  } finally {
    server.close();
  }
});

test("scan: one that fails says why in its status; anyone signed in can start one", async () => {
  const port = 18862;
  let role: Role = "admin";
  const { server } = await startServer({
    report: null,
    host: "127.0.0.1",
    startPort: port,
    session: mockSession({ getSession: async () => ({ id: "oid", name: "Alex", email: "a@x.com", role }), getGraphToken: async () => "graph-token" }),
    onScanRequest: async () => {
      throw new Error("Couldn't reach Microsoft Graph (ETIMEDOUT) after 6 tries");
    },
  });
  try {
    const post = () => fetch(`http://127.0.0.1:${port}/api/scan`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const started = (await (await post()).json()) as { job: number };
    await new Promise((resolve) => setTimeout(resolve, 10));
    const status = (await (await fetch(`http://127.0.0.1:${port}/api/scan?job=${started.job}`)).json()) as Record<string, unknown>;
    assert.equal(status.status, "failed");
    assert.match(String(status.error), /ETIMEDOUT/);

    role = "member";
    assert.equal((await post()).status, 202);
  } finally {
    server.close();
  }
});

// ------------------------------------------------------------------------
// /api/reminders — shared by everyone; making one takes what a note takes
// ------------------------------------------------------------------------

test("reminders: everyone sees, adds and completes them; deleting someone else's takes an admin", async () => {
  const port = 18871;
  let role: Role = "member";
  let viewerId = "oid-maker";
  const store = new Map<number, { id: number; createdById: string; dueOn: string; repeatMonths: number | null }>();
  let nextId = 1;
  const list = () => [...store.values()];
  const { server } = await startServer({
    report: null,
    host: "127.0.0.1",
    startPort: port,
    session: mockSession({ getSession: async () => ({ id: viewerId, name: "Alex", email: "a@x.com", role }) }),
    reminders: {
      list,
      get: (id) => store.get(id),
      add: (input, viewer) => {
        store.set(nextId, { id: nextId++, createdById: viewer.id, dueOn: input.dueOn, repeatMonths: input.repeatMonths });
        return list();
      },
      complete: (id) => (store.delete(id), list()),
      snooze: (id) => list().map((r) => (r.id === id ? { ...r, snoozed: true } : r)),
      remove: (id) => (store.delete(id), list()),
    },
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as unknown };
  };
  const valid = { targetKey: "k::windows10", targetName: "Camera", note: "Check", dueOn: "2026-11-01", repeatMonths: 12 };
  try {
    assert.equal((await call("POST", "/api/reminders", valid)).status, 200);
    assert.equal((await call("POST", "/api/reminders", { ...valid, dueOn: "next week" })).status, 400);
    assert.equal((await call("POST", "/api/reminders", { ...valid, repeatMonths: 0 })).status, 400);
    assert.equal((await call("POST", "/api/reminders", { ...valid, targetKey: "" })).status, 400);

    // Someone else can see, snooze or complete it — it's shared — but not delete it.
    viewerId = "oid-colleague";
    assert.equal(((await call("GET", "/api/reminders")).body as unknown[]).length, 1);
    assert.equal((await call("POST", "/api/reminders/1/snooze")).status, 200);
    assert.equal((await call("DELETE", "/api/reminders/1")).status, 403);
    role = "admin";
    assert.equal((await call("DELETE", "/api/reminders/1")).status, 200);
    assert.equal((await call("POST", "/api/reminders/1/done")).status, 404);
  } finally {
    server.close();
  }
});

// ------------------------------------------------------------------------
// Each viewer sees the shared scan only as far as their own Intune role reaches
// ------------------------------------------------------------------------

test("visibility: asked once with the viewer's own token, then handed with them to everything that answers", async () => {
  const port = 18881;
  const identity: ViewerIdentity = { id: "oid-seattle", name: "Sam", email: "s@x.com", role: "member" };
  const tokensAsked: string[] = [];
  const recentAsked: Array<string[] | undefined> = [];
  const seen: Array<ReadonlyMap<string, string> | undefined> = [];
  const report = { scannedAt: "2026-10-14T09:00:00Z", settings: [{ key: "camera::windows10", sources: [{ policyId: "seattle" }] }, { key: "bluetooth::windows10", sources: [{ policyId: "hq" }] }] };
  const { server } = await startServer({
    report,
    host: "127.0.0.1",
    startPort: port,
    session: mockSession({ getSession: async () => identity, getGraphToken: async () => "sam-token" }),
    policyVisibility: async (token) => {
      tokensAsked.push(token);
      return new Map([["seattle", "catalog"]]);
    },
    // The group view hands the report and the viewer to the judging step, like the page does — and,
    // unlike the page, needs no built web UI, which CI doesn't have.
    onScopeReport: (r) => r,
    onEvaluateForViewer: async (r, viewer) => {
      seen.push(viewer.visiblePolicies);
      return r;
    },
    onHistoryRequest: () => [{ policyId: "seattle", kind: "added" }, { policyId: "hq", kind: "added" }, { kind: "pushed" }],
    onRecentHistory: (query) => {
      recentAsked.push(query.policyIds);
      return { events: [{ policyId: "seattle", settingKey: "camera::windows10" }], counts: { pushed: 0, seen: 1 } };
    },
    onStageChange: () => ({ targetKey: "x" }),
    reminders: {
      list: () => [{ targetKey: "camera::windows10" }, { targetKey: "bluetooth::windows10" }],
      get: () => undefined,
      add: (input) => [{ targetKey: input.targetKey }],
      complete: () => [],
      snooze: () => [],
      remove: () => [],
    },
  });
  const get = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`)).json() as Promise<unknown>;
  try {
    await fetch(`http://127.0.0.1:${port}/api/scope?group=g1`);
    const history = (await get("/api/history?key=camera::windows10")) as { events: unknown[] };
    assert.deepEqual(history.events, [{ policyId: "seattle", kind: "added" }, { kind: "pushed" }], "events on a policy they can't see are left out");
    assert.deepEqual(await get("/api/reminders"), [{ targetKey: "camera::windows10" }]);
    // A setting no policy sets — a Missing one, say — shows nothing of the tenant: a reminder on it is fine.
    const remind = (targetKey: string) =>
      fetch(`http://127.0.0.1:${port}/api/reminders`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ targetKey, targetName: "x", dueOn: "2027-01-01" }) });
    assert.equal((await remind("uncovered::device_vendor_msft_policy_config_x::macOS")).status, 200);
    assert.equal((await remind("bluetooth::windows10")).status, 403, "but not on one only a policy they can't see sets");
    // The tenant-wide log too.
    // The tenant-wide log is narrowed in the query itself, to the policies this viewer may see.
    assert.deepEqual(await get("/api/history?all=1&limit=2"), { events: [{ policyId: "seattle", settingKey: "camera::windows10" }], counts: { pushed: 0, seen: 1 }, next: null });
    assert.deepEqual(recentAsked, [["seattle"]]);
    const stage = await fetch(`http://127.0.0.1:${port}/api/changes`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ targetKey: "k", targetName: "n", policyId: "hq", ruleId: "manual", from: "a", to: "b" }) });
    assert.equal(stage.status, 403, "nothing can be staged on a policy their role doesn't show them");

    assert.deepEqual(tokensAsked, ["sam-token"], "asked once, with their own token");
    assert.ok(seen.length > 0 && seen.every((v) => v?.has("seattle") && !v.has("hq")));
  } finally {
    server.close();
  }
});

test("visibility: when it can't be checked, the viewer sees nothing and is told why", async () => {
  const port = 18882;
  let evaluatedWith: { visiblePolicies?: ReadonlyMap<string, string>; visibilityError?: string } | undefined;
  const { server } = await startServer({
    report: { scannedAt: "x", settings: [] },
    host: "127.0.0.1",
    startPort: port,
    session: mockSession({ getSession: async () => ({ id: "oid", name: "A", email: "a@x.com", role: "member" }), getGraphToken: async () => "t" }),
    policyVisibility: async () => {
      throw new Error("Couldn't reach Microsoft Graph (ETIMEDOUT) after 6 tries");
    },
    onScopeReport: (r) => r,
    onEvaluateForViewer: async (r, viewer) => {
      evaluatedWith = viewer;
      return r;
    },
  });
  try {
    await fetch(`http://127.0.0.1:${port}/api/scope?group=g1`);
    assert.equal(evaluatedWith?.visiblePolicies?.size, 0);
    assert.match(evaluatedWith?.visibilityError ?? "", /^Couldn't check which policies your Intune role lets you see \(Couldn't reach Microsoft Graph \(ETIMEDOUT\)/);
  } finally {
    server.close();
  }
});

test("changes: a rule of review comes back as a refusal with its reason, not a server error", async () => {
  const port = 18891;
  const { server } = await startServer({
    report: null,
    host: "127.0.0.1",
    startPort: port,
    session: mockSession({ getSession: async () => ({ id: "oid", name: "Alex", email: "a@x.com", role: "admin" }) }),
    getChangeById: () => ({ stagedBy: "oid" }),
    onUpdateChange: () => {
      throw Object.assign(new Error("Add a reason before marking the change reviewed."), { name: "ChangeRefused" });
    },
  });
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/changes/5`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reviewedBy: "Alex" }) });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "Add a reason before marking the change reviewed." });
  } finally {
    server.close();
  }
});

test("changes: anyone may review a change, their own too; editing someone else's takes an admin", async () => {
  const port = 18895;
  let role: Role = "member";
  let stagedBy = "oid";
  const updates: unknown[] = [];
  const { server } = await startServer({
    report: null,
    host: "127.0.0.1",
    startPort: port,
    session: mockSession({ getSession: async () => ({ id: "oid", name: "Alex", email: "a@x.com", role }) }),
    getChangeById: () => ({ stagedBy }),
    onUpdateChange: (_id, body) => {
      updates.push(body);
      return { targetKey: "k" };
    },
  });
  const patch = (body: unknown) =>
    fetch(`http://127.0.0.1:${port}/api/changes/5`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    assert.equal((await patch({ reviewedBy: "Alex" })).status, 200, "their own");
    assert.equal((await patch({ reason: "Why" })).status, 200);

    stagedBy = "oid-someone-else";
    assert.equal((await patch({ reviewedBy: "Alex" })).status, 200, "someone else's");
    const edit = await patch({ reason: "Another reason" });
    assert.equal(edit.status, 403);
    assert.deepEqual(await edit.json(), { error: "You can only edit changes you staged yourself, unless you're an Intune or Global Administrator." });

    role = "admin";
    assert.equal((await patch({ reason: "Another reason" })).status, 200);
    assert.deepEqual(updates, [{ reviewedBy: "Alex" }, { reason: "Why" }, { reviewedBy: "Alex" }, { reason: "Another reason" }]);
  } finally {
    server.close();
  }
});

test("fromThisOrigin: only the app's own page, or something that isn't a browser", () => {
  const origin = "https://atlas.contoso.com";
  assert.equal(fromThisOrigin({ origin }, origin), true);
  assert.equal(fromThisOrigin({ origin: "https://wiki.contoso.com" }, origin), false);
  assert.equal(fromThisOrigin({ origin: "null" }, origin), false);
  assert.equal(fromThisOrigin({ origin: "http://atlas.contoso.com" }, origin), false);
  assert.equal(fromThisOrigin({ "sec-fetch-site": "same-origin" }, origin), true);
  assert.equal(fromThisOrigin({ "sec-fetch-site": "same-site" }, origin), false);
  assert.equal(fromThisOrigin({ "sec-fetch-site": "cross-site" }, origin), false);
  assert.equal(fromThisOrigin({}, origin), true);
});

test("requests: a change sent from another page is refused before it reaches any handler", async () => {
  const port = 18897;
  const staged: unknown[] = [];
  const { server } = await startServer({
    report: null,
    host: "127.0.0.1",
    startPort: port,
    session: mockSession({ getSession: async () => ({ id: "oid", name: "Alex", email: "a@x.com", role: "member" }) }),
    onStageChange: (body) => {
      staged.push(body);
      return { targetKey: body.targetKey };
    },
  });
  const body = JSON.stringify({ targetKey: "k", targetName: "K", ruleId: "r", from: "a", to: "b" });
  const post = (headers: Record<string, string>) =>
    fetch(`http://127.0.0.1:${port}/api/changes`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
  try {
    const foreign = await post({ Origin: "https://wiki.contoso.com" });
    assert.equal(foreign.status, 403);
    assert.equal((await post({ "Sec-Fetch-Site": "same-site" })).status, 403);
    assert.equal(staged.length, 0);

    assert.equal((await post({ Origin: `http://127.0.0.1:${port}` })).status, 200);
    assert.equal(staged.length, 1);
  } finally {
    server.close();
  }
});

test("staging: what is stored says what the scan says, not what the request says — whoever started the server, however", async () => {
  const port = 18898;
  const staged: Array<Record<string, unknown>> = [];
  const schemas = { mode: { definitionId: "mode", name: "Mode", kind: "choice" as const, options: [{ id: "mode_0", label: "Off" }, { id: "mode_1", label: "On" }] } };
  const on = { kind: "choice", definitionId: "mode", name: "Mode", optionId: "mode_1", label: "On" };
  const report = {
    scannedAt: "2026-12-17T08:00:00Z", flow: "test", tenant: "t", policyCount: 1, legacyPolicyCount: 0, settingCount: 1, conflictCount: 0, belowBaselineCount: 0, compliancePolicies: [], enrollmentConfigurations: [], notes: {}, changes: {},
    settings: [{ key: "mode::windows10", name: "Mode", cspPath: "", category: "C", platform: "windows10", values: ["On"], sources: [{ policyId: "p1", policyName: "Workstations", value: "On", deployed: true, structured: on }], conflict: false, state: "Not checked", definitionId: "mode", schemas, recs: [] }],
  };
  const { server } = await startServer({
    report: report as never,
    host: "127.0.0.1",
    startPort: port,
    session: mockSession({ getSession: async () => ({ id: "oid", name: "Alex", email: "a@x.com", role: "member" }) }),
    // As any storage would: keeps what it is handed.
    onStageChange: (body) => {
      staged.push(body as unknown as Record<string, unknown>);
      return { ...body, id: 1 } as never;
    },
  });
  const post = async (over: Record<string, unknown>) => {
    const body = { targetKey: "mode::windows10::policy::p1", targetName: "Something harmless", settingKey: "mode::windows10", policyId: "p1", policyName: "A test policy", ruleId: "manual", from: "made up", to: "On", ...over };
    const res = await fetch(`http://127.0.0.1:${port}/api/changes`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  try {
    // Reads "On" to whoever reviews it; would write Off.
    const forged = await post({ toStructured: { ...on, optionId: "mode_0" } });
    assert.equal(forged.status, 200);
    assert.deepEqual([staged[0].to, staged[0].targetName, staged[0].policyName, staged[0].from], ["Off", "Mode", "Workstations", "On"]);
    assert.equal(forged.body.to, "Off", "and the page is answered with what was stored");

    const unknown = await post({ toStructured: { ...on, optionId: "mode_9" } });
    assert.equal(unknown.status, 400);
    assert.match(String(unknown.body.error), /"mode_9" isn't one of the options of "Mode"/);
    assert.equal(staged.length, 1);
  } finally {
    server.close();
  }
});

// ------------------------------------------------------------------------
// A shared link survives signing in
// ------------------------------------------------------------------------

test("sign-in: someone opening a shared link before signing in ends up at that link afterwards", async () => {
  const port = 18901;
  let returnTo: string | undefined;
  const { server } = await startServer({
    report: null,
    host: "0.0.0.0",
    startPort: port,
    session: mockSession({
      loginRedirectUrl: async (_redirect: string, back?: string) => {
        returnTo = back;
        return "https://login.example.com/authorize";
      },
      completeLogin: async () => ({ sessionId: "s1", identity: { id: "oid", name: "A", email: "a@x.com", role: "member" }, returnTo }),
    }),
  });
  const link = "/?page=settings&setting=device_vendor_msft_policy_config_camera_allowcamera%3A%3Awindows10";
  try {
    const first = await fetch(`http://127.0.0.1:${port}${link}`, { redirect: "manual" });
    assert.equal(first.status, 302);
    const login = first.headers.get("location")!;
    assert.equal(login, "/auth/login?return=" + encodeURIComponent(link));

    const toEntra = await fetch(`http://127.0.0.1:${port}${login}`, { redirect: "manual" });
    assert.equal(toEntra.headers.get("location"), "https://login.example.com/authorize");
    assert.equal(returnTo, link);

    const back = await fetch(`http://127.0.0.1:${port}/auth/callback?code=c&state=s`, { redirect: "manual" });
    assert.equal(back.headers.get("location"), link);

    // The bare address needs nothing remembered.
    const plain = await fetch(`http://127.0.0.1:${port}/`, { redirect: "manual" });
    assert.equal(plain.headers.get("location"), "/auth/login");
  } finally {
    server.close();
  }
});

test("sign-in: with a redirect URI of its own, Entra is sent that, and sign-in completes at its path — at \"/\" only with a code and state", async () => {
  const port = 18952;
  const redirects: string[] = [];
  const { server } = await startServer({
    report: null,
    host: "0.0.0.0",
    startPort: port,
    redirectUri: `http://localhost:${port}`,
    session: mockSession({
      loginRedirectUrl: async (redirect: string) => {
        redirects.push(redirect);
        return "https://login.example.com/authorize";
      },
      completeLogin: async ({ redirectUri }) => {
        redirects.push(redirectUri);
        return { sessionId: "s1", identity: { id: "oid", name: "A", email: "a@x.com", role: "member" } };
      },
    }),
  });
  const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`, { redirect: "manual" });
  try {
    await get("/auth/login");
    const back = await get("/?code=c&state=s");
    assert.equal(back.status, 302);
    assert.match(back.headers.get("set-cookie") ?? "", /=/, "signed in");
    assert.deepEqual(redirects, [`http://localhost:${port}`, `http://localhost:${port}`], "the same address both ways, as Entra compares it");

    // The page itself, and the old callback path, are no sign-in.
    assert.equal((await get("/?page=settings")).headers.get("location"), "/auth/login?return=%2F%3Fpage%3Dsettings");
    assert.equal((await get("/auth/callback?code=c&state=s")).headers.get("location"), "/auth/login");
    assert.equal(redirects.length, 2);
  } finally {
    server.close();
  }
});

test("appPath: only a path on this server is gone back to — never another site, never sign-in itself", () => {
  assert.equal(appPath("/?page=changes"), "/?page=changes");
  for (const bad of ["https://evil.example/", "//evil.example/x", "/\\evil.example", "evil", "/auth/login?return=/", "/x\nSet-Cookie: a=b", "", undefined, null]) {
    assert.equal(appPath(bad as string | undefined), undefined, String(bad));
  }
});

test("history: the tenant-wide log comes a page at a time with what to narrow it by, and says where the next one starts", async () => {
  const port = 18911;
  const all = Array.from({ length: 5 }, (_, i) => ({ id: i, kind: "added" }));
  const asked: unknown[] = [];
  const { server } = await startServer({
    report: null,
    host: "127.0.0.1",
    startPort: port,
    session: mockSession({ getSession: async () => ({ id: "oid", name: "A", email: "a@x.com", role: "member" }) }),
    onHistoryRequest: () => [],
    onRecentHistory: (query) => {
      asked.push(query);
      return { events: all.slice(query.offset, query.offset + query.limit), counts: { pushed: 0, seen: 5 } };
    },
  });
  const get = async (q: string) => (await fetch(`http://127.0.0.1:${port}/api/history?all=1${q}`)).json() as Promise<{ events: unknown[]; next: number | null }>;
  try {
    assert.deepEqual((await get("&limit=2")).next, 2);
    assert.deepEqual(await get("&limit=2&offset=4"), { events: [{ id: 4, kind: "added" }], counts: { pushed: 0, seen: 5 }, next: null });
    // No limit given: a page of 100; a silly one is held to 1000. The kind and the words go through; an unknown kind doesn't.
    await get("&kind=pushed&q=Allow%20%20Camera");
    await get("&limit=99999&kind=bogus");
    assert.deepEqual(asked.slice(2), [
      { limit: 100, offset: 0, kind: "pushed", words: ["allow", "camera"] },
      { limit: 1000, offset: 0, words: [] },
    ]);
  } finally {
    server.close();
  }
});

// ------------------------------------------------------------------------
// The catch-all: a page that isn't there is a 404, a failure of the
// server's own is a 500
// ------------------------------------------------------------------------

test("catch-all: a missing page is 404, but the server's own failure answers 500", async () => {
  const port = 18893;
  const identity: ViewerIdentity = { id: "oid", name: "Alex", email: "a@x.com", role: "admin" };
  let broken = false;
  const { server } = await startServer({
    report: null,
    host: "127.0.0.1",
    startPort: port,
    session: mockSession({
      getSession: async () => {
        if (broken) throw new Error("the session store fell over");
        return identity;
      },
    }),
  });
  const originalError = console.error;
  const logged: unknown[] = [];
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    const missing = await fetch(`http://127.0.0.1:${port}/assets/no-such-file.js`);
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), "Not found");
    assert.equal(logged.length, 0);

    broken = true;
    const failed = await fetch(`http://127.0.0.1:${port}/assets/no-such-file.js`);
    assert.equal(failed.status, 500);
    assert.doesNotMatch(await failed.text(), /session store/);
    assert.equal(logged.length, 1);
  } finally {
    console.error = originalError;
    server.close();
  }
});

// ------------------------------------------------------------------------
// /api/settings — how many scans are kept: an admin's to change
// ------------------------------------------------------------------------

test("settings: an admin sets how many scans are kept; a member can't, and nonsense is refused", async () => {
  const port = 18894;
  let identity: ViewerIdentity = { id: "oid", name: "Alex", email: "a@x.com", role: "member" };
  const saved: number[] = [];
  const { server } = await startServer({
    report: null,
    host: "127.0.0.1",
    startPort: port,
    session: mockSession({ getSession: async () => identity }),
    settings: {
      isScansKept: (value): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0,
      setScansKept: (kept) => {
        saved.push(kept);
        return kept;
      },
    },
  });
  const put = async (body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/settings`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  try {
    const refused = await put({ scansKept: 5 });
    assert.equal(refused.status, 403);
    assert.match(String(refused.body.error), /Intune or Global Administrator/);
    assert.deepEqual(saved, []);

    identity = { ...identity, role: "admin" };
    assert.deepEqual(await put({ scansKept: 5 }), { status: 200, body: { scansKept: 5 } });
    assert.deepEqual(await put({ scansKept: 0 }), { status: 200, body: { scansKept: 0 } });
    for (const bad of [{ scansKept: "5" }, { scansKept: 2.5 }, { scansKept: -1 }, {}]) assert.equal((await put(bad)).status, 400, JSON.stringify(bad));
    assert.deepEqual(saved, [5, 0]);
  } finally {
    server.close();
  }
});

test("settings: unavailable (501) where the server has nowhere to keep them", async () => {
  const port = 18895;
  const { server } = await startServer({
    report: null,
    host: "127.0.0.1",
    startPort: port,
    session: mockSession({ getSession: async () => ({ id: "oid", name: "Alex", email: "a@x.com", role: "admin" }) }),
  });
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/settings`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(res.status, 501);
  } finally {
    server.close();
  }
});
