import type { DatabaseSync } from "node:sqlite";
import { getDb } from "./db.js";

/**
 * How many of a tenant's scans are kept in full. Every scan stores the
 * whole tenant — each setting, each policy — and what changed between two
 * scans goes into the history (see history.ts) the moment the later one is
 * stored. After that an older scan is only raw material: nothing shows it.
 * Scans beyond this number lose their settings and policies; the scan's
 * own line and the history stay.
 *
 * Kept per tenant, in the config table. ALL_SCANS means never remove any.
 */
export const DEFAULT_SCANS_KEPT = 10;
export const ALL_SCANS = 0;
/** What the app offers. Any whole number from 1 up is understood, so a value set by hand is honoured too. */
export const SCANS_KEPT_CHOICES: readonly number[] = [5, 10, 30, ALL_SCANS];

const KEY = (tenant: string) => `scans_kept:${tenant}`;

/** Whether this is a number of scans to keep: ALL_SCANS, or a whole number from 1 to 10,000. */
export function isScansKept(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 10_000;
}

export function getScansKept(tenant: string): number {
  const row = getDb().prepare("SELECT value FROM config WHERE key = ?").get(KEY(tenant)) as { value: string } | undefined;
  const kept = row ? Number(row.value) : NaN;
  return isScansKept(kept) ? kept : DEFAULT_SCANS_KEPT;
}

/** Takes effect when the tenant's next scan is stored — nothing is removed by choosing a number. */
export function setScansKept(tenant: string, kept: number): number {
  if (!isScansKept(kept)) throw new Error("The number of scans to keep must be a whole number, or 0 for all of them.");
  getDb().prepare("INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(KEY(tenant), String(kept));
  return kept;
}

/**
 * Empties the tenant's scans beyond the number kept: their settings and
 * policies, and what the scan's own line carries of the tenant (policies,
 * groups, the definitions baselines needed). The line itself stays, with
 * when it ran and how much it found — history entries name the scan that
 * showed them. Called inside recordScan's transaction, once the new scan's
 * history is written: the scan it was compared with is never removed
 * before that. Returns how many scans were emptied.
 */
export function pruneScans(db: DatabaseSync, tenant: string, kept: number = getScansKept(tenant)): number {
  if (kept === ALL_SCANS) return 0;
  // The latest scan is what the app shows; it is never removed, whatever number is stored.
  const beyond = db
    .prepare(
      `SELECT id FROM scans s WHERE tenant = ?
         AND (policies_json IS NOT NULL OR groups_json IS NOT NULL OR baseline_definitions_json IS NOT NULL
              OR EXISTS (SELECT 1 FROM settings_snapshot WHERE scan_id = s.id) OR EXISTS (SELECT 1 FROM policy_snapshot WHERE scan_id = s.id))
         AND id NOT IN (SELECT id FROM scans WHERE tenant = ? ORDER BY scanned_at DESC, id DESC LIMIT ?)`,
    )
    .all(tenant, tenant, Math.max(kept, 1)) as Array<{ id: number }>;
  const removeSettings = db.prepare(`DELETE FROM settings_snapshot WHERE scan_id = ?`);
  const removePolicies = db.prepare(`DELETE FROM policy_snapshot WHERE scan_id = ?`);
  const emptyLine = db.prepare(`UPDATE scans SET policies_json = NULL, groups_json = NULL, baseline_definitions_json = NULL WHERE id = ?`);
  for (const { id } of beyond) {
    removeSettings.run(id);
    removePolicies.run(id);
    emptyLine.run(id);
  }
  return beyond.length;
}
