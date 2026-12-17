import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { fetchLegacyDeviceConfigurations } from "../../src/scan/deviceConfigurations.js";
import { countNotScanned } from "../../src/scan/notScanned.js";

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("countNotScanned: intents, counted — Administrative Templates profiles are read now, so not among them", async () => {
  global.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.includes("/deviceManagement/intents")) return json({ value: [{ id: "i1" }, { id: "i2" }] });
    throw new Error(`unexpected fetch: ${u}`);
  }) as typeof fetch;
  assert.deepEqual(await countNotScanned("token"), { intents: 2 });
});

test("countNotScanned: a count the scanner can't read is left out, not taken as none", async () => {
  global.fetch = (async () => json({ error: { code: "Forbidden", message: "no" } }, 403)) as typeof fetch;
  assert.deepEqual(await countNotScanned("token"), {});
});

test("fetchLegacyDeviceConfigurations: says how many profiles are of a type it doesn't read", async () => {
  global.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.includes("/deviceManagement/deviceConfigurations?")) {
      return json({
        value: [
          // A custom profile of another platform holds a file, and a type newer than the app nothing it knows of.
          { id: "a", displayName: "iOS custom", "@odata.type": "#microsoft.graph.iosCustomConfiguration", payloadName: "x", assignments: [] },
          { id: "b", displayName: "Something new", "@odata.type": "#microsoft.graph.somethingNewerThanTheAppConfiguration", assignments: [] },
          { id: "g", displayName: "Office Wi-Fi", "@odata.type": "#microsoft.graph.windowsWifiConfiguration", assignments: [] },
          { id: "h", displayName: "Root certificate", "@odata.type": "#microsoft.graph.windows81TrustedRootCertificate", assignments: [] },
          { id: "c", displayName: "Restrictions", "@odata.type": "#microsoft.graph.windows10GeneralConfiguration", assignments: [] },
          // Types that are read, whether or not they set anything.
          { id: "d", displayName: "Endpoint protection", "@odata.type": "#microsoft.graph.windows10EndpointProtectionConfiguration", assignments: [] },
          { id: "e", displayName: "iOS restrictions", "@odata.type": "#microsoft.graph.iosGeneralDeviceConfiguration", assignments: [] },
          { id: "f", displayName: "Custom", "@odata.type": "#microsoft.graph.windows10CustomConfiguration", omaSettings: [], assignments: [] },
        ],
      });
    }
    throw new Error(`unexpected fetch: ${u}`);
  }) as typeof fetch;
  let unread = -1;
  await fetchLegacyDeviceConfigurations("token", (count) => (unread = count));
  assert.equal(unread, 2);
});
