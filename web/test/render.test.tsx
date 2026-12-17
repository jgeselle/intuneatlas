import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { renderToString } from "react-dom/server";
import { buildSettingIndex } from "../../src/scan/index.js";
import type { RawPolicy } from "../../src/scan/types.js";
import { BaselineReleaseList, HistoryList } from "../src/components/bits.js";
import { SettingDrawer } from "../src/components/SettingDrawer.js";
import { NotReadCard, SyncControl } from "../src/components/SyncControl.js";
import { ConnectScreen } from "../src/ConnectScreen.js";
import type { Change, RawSimplePolicy, Role, Session, SettingIndexEntry } from "../src/types.js";
import { Baselines } from "../src/views/Baselines.js";
import { ChangeLog } from "../src/views/ChangeLog.js";
import { Overview } from "../src/views/Overview.js";
import { SettingsView } from "../src/views/SettingsView.js";
import { SimplePolicyList } from "../src/views/SimplePolicyList.js";

/**
 * Every page and the setting panel, rendered from the same fixtures the
 * merge tests use: each must render, show what it was given, and offer
 * each person what they may do. Rendered to HTML, without a browser —
 * this catches a page that throws or loses its data, not how it looks or
 * what a click does.
 */

// What the list's window virtualizer reads while rendering; nothing here scrolls.
Object.assign(globalThis, { window: { innerHeight: 800, scrollY: 0, addEventListener() {}, removeEventListener() {} } });

const FIXTURES = new URL("../../test/scan/fixtures/", import.meta.url);
const settings: SettingIndexEntry[] = readdirSync(FIXTURES).flatMap((file) => {
  const fixture = JSON.parse(readFileSync(new URL(file, FIXTURES), "utf8")) as { policies: RawPolicy[] };
  return buildSettingIndex(fixture.policies);
});

// One setting with everything a panel can show: a value with sub-settings, its definition, and a baseline it falls short of.
const entry: SettingIndexEntry = {
  ...settings[0],
  definitionId: "mode",
  state: "Differs from baseline",
  schemas: {
    mode: { definitionId: "mode", name: "Mode", kind: "choice", options: [{ id: "mode_0", label: "Off" }, { id: "mode_1", label: "On", childIds: ["level"] }] },
    level: { definitionId: "level", name: "Level", kind: "simple", valueType: "integer", min: 1, max: 9 },
  },
  sources: settings[0].sources.map((source) => ({
    ...source,
    deployed: true,
    structured: { kind: "choice", definitionId: "mode", name: "Mode", optionId: "mode_1", label: "On", children: [{ kind: "simple", definitionId: "level", name: "Level", value: 3 }] },
  })),
  recs: [{ ruleId: "r1", current: "3", recommended: "5", source: "House baseline", severity: "high" }],
  checks: [
    {
      ruleId: "r1",
      source: "House baseline",
      pack: "house/v1",
      policyName: "House policy",
      expected: "On\nLevel: 5",
      expectedNode: { kind: "choice", definitionId: "mode", name: "Mode", optionId: "mode_1", label: "On", children: [{ kind: "simple", definitionId: "level", name: "Level", value: 5 }] },
      passed: false,
      differences: [{ path: ["Level"], expected: "5", actual: "3" }],
    },
  ],
};

const as = (role: Role, id = "me"): Session => ({ id, name: "Ada Example", email: "ada@example.com", role });
const ready: Change = {
  id: 1,
  targetKey: entry.key + "::policy::" + entry.sources[0].policyId,
  targetName: entry.name,
  settingKey: entry.key,
  policyId: entry.sources[0].policyId,
  policyName: entry.sources[0].policyName,
  targetKind: "existing",
  ruleId: "manual",
  from: "Off",
  to: "On",
  reason: "Required by policy",
  reviewedBy: "Bo Reviewer",
  stagedBy: "someone-else",
  stagedByName: "Cy Stager",
  createdAt: "2026-10-14T10:00:00Z",
  updatedAt: "2026-10-14T10:00:00Z",
  ready: true,
};
const unreviewed: Change = { ...ready, id: 2, targetKey: entry.key + "::new::a", targetKind: "new", policyId: "", policyName: "Brand new policy", reviewedBy: "", ready: false };
const changes = { [ready.targetKey]: ready, [unreviewed.targetKey]: unreviewed };
const policies: RawSimplePolicy[] = [{ id: "e1", name: "Windows enrollment", platform: "windows10", deployed: true, priority: 1 }];
const nothing = () => {};
const yes = async () => true;

