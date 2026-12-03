import { getDb } from "./db.js";

/**
 * A tenant is stored by its id, whatever it was named by: a domain
 * (contoso.onmicrosoft.com, contoso.com) and the id are the same tenant,
 * and naming it one way one day and the other the next mustn't split its
 * scans, notes, changes and baselines in two.
 *
 * The id comes from Microsoft's public sign-in metadata for the domain —
 * no sign-in needed — and is remembered, so a command that works offline
 * keeps working offline for a tenant it has seen before.
 */
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = (name: string) => `tenant_id:${name}`;

export async function tenantIdOf(tenant: string, lookup: (name: string) => Promise<string> = lookUpTenantId): Promise<string> {
  const name = tenant.trim().toLowerCase();
  if (!name) throw new Error("Missing tenant. Pass --tenant <id-or-domain> or set INTUNEATLAS_TENANT_ID.");
  if (GUID.test(name)) return name;
  const db = getDb();
  const known = db.prepare("SELECT value FROM config WHERE key = ?").get(KEY(name)) as { value: string } | undefined;
  if (known) return known.value;

  const id = (await lookup(name)).toLowerCase();
  db.prepare("INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(KEY(name), id);
  return id;
}

/** The id of a tenant by one of its domains, from the issuer in its OpenID configuration. */
export async function lookUpTenantId(domain: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(domain)}/v2.0/.well-known/openid-configuration`, { signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new Error(`Couldn't reach Microsoft to look up the tenant "${domain}". Check the connection, or pass the tenant's id instead.`);
  }
  const issuer = response.ok ? ((await response.json()) as { issuer?: string }).issuer : undefined;
  const id = issuer?.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0];
  if (!id) throw new Error(`There is no Microsoft tenant called "${domain}".`);
  return id;
}

/**
 * The tenant a command works on: the one asked for (--tenant, or
 * INTUNEATLAS_TENANT_ID), by its id — or, asked for none, the one
 * scanned last. Undefined when there's neither.
 */
export async function chosenTenant(given: string | undefined = process.env.INTUNEATLAS_TENANT_ID): Promise<string | undefined> {
  if (given?.trim()) return tenantIdOf(given);
  const latest = getDb().prepare(`SELECT tenant FROM scans ORDER BY scanned_at DESC, id DESC LIMIT 1`).get() as { tenant: string } | undefined;
  return latest ? tenantIdOf(latest.tenant) : undefined;
}
