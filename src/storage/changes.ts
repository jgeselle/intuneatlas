import { getDb } from "./db.js";

export interface StagedChange {
  id: number;
  targetKey: string;
  targetName: string;
  /**
   * A change is to one policy's value of a setting, not to "the setting"
   * in the abstract — two policies can set the same setting and each be
   * changed on its own. Empty on changes staged before this was tracked
   * (those were keyed by the setting alone).
   */
  settingKey: string;
  policyId: string;
  policyName: string;
  /**
   * "existing": a change to the value a policy already in the tenant sets.
   * "new": the setting is to go into a policy that doesn't exist yet —
   * `policyName` is the name it should be created under (typically the
   * baseline's own name for the policy that holds this setting), and
   * `policyId` is empty. Every setting staged for the same name forms one
   * new policy.
   */
  targetKind: "existing" | "new";
  ruleId: string;
  from: string;
  to: string;
  /**
   * The new value with its structure (a SettingValueNode) — `to` is this
   * rendered as text. Present for Settings Catalog settings; what a write
   * back to the tenant would send.
   */
  toStructured?: unknown;
  reason: string;
  reviewedBy: string;
  /** Entra object ID of whoever staged this — the ownership key; never display this. */
  stagedBy: string;
  /** Display name only, for "staged by ___" UI text — never use for ownership checks. */
  stagedByName: string;
  createdAt: string;
  updatedAt: string;
  /** Derived, not stored — true once both a reason and a named reviewer are present. */
  ready: boolean;
}

interface ChangeRow {
  id: number;
  target_key: string;
  target_name: string;
  setting_key: string;
  policy_id: string;
  policy_name: string;
  target_kind: string;
  rule_id: string;
  from_value: string;
  to_value: string;
  to_structured_json: string | null;
  reason: string;
  reviewed_by: string;
  staged_by: string;
  staged_by_name: string;
  created_at: string;
  updated_at: string;
}

function toStagedChange(r: ChangeRow): StagedChange {
  return {
    id: r.id,
    targetKey: r.target_key,
    targetName: r.target_name,
    settingKey: r.setting_key,
    policyId: r.policy_id,
    policyName: r.policy_name,
    targetKind: r.target_kind === "new" ? "new" : "existing",
    ruleId: r.rule_id,
    from: r.from_value,
    to: r.to_value,
    ...(r.to_structured_json ? { toStructured: JSON.parse(r.to_structured_json) as unknown } : {}),
    reason: r.reason,
    reviewedBy: r.reviewed_by,
    stagedBy: r.staged_by,
    stagedByName: r.staged_by_name,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ready: Boolean(r.reason.trim() && r.reviewed_by.trim()),
  };
}

export interface StageChangeInput {
  /** Unique per staged change: the setting's key plus the policy being changed (see changeTargetKey in the web UI). */
  targetKey: string;
  targetName: string;
  /** Which setting and which policy's value of it — optional only for older clients. */
  settingKey?: string;
  policyId?: string;
  policyName?: string;
  /** "new" stages the setting into a policy to be created under `policyName`; defaults to "existing". */
  targetKind?: "existing" | "new";
  ruleId: string;
  from: string;
  to: string;
  toStructured?: unknown;
  /** Optional — can be set right away instead of only via the later reason/reviewer edit. */
  reason?: string;
}

/**
 * `to` can be any value the caller sends, not just an existing baseline
 * recommendation's — this layer never enforced that restriction (it only
 * ever lived in the web UI, which used to show "Stage this change" only
 * next to a real recommendation). `ruleId` is `"manual"` for a freeform
 * edit with no baseline rule behind it. Replaces any existing staged
 * change for the same key; restaging transfers ownership to whoever just
 * restaged it. `reason` resets to whatever (if anything) was passed this
 * time — `reviewedBy` always resets, since a fresh restage needs fresh
 * review regardless. `stagedBy` must be a stable id (Entra object ID), not
 * a display name — see ViewerIdentity.id; `stagedByName` is display-only.
 */
