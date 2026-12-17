import type { SettingIndexEntry } from "../types.js";

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = parts[0][0];
  const last = parts.length > 1 ? parts[parts.length - 1][0] : "";
  return (first + last).toUpperCase();
}

function sinceLabel(mins: number): string {
  if (mins <= 0) return "just now";
  if (mins === 1) return "1 minute ago";
  if (mins < 60) return mins + " minutes ago";
  const h = Math.floor(mins / 60);
  if (h === 1) return "1 hour ago";
  if (h < 24) return h + " hours ago";
  const d = Math.floor(h / 24);
  return d === 1 ? "1 day ago" : d + " days ago";
}

/**
 * Real platform/kind strings come straight from Graph odata types
 * ("windows10", "androidWorkProfile", "deviceEnrollmentPlatformRestrictions")
 * rather than the prototype's hand-picked labels — this is a best-effort
 * humanizer, not a precise mapping.
 */
function platformLabel(raw: string | undefined): string {
  if (!raw) return "Unknown";
  // Graph can report several platforms on one policy as a comma list.
  if (raw.includes(",")) return raw.split(",").map((part) => platformLabel(part.trim())).join(", ");
  // Graph spells these "iOS" / "macOS" — lowercase them first, or the
  // camelCase split below breaks them into "I OS" / "Mac OS".
  const spaced = raw
    .replace(/^iOS/, "ios")
    .replace(/^macOS/, "macos")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Za-z])(\d)/g, "$1 $2");
  return spaced
    .split(" ")
    .map((w) => {
      const lower = w.toLowerCase();
      if (lower === "ios") return "iOS";
      if (lower === "macos") return "macOS";
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(" ");
}

function refLabel(platform: string | undefined): string {
  const p = (platform || "").toLowerCase();
  if (p.includes("windows")) return "CSP / OMA-URI";
  if (p.includes("ios") || p.includes("macos")) return "Payload key";
  if (p.includes("android")) return "Managed configuration key";
  if (p.includes("linux")) return "Setting path";
  return "Graph property";
}

/**
 * Whether a setting comes from a compliance policy rather than a
 * configuration policy. Both live in the same list (same states, same
 * baselines, same editor); the definition id tells them apart — the
 * server's isComplianceDefinition, src/scan/complianceSettings.ts.
 */
function isComplianceSetting(entry: Pick<SettingIndexEntry, "definitionId">): boolean {
  return Boolean(entry.definitionId?.startsWith("compliance."));
}

/** A row of a custom OMA-URI profile — read only: Intune hands its text and file values back encrypted (see deviceConfigurations.ts). */
function isCustomOmaSetting(entry: Pick<SettingIndexEntry, "key"> | undefined): boolean {
  return Boolean(entry?.key?.startsWith("omauri:"));
}

/** A setting of an Administrative Templates profile (see the server's scan/adminTemplates.ts). */
function isAdminTemplateSetting(entry: Pick<SettingIndexEntry, "key"> | undefined): boolean {
  return Boolean(entry?.key?.startsWith("admx:"));
}

/** A property of a profile made from a template (Device restrictions, Endpoint protection, an update ring): its own row, shown and not edited. */
function isProfilePropertySetting(entry: Pick<SettingIndexEntry, "key"> | undefined): boolean {
  return Boolean(entry?.key?.startsWith("profile."));
}

export { initialsOf, sinceLabel, platformLabel, refLabel, isComplianceSetting, isCustomOmaSetting, isAdminTemplateSetting, isProfilePropertySetting };
