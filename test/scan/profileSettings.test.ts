import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { conflictsApplyTo } from "../../src/scan/conflictRules.js";
import { fetchLegacyDeviceConfigurations } from "../../src/scan/deviceConfigurations.js";
import { buildSettingIndex } from "../../src/scan/index.js";
import { profileSettingsOf } from "../../src/scan/profileSettings.js";
import { withCatalog } from "../catalog.js";

const T = "#microsoft.graph.";
const rows = (profile: Record<string, unknown>) => Object.fromEntries(profileSettingsOf(profile).map((s) => [s.settingDefinitionId.replace(/^profile\.\w+\./, ""), s.value]));

test("profile settings: each property that holds something is a setting, named and valued from Graph's own words", () => {
  const settings = profileSettingsOf({
    "@odata.type": `${T}windows10EndpointProtectionConfiguration`,
    id: "p1",
    displayName: "Endpoint protection",
    firewallBlockStatefulFTP: true,
    defenderSecurityCenterBlockExploitProtectionOverride: false,
    applicationGuardBlockClipboardSharing: "blockContainerToHost",
    bitLockerEncryptDevice: true,
    defenderAttackSurfaceReductionExcludedPaths: ["C:\\Tools", "D:\\Build"],
  });
  assert.deepEqual(
    settings.map((s) => [s.settingDefinitionId, s.name, s.value]),
    [
      ["profile.windows10EndpointProtectionConfiguration.firewallBlockStatefulFTP", "Firewall block stateful ftp", "Yes"],
      ["profile.windows10EndpointProtectionConfiguration.applicationGuardBlockClipboardSharing", "Application guard block clipboard sharing", "Block container to host"],
      ["profile.windows10EndpointProtectionConfiguration.bitLockerEncryptDevice", "BitLocker encrypt device", "Yes"],
      ["profile.windows10EndpointProtectionConfiguration.defenderAttackSurfaceReductionExcludedPaths", "Defender attack surface reduction excluded paths", "C:\\Tools\nD:\\Build"],
    ],
  );
  assert.deepEqual([settings[0]!.category, settings[0]!.cspPath], ["Endpoint protection", "windows10EndpointProtectionConfiguration/firewallBlockStatefulFTP"]);
  // Nothing to edit them by, and no shape a push could use.
  assert.equal(settings.some((s) => s.structured || s.schemas), false);
});

test("profile settings: what Intune shows as Not configured is left out — null, off, empty, an enum at its first member", () => {
  assert.deepEqual(
    rows({
      "@odata.type": `${T}windowsUpdateForBusinessConfiguration`,
      displayName: "Ring",
      description: "Pilot",
      version: 3,
      roleScopeTagIds: ["0"],
      "assignments@odata.context": "…",
      deliveryOptimizationMode: "userDefined",
      automaticUpdateMode: "autoInstallAtMaintenanceTime",
      qualityUpdatesDeferralPeriodInDays: 0,
      featureUpdatesDeferralPeriodInDays: 14,
      driversExcluded: false,
      microsoftUpdateServiceAllowed: true,
      qualityUpdatesPauseExpiryDateTime: null,
      // How Graph sends a date nobody set.
      featureUpdatesPauseExpiryDateTime: "0001-01-01T00:00:00Z",
      scheduleRestartWarningInHours: null,
    }),
    { automaticUpdateMode: "Auto install at maintenance time", qualityUpdatesDeferralPeriodInDays: "0", featureUpdatesDeferralPeriodInDays: "14", microsoftUpdateServiceAllowed: "Yes" },
  );
});

test("profile settings: an object is its fields, each a setting; a list of objects is counted", () => {
  const settings = profileSettingsOf({
    "@odata.type": `${T}windows10EndpointProtectionConfiguration`,
    firewallProfileDomain: { "@odata.type": `${T}windowsFirewallNetworkProfile`, firewallEnabled: "allowed", inboundConnectionsBlocked: true, outboundConnectionsRequired: false, stealthModeBlocked: false },
    bitLockerSystemDrivePolicy: null,
    firewallRules: [{ displayName: "a" }, { displayName: "b" }],
  });
  assert.deepEqual(
    settings.map((s) => [s.settingDefinitionId.replace("profile.windows10EndpointProtectionConfiguration.", ""), s.name, s.value, s.cspPath]),
    [
      ["firewallProfileDomain.firewallEnabled", "Firewall profile domain: firewall enabled", "Allowed", "windows10EndpointProtectionConfiguration/firewallProfileDomain/firewallEnabled"],
      ["firewallProfileDomain.inboundConnectionsBlocked", "Firewall profile domain: inbound connections blocked", "Yes", "windows10EndpointProtectionConfiguration/firewallProfileDomain/inboundConnectionsBlocked"],
      ["firewallRules", "Firewall rules", "2 entries", "windows10EndpointProtectionConfiguration/firewallRules"],
    ],
  );
});

test("profile settings: a property newer than the generated table still shows; a custom profile and a type newer than the app give nothing", () => {
  assert.deepEqual(rows({ "@odata.type": `${T}windowsIdentityProtectionConfiguration`, pinMinimumLength: 6, somethingGraphAddedLater: "strict" }), { pinMinimumLength: "6", somethingGraphAddedLater: "strict" });
  assert.deepEqual(profileSettingsOf({ "@odata.type": `${T}iosCustomConfiguration`, payloadName: "Profile", payloadFileName: "profile.mobileconfig" }), []);
  assert.deepEqual(profileSettingsOf({ "@odata.type": `${T}somethingNewerThanTheAppConfiguration`, enabled: true }), []);
});

