import { GRAPH_BETA_BASE } from "../config.js";
import { GraphError } from "../graphError.js";
import { PushRefused } from "./values.js";

/**
 * What Intune answers when the signed-in person's role doesn't reach what
 * they are writing to, and what they are told instead of the raw answer.
 * The wordings are Intune's, each confirmed live as a user whose role
 * covers one scope tag (test/live/scoped.live.ts); all of them come as
 * 400, not 403.
 */
/**
 * Thrown in place of a Graph error that is Intune saying the person's role doesn't reach this — for a read
 * as much as a write: a policy outside their scope tags answers a GET the same way, and is not "gone".
 */
export function refuseIfOutsideRole(error: unknown): void {
  if (!(error instanceof GraphError)) return;
  const refusal = ROLE_REFUSALS.find((r) => r.says.test(error.body));
  if (refusal) throw new PushRefused(refusal.reason);
}

const ROLE_REFUSALS: Array<{ says: RegExp; reason: string }> = [
  {
    says: /Resource does not contain a tag allowed by the current role/i,
    reason: "Intune refused this change: the policy isn't within the scope tags your Intune role covers.",
  },
  {
    says: /Must define one or more tags allowed by the current role/i,
    reason: "Intune refused this: your Intune role works within scope tags, and what would be written carries none of them. Create the policy in Intune, with one of your scope tags.",
  },
  {
    says: /Added a tag which is not allowed by the current role/i,
    reason: "Intune refused this: one of the scope tags chosen isn't one your Intune role covers. Take it out and try again.",
  },
  {
    says: /Scope Group violation/i,
    reason: "Intune refused this change: the policy is assigned to a group outside the groups your Intune role covers (Intune calls this a scope group violation).",
  },
];

/**
 * The only place in the shipped product that sends anything but a GET to
 * Microsoft Graph — but for one read Graph wants as a POST (scopeTags.ts). src/graph.ts stays read-only on purpose; everything
 * that changes a tenant goes through here, and everything that calls this
 * lives under src/push — so "what can this tool write?" has one answer to
 * read.
 *
 * Returns the response body where there is one (a create returns the new
 * object), undefined for the usual 204.
 */
export async function graphWrite<T = unknown>(token: string, method: "PUT" | "PATCH" | "POST", path: string, body: unknown): Promise<T | undefined> {
  const url = `${GRAPH_BETA_BASE}${path}`;
  const response = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const answer = await response.text();
    const error = new GraphError(`Graph ${method} ${url} failed: ${response.status} ${response.statusText}\n${answer}`, response.status, answer);
    // Nothing was written, and nothing is wrong with the request: it is the person's role that doesn't allow it.
    refuseIfOutsideRole(error);
    throw error;
  }
  const text = response.status === 204 ? "" : await response.text();
  return text ? (JSON.parse(text) as T) : undefined;
}
