import type { IncomingMessage, ServerResponse } from "node:http";
import type { ViewerIdentity } from "../auth/webSession.js";
import { can } from "../auth/roles.js";
import type { StartServerOptions } from "./types.js";

/**
 * What the releases of each baseline changed about one setting — asked for
 * when a setting is opened, like its history. Read from the baselines, not
 * the tenant: the same for every viewer who may see the report.
 */
export async function handleReleases(
  req: IncomingMessage,
  res: ServerResponse,
  onReleasesRequest: StartServerOptions["onReleasesRequest"],
  viewer: ViewerIdentity,
  getReport: () => unknown,
): Promise<void> {
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (!onReleasesRequest) return json(501, { error: "Baseline releases aren't available from this session." });
  if (!can(viewer.role, "view")) return json(403, { error: "Your role doesn't include viewing the report." });
  const definitionId = new URL(req.url ?? "", "http://localhost").searchParams.get("definition") ?? "";
  if (!definitionId) return json(400, { error: "Name a setting." });
  try {
    json(200, { changes: await onReleasesRequest(definitionId, getReport()) });
  } catch (err) {
    console.error("[releases]", err);
    json(500, { error: "Couldn't read the baseline releases." });
  }
}