const changeLog = (viewer: Session | null, secondPerson = false) =>
  renderToString(<ChangeLog changes={changes} onUpdateField={async () => {}} onRevert={nothing} onPush={async () => undefined} viewer={viewer} historyStamp="render-test" secondPerson={secondPerson} />);
const drawer = (viewer: Session | null, policiesSeen?: Record<string, { seenAt: string }>) =>
  renderToString(
    <SettingDrawer
      entry={entry}
      definitionChanges={[{ definitionId: "uac", noticedOn: "2026-12-03", kind: "optionAdded", to: "Admin Approval Mode with Administrator protection" }]}
      releases={[{ pack: "oib/windows-4.0.1", name: "OIB Windows 4.0.1", version: "4.0.1", released: "2026-11-05", previousVersion: "4.0", kind: "changed", from: "Administrator protection", to: "Legacy Admin Approval Mode" }]}
      notes={[{ id: 1, author: "Ada Example", authorId: "me", createdAt: "2026-10-01T00:00:00Z", text: "Kept on purpose" }]}
      reminders={[{ id: 1, targetKey: entry.key, targetName: entry.name, note: "Renew", dueOn: "2026-01-01", repeatMonths: 12, createdBy: "Ada Example", createdById: "me", createdAt: "2026-01-01T00:00:00Z" }]}
      onAddReminder={yes}
      onCompleteReminder={nothing}
      onSnoozeReminder={nothing}
      onDeleteReminder={nothing}
      onAddNote={nothing}
      onDeleteNote={nothing}
      onClose={nothing}
      changes={[ready, unreviewed]}
      onStage={nothing}
      onStageNew={nothing}
      onRevert={nothing}
      viewer={viewer}
      scannedAt="2026-10-15T00:00:00Z"
      policiesSeen={policiesSeen}
    />,
  );

test("the overview counts what it's given", () => {
  const html = renderToString(<Overview settingIndex={settings} compliancePolicies={policies} enrollmentConfigurations={policies} changes={changes} onGo={nothing} onOpen={nothing} />);
  assert.match(html, /Settings managed/);
  assert.match(html, /Required by|Cy Stager|ready|needs review/);
});

test("the settings list shows every setting it's given", () => {
  const html = renderToString(<SettingsView entries={settings} changes={changes} query="" setQuery={nothing} platform="All" setPlatform={nothing} onOpen={nothing} />);
  for (const state of new Set(settings.map((e) => e.state))) assert.ok(html.includes(state), state);
});

test("the enrollment list and the baselines page render", () => {
  assert.match(renderToString(<SimplePolicyList kindLabel="Enrollment" items={policies} query="" setQuery={nothing} onOpen={nothing} />), /Windows enrollment/);
  const baselines = (viewer: Session) =>
    renderToString(
      <Baselines
        packs={[
          { path: "house/v1", sourceLabel: "House", name: "House baseline", platforms: ["windows10"], policyCount: 1, ruleCount: 1, editable: true },
          { path: "oib/windows-4.0.1", sourceLabel: "Oib", name: "OIB Windows", platforms: ["windows10"], policyCount: 1, ruleCount: 1, release: { baseline: "windows", version: "4.0.1", released: "2026-11-05" } },
        ]}
        activePacks={null}
        settingIndex={[entry]}
        folder="/baselines"
        viewer={viewer}
        onUpdateSelection={nothing}
        onAdd={yes}
        onRename={yes}
        onRemove={yes}
      />,
    );
  assert.match(baselines(as("admin")), /Add a baseline/);
  assert.doesNotMatch(baselines(as("member")), /Add a baseline/, "only an Intune or Global Administrator manages baselines");
  assert.match(baselines(as("member")), /Version <span[^>]*>4\.0\.1<\/span>, released/, "a release shows the publisher's version");
});

