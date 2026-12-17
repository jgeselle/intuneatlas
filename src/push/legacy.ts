import { graphGet } from "../graph.js";
import { GRAPH_BETA_BASE } from "../config.js";
import { LEGACY_MAPPINGS, WINDOWS10_GENERAL_CONFIGURATION } from "../scan/deviceConfigurations.js";
import type { SettingValueNode } from "../scan/types.js";
import { graphWrite, refuseIfOutsideRole } from "./graphWrite.js";
import { PushRefused } from "./values.js";
import { graphAnswered } from "../graphError.js";

/**
 * Legacy (template-based, pre-Settings-Catalog) device configuration
 * profiles — as far as the tool reads them, which is a handful of
 * Device Restrictions switches (see src/scan/deviceConfigurations.ts).
 *
 * Each of those is one switch on the profile: Block (true) or Not
 * configured (false) — there's no Allow. A profile shows only those it
 * blocks, as the option the matching Settings Catalog setting has for it
 * ("Not allowed." for a blocked camera). Taking one out of the profile
 * turns the switch back to Not configured; there's nothing else to change
 * it to.
 *
 * Returns false when the id isn't a legacy profile at all, so the caller
 * can say what it is not.
 */
export async function pushLegacySetting(token: string, change: { policyId: string; definitionId: string; from: string; node: SettingValueNode; remove?: boolean }): Promise<boolean> {
  const mapping = LEGACY_MAPPINGS.find((m) => m.settingDefinitionId === change.definitionId);
  const path = `/deviceManagement/deviceConfigurations/${change.policyId}`;
  const profile = await graphGet<Record<string, unknown>>(token, path, GRAPH_BETA_BASE).catch((error: unknown) => {
    refuseIfOutsideRole(error);
    if (graphAnswered(error, 400, 404)) return undefined;
    throw error;
  });
  if (!profile) return false;

  if (!mapping || profile["@odata.type"] !== WINDOWS10_GENERAL_CONFIGURATION) {
    throw new PushRefused(`"${String(profile.displayName ?? "This profile")}" is a legacy profile, and this setting in it isn't one the tool can write.`);
  }
  if (!change.remove) {
    const label = change.node.kind === "choice" ? change.node.label : undefined;
    if (label !== undefined && mapping.blockedOptionText(label)) throw new PushRefused(`"${change.node.name}" is already blocked in this profile.`);
    throw new PushRefused(`A Device restrictions profile can block "${change.node.name}" or leave it not configured, not set it to anything else. Remove it from this policy instead.`);
  }
  // The profile shows it only while it blocks it.
  if (profile[mapping.property] !== true) throw new PushRefused(`The profile no longer sets "${change.node.name}". Sync, then stage the change again.`);

  await graphWrite(token, "PATCH", path, { "@odata.type": WINDOWS10_GENERAL_CONFIGURATION, [mapping.property]: false });
  return true;
}