test("profile settings: a Wi-Fi profile and a certificate are read too, under what Intune calls them, without their secrets or files", () => {
  const wifi = profileSettingsOf({ "@odata.type": `${T}windowsWifiConfiguration`, ssid: "Office", connectAutomatically: true, wifiSecurityType: "wpa2Personal", preSharedKey: "correct horse battery staple" });
  assert.deepEqual(
    wifi.map((s) => [s.category, s.name, s.value]),
    [
      ["Wi-Fi", "Ssid", "Office"],
      ["Wi-Fi", "Connect automatically", "Yes"],
      ["Wi-Fi", "Wifi security type", "Wpa2 personal"],
      // That a key is set, never the key.
      ["Wi-Fi", "Pre shared key", "Hidden"],
    ],
  );
  const certificate = profileSettingsOf({ "@odata.type": `${T}windows81TrustedRootCertificate`, trustedRootCertificate: "MIIC…base64…", certFileName: "root.cer", destinationStore: "computerCertStoreRoot" });
  assert.deepEqual(certificate.map((s) => [s.category, s.name, s.value]), [["Trusted certificate", "Cert file name", "root.cer"]]);
  assert.deepEqual(profileSettingsOf({ "@odata.type": `${T}iosVpnConfiguration`, connectionName: "HQ" }).map((s) => s.category), ["VPN"]);
});

test("profile settings: two Wi-Fi profiles for the same devices are two networks, not a conflict; two Endpoint protection profiles that disagree are one", () => {
  const everyone = [{ kind: "allDevices" as const }];
  const profile = (id: string, settings: ReturnType<typeof profileSettingsOf>) => ({ id, name: id, platform: "windows10", assignments: everyone, settings });
  const index = buildSettingIndex([
    profile("wifi-office", profileSettingsOf({ "@odata.type": `${T}windowsWifiConfiguration`, ssid: "Office" })),
    profile("wifi-guest", profileSettingsOf({ "@odata.type": `${T}windowsWifiConfiguration`, ssid: "Guest" })),
    profile("endpoint-a", profileSettingsOf({ "@odata.type": `${T}windows10EndpointProtectionConfiguration`, firewallIdleTimeoutForSecurityAssociationInSeconds: 300 })),
    profile("endpoint-b", profileSettingsOf({ "@odata.type": `${T}windows10EndpointProtectionConfiguration`, firewallIdleTimeoutForSecurityAssociationInSeconds: 600 })),
  ]);
  const ssid = index.find((entry) => entry.name === "Ssid")!;
  const timeout = index.find((entry) => entry.name.startsWith("Firewall idle timeout"))!;
  assert.deepEqual([ssid.values, ssid.conflict], [["Office", "Guest"], false]);
  assert.equal(timeout.conflict, true);
  // The same answer wherever a list is narrowed or merged later, when the entry is all there is to go by.
  assert.deepEqual([conflictsApplyTo(ssid), conflictsApplyTo(timeout)], [false, true]);
});

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

test("profile settings: a scan lists them per profile, under the profile's platform, and keeps a matched switch out of them", async () => {
  const CAMERA = "device_vendor_msft_policy_config_camera_allowcamera";
  let asked = "";
  global.fetch = withCatalog((async (url: string | URL) => {
    const u = String(url);
    if (u.includes("/deviceManagement/deviceConfigurations?")) {
      asked = u;
      return new Response(
        JSON.stringify({
          value: [
            { id: "w", displayName: "Restrictions", "@odata.type": `${T}windows10GeneralConfiguration`, cameraBlocked: true, passwordBlockSimple: true, passwordMinimumLength: 12, assignments: [] },
            { id: "m", displayName: "Mac restrictions", "@odata.type": `${T}macOSGeneralDeviceConfiguration`, passwordMinimumLength: 8, assignments: [] },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    const answer = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (u.endsWith(`/deviceManagement/configurationSettings/${CAMERA}`)) {
      return answer({ id: CAMERA, displayName: "Allow Camera", baseUri: "./Device/Vendor/MSFT/Policy", offsetUri: "/Config/Camera/AllowCamera", categoryId: "cat", options: [{ itemId: `${CAMERA}_0`, displayName: "Not allowed." }, { itemId: `${CAMERA}_1`, displayName: "Allowed." }] });
    }
    if (u.endsWith("/deviceManagement/configurationCategories/cat")) return answer({ id: "cat", name: null, displayName: "Camera" });
    throw new Error(`unexpected fetch: ${u}`);
  }) as typeof fetch, { configurationSettings: [CAMERA] });

  const policies = await fetchLegacyDeviceConfigurations("token");
  assert.match(asked, /\/beta\//, "several of these types, and most of their properties, are only in beta");
  assert.deepEqual(
    policies.map((p) => [p.name, p.platform, p.settings.map((s) => s.settingDefinitionId)]),
    [
      // The camera switch is the Settings Catalog's Allow Camera, once; the rest are the profile's own.
      ["Restrictions", "windows10", [CAMERA, "profile.windows10GeneralConfiguration.passwordBlockSimple", "profile.windows10GeneralConfiguration.passwordMinimumLength"]],
      ["Mac restrictions", "macOS", ["profile.macOSGeneralDeviceConfiguration.passwordMinimumLength"]],
    ],
  );
});