test("a setting's baseline releases show each change with its version, and nothing when there is none", () => {
  const html = renderToString(
    <BaselineReleaseList
      changes={[
        { pack: "oib/windows-4.0.1", name: "OIB Windows 4.0.1", version: "4.0.1", released: "2026-11-05", previousVersion: "4.0", kind: "changed", from: "Administrator protection", to: "Legacy Admin Approval Mode" },
        { pack: "oib/windows-4.0", name: "OIB Windows 4.0", version: "4.0", released: "2026-09-30", previousVersion: "3.8", kind: "added", to: "On" },
      ]}
    />,
  );
  assert.match(html, /Baseline releases/);
  assert.match(html, /Legacy Admin Approval Mode/);
  assert.match(html, /Added to the baseline/);
  assert.match(html, /4\.0\.1<\/span>, after <span[^>]*>4\.0</);
  assert.equal(renderToString(<BaselineReleaseList changes={[]} />), "");
});

test("the changes page offers pushing and reviewing to anyone, and reverting someone else's change to an admin only", () => {
  const admin = changeLog(as("admin"));
  assert.match(admin, /Push to tenant/);
  assert.match(admin, /Brand new policy/);
  assert.match(admin, /Revert/);
  // Both changes were staged by someone else.
  const member = changeLog(as("member"));
  assert.match(member, /Push to tenant/, "Intune decides whether the push goes through");
  assert.match(member, /Mark reviewed/);
  assert.doesNotMatch(member, /Revert/);
  // Where a second person is asked for: whoever staged the change is told so in place of the button; anyone else pushes.
  assert.match(changeLog(as("member"), true), /Push to tenant/);
  const own = changeLog(as("member", "someone-else"), true);
  assert.doesNotMatch(own, /Push to tenant/);
  assert.match(own, /Pushed by someone other than who staged it/);
  assert.doesNotMatch(changeLog(as("member", "someone-else")), /Pushed by someone other than who staged it/);
  // Nobody signed in (the UI under vite dev): the changes still show, with nothing to do to them.
  const nobody = changeLog(null);
  assert.match(nobody, /Required by policy/);
  assert.doesNotMatch(nobody, /Push to tenant|Revert|Rename/);
});

test("the setting panel shows the policies, the baseline, reminders, notes and baseline releases", () => {
  const html = drawer(as("admin"));
  for (const text of ["Differs from baseline", "House baseline", "Use this value", "Stage to new policy", "Staged · ready", "Brand new policy", "Renew", "Kept on purpose", "Baseline releases", "Legacy Admin Approval Mode", "Catalog changes", "Option added", "Noticed"]) {
    assert.ok(html.includes(text), text);
  }
  // Nobody signed in (the UI under vite dev) reads all of it and is offered none of the actions.
  const nobody = drawer(null);
  assert.match(nobody, /House baseline/);
  for (const text of ["Use this value", "Stage to new policy", "Add note", "Add reminder", "Delete note"]) assert.ok(!nobody.includes(text), text);
});

test("the screen before the app: anyone signed in can run the first scan", () => {
  assert.match(renderToString(<ConnectScreen onConnected={nothing} session={as("member")} />), /Scan now/);
  assert.match(renderToString(<ConnectScreen onConnected={nothing} session={null} />), /Sign in to run a scan/);
});

test("a policy the last scan didn't see says when it was last seen; one it did, nothing", () => {
  const policyId = entry.sources[0].policyId;
  assert.match(drawer(as("member"), { [policyId]: { seenAt: "2026-10-01T08:00:00Z" } }), /Last seen /);
  assert.doesNotMatch(drawer(as("member"), { [policyId]: { seenAt: "2026-10-15T00:00:00Z" } }), /Last seen/);
  assert.doesNotMatch(drawer(as("member")), /Last seen/);
});

test("the card above the sync status names the kinds of policy the last scan couldn't read", () => {
  const html = renderToString(<NotReadCard tenant="contoso" unreadable={["compliance", "enrollment"]} />);
  assert.match(html, /Not read/);
  assert.match(html, /Compliance policies and enrollment configurations/);
  assert.match(html, /aria-label="Dismiss"/);
  // Nothing left unread: no card. And the sync status itself no longer carries the line.
  assert.equal(renderToString(<NotReadCard tenant="contoso" />), "");
  assert.doesNotMatch(renderToString(<SyncControl syncing={false} syncedAgo={5} onSync={nothing} unreadable={["compliance"]} />), /Not read/);
  // The icon-only sync button, which has no room for a card, still says it in its tooltip.
  assert.match(renderToString(<SyncControl syncing={false} syncedAgo={5} onSync={nothing} unreadable={["compliance"]} compact />), /Not read: compliance policies/);
});

