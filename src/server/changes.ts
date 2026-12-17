import type { IncomingMessage, ServerResponse } from "node:http";
import { knownChange } from "../push/staged.js";
import type { ViewerIdentity, WebSessionManager } from "../auth/webSession.js";
import { can } from "../auth/roles.js";
import { scopeTagIdsFrom } from "../push/scopeTags.js";
import { PushRefused } from "../push/values.js";
import { readRequestBody, sendApiError } from "./http.js";
import type { StagedChange } from "../storage/changes.js";
import type { HeldReport, StageChangeRequestBody, StartServerOptions, UpdateChangeRequestBody } from "./types.js";

export async function handleStageChange(
  req: IncomingMessage,
  res: ServerResponse,
  onStageChange: StartServerOptions["onStageChange"],
  viewer: ViewerIdentity,
  onSaved: (change: StagedChange) => void,
  getReport: () => HeldReport | null,
): Promise<void> {
  if (!onStageChange) {
    res.writeHead(501, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Staging changes isn't available from this session." }));
    return;
  }
  if (!can(viewer.role, "stage")) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Sign in to stage changes." }));
    return;
  }

  try {
    const body = JSON.parse(await readRequestBody(req)) as StageChangeRequestBody;
    if (body.policyId && viewer.visiblePolicies && !viewer.visiblePolicies.has(body.policyId)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Your Intune role doesn't let you see that policy." }));
      return;
    }
    if (!body.targetKey || !body.targetName || !body.ruleId || body.from === undefined || body.to === undefined) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "targetKey, targetName, ruleId, from, and to are required" }));
      return;
    }
    if (body.targetKind === "new" && !String(body.policyName ?? "").trim()) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "A change staged to a new policy needs the policy's name." }));
      return;
    }

    // Everything people will read about the change is the scan's word, not the request's (see push/staged.ts).
    // Here and not left to whoever stores it: no way of starting the server can leave it out.
    const change = onStageChange(knownChange(body, getReport()), viewer);
    onSaved(change);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(change));
  } catch (err) {
    // A value the scan can't vouch for (see push/staged.ts) is a refusal with its reason, not a server error.
    if (err instanceof Error && err.name === "ChangeRefused") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
      return;
    }
    sendApiError(res, err);
  }
}

export async function handleUpdateChange(
  req: IncomingMessage,
  res: ServerResponse,
  id: number,
  onUpdateChange: StartServerOptions["onUpdateChange"],
  getChangeById: StartServerOptions["getChangeById"],
  viewer: ViewerIdentity,
  onSaved: (change: StagedChange) => void,
): Promise<void> {
  if (!onUpdateChange) {
    res.writeHead(501, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Updating changes isn't available from this session." }));
    return;
  }

  const existing = getChangeById?.(id);
  if (!existing) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `No staged change with id ${id}.` }));
    return;
  }
  try {
    const body = JSON.parse(await readRequestBody(req)) as UpdateChangeRequestBody;
    if (body.reason === undefined && body.reviewedBy === undefined && body.policyName === undefined) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "reason, reviewedBy or policyName is required" }));
      return;
    }
    // Anyone may review a change, their own too; what it says and where it goes is its author's, or an admin's.
    const editing = body.reason !== undefined || body.policyName !== undefined;
    if (editing && !can(viewer.role, "editChange", { ownerId: existing.stagedBy, viewerId: viewer.id })) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "You can only edit changes you staged yourself, unless you're an Intune or Global Administrator." }));
      return;
    }
    if (!can(viewer.role, "view")) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Sign in to review a change." }));
      return;
    }

    const change = onUpdateChange(id, body, viewer);
    onSaved(change);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(change));
  } catch (err) {
    // A rule of review (see storage/changes.ts) is a refusal with its reason, not a server error.
    if (err instanceof Error && err.name === "ChangeRefused") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
      return;
    }
    sendApiError(res, err);
  }
}

/**
 * What a push request says beyond which change: the scope tags chosen for a new policy, and each
 * change as the page showed it — when it was last edited, by id. A body that isn't what the page
 * sends is no choice of tags and nothing seen; the push is then refused (see push/apply.ts).
 */
