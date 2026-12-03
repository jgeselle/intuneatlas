import { GRAPH_BETA_BASE } from "../config.js";
import { graphGetAll } from "../graph.js";

/**
 * Policies a scan doesn't read, counted — so a setting shown as Missing
 * can be told apart from one that may be set where the scan doesn't look:
 *
 * - `intents`: Microsoft's security baselines from before the Settings
 *   Catalog (November 2021) and Endpoint Security policies made back
 *   then. Their settings are keyed by template property names, which
 *   don't map onto Settings Catalog settings.
 * - `administrativeTemplates`: Administrative Templates (ADMX) profiles.
 * - `otherProfiles`: device configuration profiles of a type the scan
 *   doesn't read — any but Device restrictions (five of its switches) and
 *   Custom (OMA-URI).
 *
 * A count the scanner may not read is left out, not taken as none.
 */
export interface NotScanned {
  intents?: number;
  administrativeTemplates?: number;
  otherProfiles?: number;
}

export async function countNotScanned(token: string): Promise<NotScanned> {
  const count = (path: string) =>
    graphGetAll<{ id: string }>(token, path, GRAPH_BETA_BASE).then(
      (items) => items.length,
      () => undefined,
    );
  const [intents, administrativeTemplates] = await Promise.all([
    count("/deviceManagement/intents?$select=id"),
    count("/deviceManagement/groupPolicyConfigurations?$select=id"),
  ]);
  return {
    ...(intents ? { intents } : {}),
    ...(administrativeTemplates ? { administrativeTemplates } : {}),
  };
}
