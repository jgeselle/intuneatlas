import type { IncomingMessage, ServerResponse } from "node:http";
import type { ViewerIdentity } from "../auth/webSession.js";
import { can } from "../auth/roles.js";
import { readRequestBody, sendApiError } from "./http.js";
import type { StartServerOptions } from "./types.js";

/**
 * PUT /api/settings — the app's own settings for this tenant, of which
 * there is one: how many scans are kept in full (see storage/retention.ts).
 * They apply to everyone using the instance, so changing them takes an
 * admin. Answers with the settings as they now are.
 */
export async function handleSettings(req: IncomingMessage, res: ServerResponse, settings: StartServerOptions["settings"], viewer: ViewerIdentity): Promise<void> {
  const answer = (status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (!settings) return answer(501, { error: "Settings can't be changed from this session." });
  if (!can(viewer.role, "configure")) return answer(403, { error: "Only an Intune or Global Administrator can change how many scans are kept." });

  try {
    const body = JSON.parse(await readRequestBody(req)) as { scansKept?: unknown };
    if (!settings.isScansKept(body.scansKept)) return answer(400, { error: "scansKept must be a whole number of scans, or 0 to keep all of them." });
    answer(200, { scansKept: settings.setScansKept(body.scansKept) });
  } catch (err) {
    sendApiError(res, err);
  }
}
