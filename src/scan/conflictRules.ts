import { isComplianceDefinition } from "./complianceSettings.js";
import { isSideBySideProfileSetting } from "./profileSettings.js";

/**
 * Whether policies that set this setting differently for the same
 * devices are a conflict. Not for a compliance setting: a device has to
 * meet every policy, so the strictest applies. And not for the kinds of
 * profile a device is meant to have several of (Wi-Fi, VPN, a
 * certificate): two of them are two networks, not a disagreement.
 *
 * An entry made without schemas has no definition id; its key starts
 * with the same thing.
 */
export function conflictsApplyTo(entry: { definitionId?: string; key: string }): boolean {
  const id = entry.definitionId ?? entry.key;
  return !isComplianceDefinition(id) && !isSideBySideProfileSetting(id);
}
