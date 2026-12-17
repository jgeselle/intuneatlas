import { humanize } from "./complianceSettings.js";
import { PROFILE_ENUMS, PROFILE_OBJECTS, PROFILE_TYPES, type ProfileFieldType, type ProfilePropertyType } from "./profileSchema.generated.js";
import type { RawSetting } from "./types.js";

/**
 * The settings of a device configuration profile made from a template —
 * Device restrictions, Endpoint protection, an update ring — read the
 * way a typed compliance policy's are: each property that holds
 * something is a setting of its own, named from Graph's name for it.
 *
 * They are their own rows. Nothing says such a property and a Settings
 * Catalog setting are the same thing, so two profiles of one type that
 * disagree are a conflict, and a profile and a Settings Catalog policy
 * setting the same thing are two rows. (The five switches in
 * deviceConfigurations.ts are the exception: matched by hand to their
 * Settings Catalog setting, and so not read here.) Read only, and not
 * held against a baseline.
 *
 * Only the types below. The rest of what Intune keeps as a device
 * configuration profile is not a list of settings one value of which
 * wins: two Wi-Fi, VPN, certificate or e-mail profiles for one device
 * are meant to sit side by side, and reading them the same way would
 * call every pair of them a conflict. Those stay counted as not read.
 */
export const PROFILE_PREFIX = "profile.";

export const isProfileDefinition = (definitionId: string | undefined): boolean => Boolean(definitionId?.startsWith(PROFILE_PREFIX));

/** Graph type -> the platform its settings are listed under, and what Intune calls the template. */
export const READ_PROFILE_TYPES: Record<string, { platform: string; template: string }> = {
  windows10GeneralConfiguration: { platform: "windows10", template: "Device restrictions" },
  windows10EndpointProtectionConfiguration: { platform: "windows10", template: "Endpoint protection" },
  windowsUpdateForBusinessConfiguration: { platform: "windows10", template: "Update ring" },
  windowsDeliveryOptimizationConfiguration: { platform: "windows10", template: "Delivery optimization" },
  windowsIdentityProtectionConfiguration: { platform: "windows10", template: "Identity protection" },
  iosGeneralDeviceConfiguration: { platform: "iOS", template: "Device restrictions" },
  macOSGeneralDeviceConfiguration: { platform: "macOS", template: "Device restrictions" },
  macOSEndpointProtectionConfiguration: { platform: "macOS", template: "Endpoint protection" },
  androidGeneralDeviceConfiguration: { platform: "android", template: "Device restrictions" },
  androidWorkProfileGeneralDeviceConfiguration: { platform: "androidWorkProfile", template: "Device restrictions" },
  androidDeviceOwnerGeneralDeviceConfiguration: { platform: "androidDeviceOwner", template: "Device restrictions" },
};

/** "#microsoft.graph.windows10EndpointProtectionConfiguration" -> "windows10EndpointProtectionConfiguration", for a type that is read. */
export function readProfileTypeOf(odataType: unknown): string | undefined {
  const type = typeof odataType === "string" ? odataType.replace(/^#microsoft\.graph\./, "") : "";
  return type in READ_PROFILE_TYPES ? type : undefined;
}

/** Everything on the Graph resource that describes the profile rather than configuring a device. */
const NOT_SETTINGS = new Set([
  "id",
  "displayName",
  "description",
  "createdDateTime",
  "lastModifiedDateTime",
  "version",
  "roleScopeTagIds",
  "supportsScopeTags",
  "deviceManagementApplicabilityRuleOsEdition",
  "deviceManagementApplicabilityRuleOsVersion",
  "deviceManagementApplicabilityRuleDeviceMode",
  "assignments",
]);

function typeOf(type: string, property: string, value: unknown): ProfilePropertyType | undefined {
  const declared = PROFILE_TYPES[type]?.[property];
  if (declared) return declared;
  // A property newer than the generated table still shows, by what it holds.
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "integer";
  if (typeof value === "string") return "string";
  return undefined;
}

const has = <K extends string>(kind: unknown, key: K): kind is Record<K, never> => typeof kind === "object" && kind !== null && key in kind;

/**
 * What a property holds, as text — or undefined where it holds nothing:
 * null, an empty text or list, a switch that is off, a date in year 1, an
 * enum at its first member (Graph's "not configured" / "user defined"). That is what Intune
 * shows as "Not configured", so a profile contributes only what it sets.
 *
 * A switch that is off is left out even where off is a choice of its own
 * (an update ring's "exclude drivers"): Graph doesn't say which switches
 * those are. A number is listed even at 0: an update ring nobody touched
 * says it defers updates by 0 days, which is what it does.
 */
function textOf(kind: ProfileFieldType, value: unknown): string | undefined {
  if (value === null || value === undefined || value === "" || value === false) return undefined;
  // Graph's way of sending a date nobody set (confirmed live, on an update ring's pause and rollback dates).
  if (typeof value === "string" && value.startsWith("0001-01-01T")) return undefined;
  if (has(kind, "entries")) {
    const count = Array.isArray(value) ? value.length : 1;
    return count === 0 ? undefined : count === 1 ? "1 entry" : `${count} entries`;
  }
  if (has(kind, "list")) {
    if (!Array.isArray(value) || value.length === 0) return undefined;
    const item = (kind as { list: ProfileFieldType }).list;
    return value.map((entry) => (has(item, "enum") ? humanize(String(entry)) : String(entry))).join("\n");
  }
  if (has(kind, "enum")) {
    const members = PROFILE_ENUMS[(kind as { enum: string }).enum];
    if (value === "notConfigured" || value === members?.[0]) return undefined;
    // Several at once come as a comma list.
    return String(value).split(",").map((member) => humanize(member.trim())).join(", ");
  }
  if (kind === "boolean") return value === true ? "Yes" : undefined;
  return typeof value === "object" ? undefined : String(value);
}

/** The configured settings of one profile, given its Graph resource; none for a type that isn't read. */
export function profileSettingsOf(profile: Record<string, unknown>, skip: ReadonlySet<string> = new Set()): RawSetting[] {
  const type = readProfileTypeOf(profile["@odata.type"]);
  if (!type) return [];
  const category = READ_PROFILE_TYPES[type]!.template;
  const settings: RawSetting[] = [];
  const add = (path: string, name: string, value: string | undefined) => {
    if (value === undefined) return;
    // Where the value lives in Graph — the closest thing such a setting has to a CSP path.
    settings.push({ settingDefinitionId: `${PROFILE_PREFIX}${type}.${path}`, name, cspPath: `${type}/${path.replace(/\./g, "/")}`, category, value });
  };

  for (const [property, value] of Object.entries(profile)) {
    if (NOT_SETTINGS.has(property) || skip.has(property) || property.includes("@")) continue;
    const kind = typeOf(type, property, value);
    if (!kind) continue;
    if (!has(kind, "object")) {
      add(property, humanize(property), textOf(kind as ProfileFieldType, value));
      continue;
    }
    // An object — a firewall profile, a BitLocker drive policy — is its fields, each a setting.
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const fields = PROFILE_OBJECTS[(kind as { object: string }).object] ?? {};
    for (const [field, fieldValue] of Object.entries(value as Record<string, unknown>)) {
      if (field.includes("@") || !fields[field]) continue;
      add(`${property}.${field}`, `${humanize(property)}: ${humanize(field).toLowerCase()}`, textOf(fields[field]!, fieldValue));
    }
  }
  return settings;
}