async function asked(req: IncomingMessage): Promise<{ scopeTagIds?: string[]; seen: Record<string, string> }> {
  try {
    const body = JSON.parse((await readRequestBody(req)) || "{}") as { scopeTagIds?: unknown; seen?: unknown } | null;
    const scopeTagIds = scopeTagIdsFrom(body?.scopeTagIds);
    const seen: Record<string, string> = {};
    if (body?.seen && typeof body.seen === "object") {
      for (const [id, at] of Object.entries(body.seen)) if (typeof at === "string") seen[id] = at;
    }
    return { ...(scopeTagIds ? { scopeTagIds } : {}), seen };
  } catch {
    return { seen: {} };
  }
}

export async function handlePushChange(
  req: IncomingMessage,
  res: ServerResponse,
  id: number,
  options: StartServerOptions,
  session: WebSessionManager,
  viewer: ViewerIdentity,
  getReport: () => HeldReport | null,
  onClosed: (targetKey: string) => void,
  setReport: (report: HeldReport) => void,
): Promise<void> {
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (!options.onPushChange) return json(501, { error: "Pushing changes isn't available from this session." });
  if (!can(viewer.role, "push")) return json(403, { error: "Sign in to push a change to the tenant." });
  if (!options.getChangeById?.(id)) return json(404, { error: `No staged change with id ${id}.` });

  const writeToken = await session.getWriteToken(req.headers.cookie);
  if (!writeToken) {
    return json(403, {
      error:
        "This app registration can't write to Intune. Pushing needs the DeviceManagementConfiguration.ReadWrite.All permission (delegated, with admin consent) — see intuneatlas.com/docs. Then sign out and in again.",
    });
  }

  try {
    // The scope tags for a new policy, when the person chose any. A body that isn't what the page sends is no choice.
    const result = await options.onPushChange(id, writeToken, viewer, getReport(), await asked(req));
    // The brought-up-to-date report first: it was built from the one that still listed these changes as staged.
    if (result.report !== undefined) setReport(result.report);
    for (const change of result.closed) onClosed(change.targetKey);
    const current = getReport();
    json(200, {
      closed: result.closed.map((change) => change.targetKey),
      policyName: result.policyName,
      created: result.created,
      // The report as this viewer sees it, when the push could bring it up to date; otherwise only a scan can.
      ...(result.report !== undefined && current && options.onEvaluateForViewer ? { report: await options.onEvaluateForViewer(current, viewer) } : {}),
    });
  } catch (err) {
    // Declined before anything was written: say why, as a conflict with the state of things, not a server error.
    if (err instanceof PushRefused) return json(409, { error: err.message });
    sendApiError(res, err);
  }
}

export async function handleRevertChange(
  res: ServerResponse,
  id: number,
  onRevertChange: StartServerOptions["onRevertChange"],
  getChangeById: StartServerOptions["getChangeById"],
  viewer: ViewerIdentity,
  onReverted: (targetKey: string) => void,
): Promise<void> {
  if (!onRevertChange) {
    res.writeHead(501, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Reverting changes isn't available from this session." }));
    return;
  }

  const existing = getChangeById?.(id);
  if (!existing) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `No staged change with id ${id}.` }));
    return;
  }
  if (!can(viewer.role, "revertChange", { ownerId: existing.stagedBy, viewerId: viewer.id })) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "You can only revert changes you staged yourself, unless you're an Intune or Global Administrator." }));
    return;
  }

  try {
    const targetKey = onRevertChange(id);
    if (targetKey) onReverted(targetKey);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ reverted: Boolean(targetKey) }));
  } catch (err) {
    sendApiError(res, err);
  }
}

/** The scope tags the signed-in person can give a new policy. Nothing to choose is an empty list, never an error: the page then shows no control. */
export async function handleScopeTags(req: IncomingMessage, res: ServerResponse, options: StartServerOptions, session: WebSessionManager, viewer: ViewerIdentity): Promise<void> {
  const none = { tags: [], preselected: [] };
  const json = (body: unknown) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (!options.scopeTagChoices || !can(viewer.role, "push")) return json(none);
  try {
    const token = await session.getGraphToken(req.headers.cookie);
    json(token ? await options.scopeTagChoices(token) : none);
  } catch {
    json(none);
  }
}
