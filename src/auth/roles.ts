/**
 * What someone signed in may do. There are no roles of IntuneAtlas's own:
 * what a person sees, and what a push of theirs may change, is decided by
 * their Intune role, which Graph enforces with their own token. The one
 * thing Intune can't decide is what lives only on the machine running
 * IntuneAtlas — the baseline packs, and the app's own settings (how many
 * scans it keeps) — and, with that, tidying up after other people. That takes a tenant-wide admin: an Entra Intune
 * Administrator or Global Administrator.
 *
 * - "member": anyone signed in to the tenant.
 * - "admin": an Intune Administrator or Global Administrator in Entra.
 */
export type Role = "member" | "admin";

export type Capability = "view" | "note" | "stage" | "editChange" | "revertChange" | "deleteNote" | "scan" | "manageBaselines" | "configure" | "push";

const MEMBER: ReadonlySet<Capability> = new Set(["view", "note", "stage", "editChange", "revertChange", "deleteNote", "scan", "push"]);

/** Editing, reverting or deleting something someone else made: an admin's, or your own. */
const OWNER_GATED: ReadonlySet<Capability> = new Set(["editChange", "revertChange", "deleteNote"]);

/** Entra's built-in directory roles that make someone an IntuneAtlas admin, by role template id (the `wids` claim). */
export const ADMIN_DIRECTORY_ROLES: Readonly<Record<string, string>> = {
  "62e90394-69f5-4237-9190-012177145e10": "Global Administrator",
  "3a2c62db-5318-420d-8d74-23affee5d9d5": "Intune Administrator",
};

/**
 * Role from the `wids` claims (Entra directory role template ids) of
 * someone's sign-in — the ID token's, the access token's, or both: any one
 * naming an admin role is enough.
 */
export function effectiveRole(...wids: Array<unknown>): Role {
  return wids.some((claim) => Array.isArray(claim) && claim.some((id) => typeof id === "string" && id.toLowerCase() in ADMIN_DIRECTORY_ROLES)) ? "admin" : "member";
}

/**
 * The single enforcement point — call this server-side before any
 * mutating action. `null` is no one signed in. `ctx.ownerId`/`ctx.viewerId`
 * are only consulted for editing, reverting or deleting: a member only
 * what they made themselves. Both must be stable ids (Entra object ids,
 * `ViewerIdentity.id`), never display names.
 */
export function can(role: Role | null, capability: Capability, ctx?: { ownerId?: string; viewerId?: string }): boolean {
  if (role === null) return false;
  if (role === "admin") return true;
  if (!MEMBER.has(capability)) return false;
  if (OWNER_GATED.has(capability)) {
    // Empty ownerId (rows from before owners were kept) must never match — it isn't anyone's.
    return Boolean(ctx?.ownerId) && ctx?.ownerId === ctx?.viewerId;
  }
  return true;
}
