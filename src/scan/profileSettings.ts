import { humanize } from "./complianceSettings.js";
import { PROFILE_ENUMS, PROFILE_OBJECTS, PROFILE_TYPES, type ProfileFieldType, type ProfilePropertyType } from "./profileSchema.generated.js";
import type { RawSetting } from "./types.js";

/**
 * The settings of a device configuration profile made from a template —
 * Device restrictions, Endpoint protection, an update ring, a Wi-Fi or
 * VPN profile — read the way a typed compliance policy's are: each
 * property that holds something is a setting of its own, named from
 * Graph's name for it.
 *
 * They are their own rows. Nothing says such a property and a Settings
 * Catalog setting are the same thing, so a profile and a Settings Catalog
 * policy setting the same thing are two rows. (The five switches in
 * deviceConfigurations.ts are the exception: matched by hand to their
 * Settings Catalog setting, and so not read here.) Read only, and not
 * held against a baseline.
 *
 * Whether two profiles that differ are a conflict depends on the type.
 * In the types listed in ONE_VALUE_WINS a device can have only one value
 * for each setting, so two profiles for the same devices that disagree
 * conflict. Every other type is read without that: two Wi-Fi, VPN,
 * certificate or e-mail profiles for one device are meant to sit side by
 * side, each a network or a certificate of its own, and for the rest
 * (a kiosk, a shared PC) not flagging is the safe side to be wrong on.
 *
 * Custom profiles of any platform are not read here: they hold a file or
 * rows of OMA-URI, not properties (Windows' are read in
 * deviceConfigurations.ts).
 */
export const PROFILE_PREFIX = "profile.";

export const isProfileDefinition = (definitionId: string | undefined): boolean => Boolean(definitionId?.startsWith(PROFILE_PREFIX));

/** Graph type -> the platform its settings are listed under, and what Intune calls the template. */
const ONE_VALUE_WINS: Record<string, { platform: string; template: string }> = {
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

/** Longest first: "windowsPhone81…" is not "windows…". The value is the platform as the rest of the app spells it. */
const PLATFORM_BY_PREFIX: Array<[RegExp, string]> = [
  [/^windowsPhone81/, "windowsPhone81"],
  [/^windows81/, "windows81"],
  [/^(windows|sharedPC|editionUpgrade)/, "windows10"],
  [/^(ios|apple)/i, "iOS"],
  [/^macOS/, "macOS"],
  [/^androidDeviceOwner/, "androidDeviceOwner"],
  [/^androidWorkProfile/, "androidWorkProfile"],
  [/^androidForWork/, "androidForWork"],
  [/^aosp/, "aosp"],
  [/^android/, "android"],
];

/** What Intune calls the kinds of profile that come once per platform, by what the type's name holds. */
const TEMPLATE_BY_NAME: Array<[RegExp, string]> = [
  [/TrustedRootCertificate/, "Trusted certificate"],
  [/ScepCertificate/, "SCEP certificate"],
  [/ImportedPFX/i, "PKCS imported certificate"],
  [/PkcsCertificate|Pkcs12/i, "PKCS certificate"],
  [/WiFi|Wifi/, "Wi-Fi"],
  [/WiredNetwork/, "Wired network"],
  [/Vpn/i, "VPN"],
  [/Eas|Email/, "Email"],
  [/Kiosk/, "Kiosk"],
];

function describe(type: string): { platform: string; template: string } {
  if (ONE_VALUE_WINS[type]) return ONE_VALUE_WINS[type];
  const prefix = PLATFORM_BY_PREFIX.find(([pattern]) => pattern.test(type));
  const rest = type.replace(prefix?.[0] ?? /^$/, "").replace(/(Device)?Configuration$/, "");
  return { platform: prefix?.[1] ?? "unknown", template: TEMPLATE_BY_NAME.find(([pattern]) => pattern.test(type))?.[1] ?? humanize(rest || type) };
}

/** "#microsoft.graph.windowsWifiConfiguration" -> "windowsWifiConfiguration", for a type that is read. */
export function readProfileTypeOf(odataType: unknown): string | undefined {
  const type = typeof odataType === "string" ? odataType.replace(/^#microsoft\.graph\./, "") : "";
  return type in PROFILE_TYPES && !/Custom/.test(type) ? type : undefined;
}

export const profilePlatformOf = (type: string): string => describe(type).platform;

/**
 * Whether differing values of this setting are a conflict. Takes a
 * definition id or a settings list key ("profile.<type>.<property>…").
 */
export function isSideBySideProfileSetting(idOrKey: string | undefined): boolean {
  if (!idOrKey?.startsWith(PROFILE_PREFIX)) return false;
  return !(idOrKey.slice(PROFILE_PREFIX.length).split(".")[0]! in ONE_VALUE_WINS);
}

/**
 * Properties whose value is a secret or an opaque blob: a Wi-Fi key, a
 * product key, a Defender onboarding package. Graph hands some of them
 * back; that such a property is set is shown, never what it holds.
 */
const SECRET = /preSharedKey|sharedSecret|secret|password$|passphrase|productKey|^license$|WorkspaceKey$|Blob$|ExitCode$/i;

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
  // A file (a certificate): that it is there, not what it is.
  if (kind === "hidden") return undefined;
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
  const category = describe(type).template;
  const settings: RawSetting[] = [];
  const add = (path: string, name: string, shown: string | undefined) => {
    if (shown === undefined) return;
    const value = SECRET.test(path.split(".").pop()!) ? "Hidden" : shown;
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