export function stageChange(tenant: string, input: StageChangeInput, stagedBy: string, stagedByName: string): StagedChange {
  const db = getDb();
  const now = new Date().toISOString();
  const reason = input.reason ?? "";

  db.prepare(
    `
    INSERT INTO staged_changes (tenant, target_key, target_name, setting_key, policy_id, policy_name, target_kind, rule_id, from_value, to_value, to_structured_json, reason, staged_by, staged_by_name, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(tenant, target_key) DO UPDATE SET
      target_name = excluded.target_name,
      setting_key = excluded.setting_key,
      policy_id = excluded.policy_id,
      policy_name = excluded.policy_name,
      target_kind = excluded.target_kind,
      rule_id = excluded.rule_id,
      from_value = excluded.from_value,
      to_value = excluded.to_value,
      to_structured_json = excluded.to_structured_json,
      reason = excluded.reason,
      reviewed_by = '',
      staged_by = excluded.staged_by,
      staged_by_name = excluded.staged_by_name,
      updated_at = excluded.updated_at
  `,
  ).run(
    tenant,
    input.targetKey,
    input.targetName,
    input.settingKey ?? "",
    input.policyId ?? "",
    input.policyName ?? "",
    input.targetKind === "new" ? "new" : "existing",
    input.ruleId,
    input.from,
    input.to,
    input.toStructured === undefined ? null : JSON.stringify(input.toStructured),
    reason,
    stagedBy,
    stagedByName,
    now,
    now,
  );

  const row = db.prepare(`SELECT * FROM staged_changes WHERE tenant = ? AND target_key = ?`).get(tenant, input.targetKey) as unknown as ChangeRow;
  return toStagedChange(row);
}

/** Single-row lookup, used to check ownership before allowing an edit/revert. */
export function getChangeById(tenant: string, id: number): StagedChange | undefined {
  const row = getDb().prepare(`SELECT * FROM staged_changes WHERE tenant = ? AND id = ?`).get(tenant, id) as unknown as ChangeRow | undefined;
  return row ? toStagedChange(row) : undefined;
}

/** A request that breaks a rule of review — answered as a refusal (400), not a server error. */
export class ChangeRefused extends Error {
  override name = "ChangeRefused";
}

/** Taking the reason away takes the review with it: a review is of a change and why it's made. */
export function updateReason(tenant: string, id: number, reason: string): StagedChange {
  if (!reason.trim()) updateField(tenant, id, "reviewed_by", "");
  return updateField(tenant, id, "reason", reason);
}

// Display name is right here: reviewedBy is attribution, shown as it was
// signed. Who may review is decided before this is called, by stable id —
// a change's own stager only as an Admin (see handleUpdateChange).
export function updateReviewer(tenant: string, id: number, reviewedBy: string): StagedChange {
  // Nothing can be reviewed before it says why it's made.
  if (reviewedBy.trim() && !getChangeById(tenant, id)?.reason.trim()) throw new ChangeRefused("Add a reason before marking the change reviewed.");
  return updateField(tenant, id, "reviewed_by", reviewedBy);
}

/**
 * Renames the policy a setting is staged to be created in. Only for
 * changes that target a new policy — an existing policy's name is a fact
 * about the tenant, not something staged.
 */
export function updateNewPolicyName(tenant: string, id: number, policyName: string): StagedChange {
  const name = policyName.trim();
  if (!name) throw new Error("A policy name is required.");
  const existing = getChangeById(tenant, id);
  if (!existing) throw new Error(`No staged change with id ${id}.`);
  if (existing.targetKind !== "new") throw new Error("Only a change staged to a new policy can have its policy renamed.");
  return updateField(tenant, id, "policy_name", name);
}

function updateField(tenant: string, id: number, column: "reason" | "reviewed_by" | "policy_name", value: string): StagedChange {
  const db = getDb();
  db.prepare(`UPDATE staged_changes SET ${column} = ?, updated_at = ? WHERE tenant = ? AND id = ?`).run(
    value,
    new Date().toISOString(),
    tenant,
    id,
  );
  const row = db.prepare(`SELECT * FROM staged_changes WHERE tenant = ? AND id = ?`).get(tenant, id) as unknown as ChangeRow | undefined;
  if (!row) throw new Error(`No staged change with id ${id}.`);
  return toStagedChange(row);
}

/** Returns the target key that was reverted, so callers can update any in-memory copy of the report — undefined if there was no such change. */
export function revertChange(tenant: string, id: number): string | undefined {
  const db = getDb();
  const row = db.prepare(`SELECT target_key FROM staged_changes WHERE tenant = ? AND id = ?`).get(tenant, id) as { target_key: string } | undefined;
  if (!row) return undefined;
  db.prepare(`DELETE FROM staged_changes WHERE tenant = ? AND id = ?`).run(tenant, id);
  return row.target_key;
}

/** All of the tenant's staged changes, keyed by target — merged into a served report the same way notes are. */
export function getAllChanges(tenant: string): Record<string, StagedChange> {
  const rows = getDb().prepare(`SELECT * FROM staged_changes WHERE tenant = ?`).all(tenant) as unknown as ChangeRow[];
  const result: Record<string, StagedChange> = {};
  for (const row of rows) result[row.target_key] = toStagedChange(row);
  return result;
}
