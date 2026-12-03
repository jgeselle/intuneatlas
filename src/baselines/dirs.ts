import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The baselines added for one tenant — each tenant has its own, so an
 * admin of one can't change what another is judged against. Lives with
 * the rest of the tool's local state rather than in the install
 * directory, which both installers delete and recreate on every update.
 */
export function userBaselinesDir(tenant: string): string {
  return join(homedir(), ".intuneatlas", "tenants", tenantFolder(tenant), "baselines");
}

/** A tenant id or domain as a folder name: lower-case, and nothing a filesystem could trip on. */
export function tenantFolder(tenant: string): string {
  const folder = tenant.trim().toLowerCase().replace(/[^a-z0-9.-]+/g, "-").replace(/^[.-]+/, "");
  if (!folder) throw new Error("A tenant is needed to know whose baselines these are.");
  return folder;
}

/** Where the baselines of every tenant lived before each had its own — see adoptSharedBaselines. */
export function sharedBaselinesDir(): string {
  return join(homedir(), ".intuneatlas", "baselines");
}