test("the card counts the policies the scan doesn't read at all", () => {
  const html = renderToString(<NotReadCard tenant="contoso" unreadable={["compliance"]} notScanned={{ intents: 2, administrativeTemplates: 1, otherProfiles: 4 }} />);
  assert.match(
    html,
    /Compliance policies, 2 security baseline and Endpoint Security policies from older templates, 1 Administrative Templates profile and 4 device configuration profiles of other types/,
  );
});

test("the state buttons count what the search and platform leave; the stats above count everything", () => {
  const camera = { ...entry, key: "cam", name: "Allow Camera", category: "Camera", platform: "windows10", state: "Differs from baseline" as const };
  const list = [
    camera,
    { ...camera, key: "cam-mac", platform: "macOS", state: "Conflict" as const },
    { ...camera, key: "bt", name: "Allow Bluetooth", category: "Connectivity", state: "Conflict" as const },
  ];
  const chips = (query: string, platform: string) => {
    const html = renderToString(<SettingsView entries={list} query={query} setQuery={nothing} platform={platform} setPlatform={nothing} onOpen={nothing} />);
    // Each button's label, then its count.
    return Object.fromEntries(["All", "Differs from baseline", "Conflict"].map((s) => [s, Number(html.match(new RegExp(`>${s}<span[^>]*>(\\d+)<`))?.[1])]));
  };
  assert.deepEqual(chips("", "All"), { All: 3, "Differs from baseline": 1, Conflict: 2 });
  assert.deepEqual(chips("camera", "All"), { All: 2, "Differs from baseline": 1, Conflict: 1 });
  assert.deepEqual(chips("camera", "windows10"), { All: 1, "Differs from baseline": 1, Conflict: 0 });
  const html = renderToString(<SettingsView entries={list} query="camera" setQuery={nothing} platform="windows10" setPlatform={nothing} onOpen={nothing} />);
  assert.match(html, /Conflicting<\/[^>]+>[^]*?>2</, "the Conflicting stat still counts both");
});

test("the Missing count says how many policies weren't read, when there are both", () => {
  const missing = { ...entry, key: "uncovered::m", name: "Expected by a baseline", state: "Missing" as const, sources: [] };
  const page = (entries: SettingIndexEntry[], policiesNotRead?: number) =>
    renderToString(<SettingsView entries={entries} query="" setQuery={nothing} platform="All" setPlatform={nothing} onOpen={nothing} policiesNotRead={policiesNotRead} />);

  assert.match(page([entry, missing], 3), />3 policies not read</);
  assert.match(page([entry, missing], 1), />1 policy not read</);
  // Nothing missing, or nothing left unread: nothing to say.
  assert.doesNotMatch(page([entry], 3), /not read/);
  assert.doesNotMatch(page([entry, missing], 0), /not read/);
  assert.doesNotMatch(page([entry, missing]), /not read/);
});

test("a setting's history names who changed or deleted the policy where the audit log said so, and nobody where it didn't", () => {
  const seen = (id: number, kind: "changed" | "deleted" | "removed", changedBy?: string) => ({ id, at: "2026-12-10T08:00:00Z", since: "2026-12-09T08:00:00Z", kind, policyId: "p" + id, policyName: "Policy " + id, from: "Off", ...(kind === "changed" ? { to: "On" } : {}), ...(changedBy ? { changedBy } : {}) });
  const html = renderToString(<HistoryList events={[seen(1, "changed", "kim@contoso.com, Automation app"), seen(2, "deleted", "sam@contoso.com"), seen(3, "removed")]} />).replaceAll("<!-- -->", "");
  assert.match(html, /Policy changed by kim@contoso\.com, Automation app/);
  assert.match(html, /Policy deleted by sam@contoso\.com/);
  assert.equal(html.match(/Policy (changed|deleted) by/g)?.length, 2);
});
