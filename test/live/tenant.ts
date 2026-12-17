// What the live tests share: the test tenant's credentials, a client that
// can write to it, and a scan of it made the way the product makes one.
//
// Live tests (`npm run test:live`, test/live/*.live.ts) are not part of
// `npm test`: they need .env.live, write to a real tenant, and take
// minutes. Each creates what it needs, tagged like everything the seeder
// makes, and removes exactly that again — never the tenant's other test
// objects.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSeedClient, loadLiveEnv, type SeedClient } from "../../scripts/seed-tenant/client.js";
import { createClientCredentialsAuth } from "../../src/auth/clientCredentials.js";
import { buildReport, type ScanReport } from "../../src/scan/report.js";
import { knownChange } from "../../src/push/staged.js";
import assert from "node:assert/strict";

loadLiveEnv();
// Nothing a scan caches or stores may land in the real ~/.intuneatlas.
const home = mkdtempSync(join(tmpdir(), "intuneatlas-live-"));
process.env.HOME = home;
process.env.USERPROFILE = home;

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}. Live tests need .env.live in the repo root (see .env.live.example).`);
  return value;
}

/** A client that writes to the test tenant, without the seeder's typed confirmation: there is nobody to ask. */
export function writeClient(): Promise<SeedClient> {
  return createSeedClient({ dryRun: false, confirm: "unattended" });
}

/**
 * A token that may write Intune configuration, for handing to the product's own push code. The
 * product pushes with the signed-in person's delegated token; here it is the seeder app's, with
 * the same permission as an application. Graph takes the same requests either way.
 */
export function writeToken(): Promise<string> {
  return createClientCredentialsAuth({ tenantId: env("SEED_TENANT"), clientId: env("SEED_CLIENT_ID"), clientSecret: env("SEED_CLIENT_SECRET") }).getToken();
}

/**
 * A token for a test user signed in to the read-only app, as the web UI holds one for whoever is
 * signed in — what Intune applies that person's role and scope tags to. Got with the user's
 * password and no browser, which works for a test user with no MFA and nobody else.
 */
export async function userToken(upn: string, password: string): Promise<string> {
  const body = new URLSearchParams({
    grant_type: "password",
    client_id: env("LIVE_READ_CLIENT_ID"),
    client_secret: env("LIVE_READ_CLIENT_SECRET"),
    scope: "https://graph.microsoft.com/.default",
    username: upn,
    password,
  });
  const response = await fetch(`https://login.microsoftonline.com/${env("SEED_TENANT")}/oauth2/v2.0/token`, { method: "POST", body });
  const answer = (await response.json()) as { access_token?: string; error?: string; error_description?: string };
  // Entra's description names the user and nothing secret; the password is never part of it.
  if (!answer.access_token) throw new Error(`Sign-in as the test user failed: ${answer.error} ${(answer.error_description ?? "").split("Trace ID")[0]}`);
  return answer.access_token;
}

/** A scan of the test tenant with the read-only app, exactly as `intuneatlas scan` builds it. */
export async function scan(): Promise<ScanReport> {
  const tenant = env("SEED_TENANT");
  const auth = createClientCredentialsAuth({ tenantId: tenant, clientId: env("LIVE_READ_CLIENT_ID"), clientSecret: env("LIVE_READ_CLIENT_SECRET") });
  return buildReport(await auth.getToken(), "live-test", tenant);
}

/**
 * Every value the scan read with its structure can be staged as it is: the server, which works the
 * text of a staged value out for itself (src/push/staged.ts), knows every definition and option a
 * real value names, and reads it as the scan does. Held to on every scan a live test waits for, so
 * each kind of policy the tests create is checked — a kind this refused could not be edited at all.
 */
export function assertStageable(report: ScanReport): void {
  for (const entry of report.settings) {
    for (const source of entry.sources) {
      if (!source.structured || !entry.schemas) continue;
      const sent = { targetKey: `${entry.key}::policy::${source.policyId}`, targetName: entry.name, settingKey: entry.key, policyId: source.policyId, policyName: source.policyName, ruleId: "manual", from: source.value, to: source.value, toStructured: source.structured };
      assert.equal(knownChange(sent, report).to, source.value, `"${entry.name}" in "${source.policyName}" reads the same staged as scanned`);
    }
  }
}

/**
 * Scans until `ready` says the report shows what was just written — Graph
 * lists a new policy or assignment some seconds after accepting it — and
 * fails with the last report's shortcomings if it never does.
 */
export async function scanUntil(ready: (report: ScanReport) => string | undefined, attempts = 8, waitMs = 15_000): Promise<ScanReport> {
  let missing = "";
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    const report = await scan();
    const problem = ready(report);
    if (!problem) {
      assertStageable(report);
      return report;
    }
    missing = problem;
  }
  throw new Error(`The tenant never showed what was written: ${missing}`);
}

/**
 * Deletes, in the order given, and says what couldn't be deleted instead of
 * hiding a failed test behind a failed cleanup. Graph needs a moment before
 * it lets go: a filter counts as in use for some seconds after the policy
 * assigned through it is deleted (400), and a group created seconds ago
 * may not be found yet (404) — both confirmed live — so a refusal is
 * tried again for a while before it is believed.
 */
export async function remove(client: SeedClient, paths: Array<{ path: string; base?: string }>, attempts = 8, waitMs = 10_000): Promise<void> {
  let left = paths;
  let errors = new Map<string, string>();
  for (let i = 0; i < attempts && left.length > 0; i++) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    const refused: typeof paths = [];
    errors = new Map();
    for (const item of left) {
      try {
        await client.del(item.path, item.base);
      } catch (err) {
        refused.push(item);
        errors.set(item.path, err instanceof Error ? err.message.split("\n")[0]! : String(err));
      }
    }
    left = refused;
  }
  for (const { path } of left) console.error(`LEFT BEHIND in the test tenant: ${path}\n  ${errors.get(path)}`);
  if (left.length > 0) throw new Error(`${left.length} test ${left.length === 1 ? "object was" : "objects were"} left behind in the test tenant.`);
}
