import type { DefinitionChange } from "../knowledge/definitionChanges.js";
import { getDb } from "./db.js";

/** A change to a setting's definition, with the day the app noticed it. */
export type NoticedDefinitionChange = DefinitionChange & {
  /** YYYY-MM-DD: when a catalog refresh found it, not when Microsoft made it. */
  noticedOn: string;
};

interface Row {
  definition_id: string;
  noticed_on: string;
  kind: DefinitionChange["kind"];
  from_text: string | null;
  to_text: string | null;
}

/** Keeps what a catalog refresh found changed, all under the day it was noticed. */
export function recordDefinitionChanges(changes: DefinitionChange[], noticedOn: string): void {
  if (changes.length === 0) return;
  const db = getDb();
  const insert = db.prepare("INSERT INTO definition_changes (definition_id, noticed_on, kind, from_text, to_text) VALUES (?, ?, ?, ?, ?)");
  db.exec("BEGIN");
  try {
    for (const c of changes) insert.run(c.definitionId, noticedOn, c.kind, c.from ?? null, c.to ?? null);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** The changes noticed to these definitions, by definition id, newest first. Definitions with none are left out. */
export function definitionChangesFor(definitionIds: Iterable<string>): Record<string, NoticedDefinitionChange[]> {
  const wanted = new Set(definitionIds);
  const result: Record<string, NoticedDefinitionChange[]> = {};
  if (wanted.size === 0) return result;
  const rows = getDb().prepare("SELECT definition_id, noticed_on, kind, from_text, to_text FROM definition_changes ORDER BY noticed_on DESC, id ASC").all() as unknown as Row[];
  for (const row of rows) {
    if (!wanted.has(row.definition_id)) continue;
    (result[row.definition_id] ??= []).push({
      definitionId: row.definition_id,
      noticedOn: row.noticed_on,
      kind: row.kind,
      ...(row.from_text !== null ? { from: row.from_text } : {}),
      ...(row.to_text !== null ? { to: row.to_text } : {}),
    });
  }
  return result;
}
