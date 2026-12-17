import { GRAPH_BETA_BASE } from "../config.js";
import { graphGetAll } from "../graph.js";

/**
 * Who changed a policy, from Intune's audit log — what a scan can't see.
 * A scan knows a policy's value differs from the scan before; the audit
 * log knows who wrote to that policy in between, and when. It does not say
 * which setting: its events name the policy, an assignment or the like,
 * and a few properties (name, description, how many settings). So what is
 * known is who changed the policy between two scans, and that is what the
 * history says.
 *
 * Optional. Reading the log takes DeviceManagementApps.Read.All — Graph
 * puts it behind that permission, whatever the name suggests — and an app
 * registration without it loses nothing but the names.
 *
 * Confirmed live: an event appears within a minute of the change; its
 * first resource is the policy, by the id the scan knows it by, also when
 * the change was to an assignment or an Administrative Templates value;
 * the log is not narrowed by scope tags — someone scoped to one tag is
 * given the events of every policy. Who sees which history entry is
 * decided where the history is read (see storage/history.ts), not here.
 */
export interface PolicyAuditEvent {
  at: string;
  policyId: string;
  /** A person's sign-in name, or the name of the app that did it. */
  by: string;
  deleted: boolean;
}

interface GraphAuditEvent {
  activityDateTime?: string;
  activityOperationType?: string;
  activityResult?: string;
  actor?: { userPrincipalName?: string | null; applicationDisplayName?: string | null; servicePrincipalName?: string | null };
  resources?: Array<{ resourceId?: string | null }>;
}

/** No further back than this: a first scan in months doesn't page through a season of events. */
const LONGEST_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The tenant's audit events since `since` (the scan before this one) that
 * succeeded, one per resource an event names. Undefined when there is no
 * earlier scan to count from, or the log can't be read — never an error:
 * a scan isn't lost over names.
 */
export async function fetchPolicyAudit(token: string, since: string | undefined, now: Date = new Date()): Promise<PolicyAuditEvent[] | undefined> {
  if (!since) return undefined;
  const from = new Date(Math.max(new Date(since).getTime(), now.getTime() - LONGEST_WINDOW_MS)).toISOString();
  try {
    const filter = encodeURIComponent(`activityDateTime ge ${from}`);
    const events = await graphGetAll<GraphAuditEvent>(
      token,
      `/deviceManagement/auditEvents?$filter=${filter}&$select=activityDateTime,activityOperationType,activityResult,actor,resources`,
      GRAPH_BETA_BASE,
    );
    return events.flatMap((event) => {
      const by = event.actor?.userPrincipalName || event.actor?.applicationDisplayName || event.actor?.servicePrincipalName;
      if (!by || !event.activityDateTime || event.activityResult !== "Success") return [];
      const deleted = event.activityOperationType === "Delete";
      return (event.resources ?? []).flatMap((resource) => (resource.resourceId ? [{ at: event.activityDateTime!, policyId: resource.resourceId, by, deleted }] : []));
    });
  } catch {
    return undefined;
  }
}

/**
 * Who wrote to a policy after `since` and up to `until`, each once, in the
 * order they first did. For a policy that was deleted: who deleted it.
 */
export function changedBy(events: PolicyAuditEvent[] | undefined, policyId: string, window: { since: string; until: string; deleted?: boolean }): string[] {
  if (!events) return [];
  const [since, until] = [new Date(window.since).getTime(), new Date(window.until).getTime()];
  const within = events
    .filter((event) => event.policyId === policyId && event.deleted === Boolean(window.deleted))
    .filter((event) => new Date(event.at).getTime() > since && new Date(event.at).getTime() <= until)
    .sort((a, b) => a.at.localeCompare(b.at));
  return [...new Set(within.map((event) => event.by))];
}
