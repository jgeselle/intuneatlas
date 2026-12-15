import { readFile } from "node:fs/promises";
import open from "open";
import { resolveClientId } from "../auth/index.js";
import { createWebSessionManager } from "../auth/webSession.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { baselineDirs, loadBaselines, userBaselinesDir } from "../baselines/loader.js";
import { scopeToGroup } from "../scan/scope.js";
import { addPack, removePack, renamePack } from "../baselines/manage.js";
import { listBaselinePacks, type BaselinePack } from "../baselines/packs.js";
import { baselineReleaseChanges, type BaselineReleaseChange } from "../knowledge/baselineReleases.js";
import { definitionChangesFor, type NoticedDefinitionChange } from "../storage/definitionChanges.js";
import type { SettingSchema } from "../scan/types.js";
import { applyBaselinesToReport, baselineDefinitionIds, buildReport, type ScanReport } from "../scan/report.js";
import { LOOPBACK_HOSTS, startServer } from "../server/staticServer.js";
import type { StageChangeRequestBody, UpdateChangeRequestBody } from "../server/types.js";
import type { ViewerIdentity } from "../auth/webSession.js";
import { addNote, deleteNote, getAllNotes, getNoteById, type Note } from "../storage/notes.js";
import { fetchVisiblePolicies, restrictToPolicies } from "../scan/visibility.js";
import { addReminder, completeReminder, deleteReminder, getReminder, listReminders, snoozeReminder } from "../storage/reminders.js";
import { applyPush } from "../push/apply.js";
import { countRecentHistory, getRecentHistory, getSettingHistory } from "../storage/history.js";
import { getLatestScan, recordScan } from "../storage/scans.js";
import { mergeWithPrevious } from "../scan/merge.js";
import { clearSelectedPacks, getSelectedPacks, setSelectedPacks } from "../storage/baselineSelections.js";
import {
  getAllChanges,
  getChangeById,
  revertChange,
  stageChange,
  updateNewPolicyName,
  updateReason,
  updateReviewer,
  type StagedChange,
} from "../storage/changes.js";
import { getScansKept, isScansKept, setScansKept } from "../storage/retention.js";
import { chosenTenant, tenantIdOf } from "../storage/tenants.js";

export interface UiOptions {
  tenant?: string;
  clientId?: string;
  report?: string;
  baseline?: string;
  /** Interface to bind to (default: 127.0.0.1, this machine only). */
  host?: string;
  /** Where Entra sends the browser back after sign-in, instead of this server's /auth/callback. */
  redirectUri?: string;
  /** This build's version, for the UI to show. */
  version?: string;
}

/** Raw — settings carry no baseline judgment yet, notes/changes are tenant-wide and shared. */
type RawEnrichedReport = ScanReport & { notes: Record<string, Note[]>; changes: Record<string, StagedChange> };
/** What actually gets served — judged for one specific viewer's own active-baseline selection. */
export type ViewerReport = RawEnrichedReport & {
  baselinePacks: BaselinePack[];
  activeBaselinePacks: string[] | null;
  /** What each baseline's releases changed, by setting definition id — see knowledge/baselineReleases.ts. */
  baselineReleases: Record<string, BaselineReleaseChange[]>;
  /** What Microsoft changed about the definitions of the settings shown, by definition id — see knowledge/definitionChanges.ts. */
  definitionChanges: Record<string, NoticedDefinitionChange[]>;
  baselineFolder?: string;
  visibilityError?: string;
  /** How many of the tenant's scans are kept in full; 0 for all of them (see storage/retention.ts). */
  scansKept: number;
};

export async function runUi(options: UiOptions): Promise<void> {
  // The environment variables are for where there is no command line to speak of — a container:
  // INTUNEATLAS_HOST and INTUNEATLAS_TENANT_ID stand in for --host and --tenant (and
  // INTUNEATLAS_CLIENT_ID, read by resolveClientId, for --client-id); INTUNEATLAS_PORT moves it off 7878.
  const host = options.host ?? process.env.INTUNEATLAS_HOST ?? "127.0.0.1";
  const redirectUri = checkRedirectUri(options.redirectUri ?? process.env.INTUNEATLAS_REDIRECT_URI);
  // By its id, whether named by id or by domain — or, named by neither, the tenant scanned last.
  // A --report file names its own tenant: the last scan is no stand-in for it.
  const given = options.tenant ?? process.env.INTUNEATLAS_TENANT_ID;
  const chosen = given || !options.report ? await chosenTenant(given) : undefined;
  const staticReport = await resolveStaticReport(options, chosen);

  // As a container's main process nothing ends this on SIGTERM unless it says so itself —
  // without it every restart or scale-down waits out the platform's kill timeout.
  process.once("SIGTERM", () => process.exit(0));

  // Every launch — solo laptop or a `--host`-exposed team instance — signs
  // in the same way (see src/auth/webSession.ts), and that sign-in needs a
  // tenant to scope itself to. Fall back to whatever a stored/loaded report
  // already names so returning to a tenant you've scanned before doesn't
  // require retyping it.
  const tenantId = chosen ?? (staticReport ? await tenantIdOf(staticReport.tenant) : undefined);
  if (!tenantId) {
    throw new Error(
      "Missing tenant. Pass --tenant <id-or-domain> (or set INTUNEATLAS_TENANT_ID) — needed to sign in — or run `intuneatlas scan` first.",
    );
  }
  const clientId = await resolveClientId(options.clientId);
  const session = await createWebSessionManager(tenantId, clientId);
  const baselinePath = options.baseline;

  const { url } = await startServer({
    // Raw — never pre-evaluated. Judging it for the specific viewer loading
    // the page happens in onEvaluateForViewer below, every time, so it's
    // never stale relative to whatever that viewer's own selection is.
    report: staticReport ? enrichReport(staticReport, tenantId) : null,
    ...(options.version ? { version: options.version } : {}),
    host,
    ...(redirectUri ? { redirectUri } : {}),
    // 7878 unless told otherwise — for a platform that dictates the port its containers listen on.
    ...(Number(process.env.INTUNEATLAS_PORT) > 0 ? { startPort: Number(process.env.INTUNEATLAS_PORT) } : {}),
    session,
    onScanRequest: async (graphToken) => enrichReport(await runViewerTriggeredScan(tenantId, graphToken, baselinePath), tenantId),
    onEvaluateForViewer: (report, viewer) => evaluateForViewer(report as RawEnrichedReport, viewer, tenantId, baselinePath),
    onScopeReport: (report, groupId) => scopeToGroup(report as RawEnrichedReport, groupId),
    onHistoryRequest: (settingKey) => getSettingHistory(tenantId, settingKey),
    onRecentHistory: (query) => ({ events: getRecentHistory(tenantId, query), counts: countRecentHistory(tenantId, query) }),
    // With --baseline the baselines come from a folder of the operator's choosing; that isn't the app's to write to.
    ...(baselinePath
      ? {}
      : {
          baselines: {
            add: (input) => addPack(userBaselinesDir(tenantId), input),
            rename: (pack, name) => renamePack(userBaselinesDir(tenantId), pack, name),
            remove: (pack) => removePack(userBaselinesDir(tenantId), pack),
          },
        }),
    settings: { isScansKept, setScansKept: (kept) => setScansKept(tenantId, kept) },
    onSetBaselineSelection: (viewerId, packs) => {
      if (packs === null) clearSelectedPacks(viewerId);
      else setSelectedPacks(viewerId, packs);
    },
    // Notes, reminders and staged changes are this tenant's own: each tenant sees only what was made in it.
    onNoteRequest: (body, viewer) => addNote(tenantId, body.targetKey, viewer.id, viewer.name, body.text),
    onDeleteNote: (id: number) => deleteNote(tenantId, id),
    getNoteById: (id: number) => getNoteById(tenantId, id),
    // A shared instance shows each viewer only what their own Intune role shows them. On this machine
    // alone (loopback) there's one person, who made the scan: nothing to narrow.
    ...(LOOPBACK_HOSTS.has(host) ? {} : { policyVisibility: fetchVisiblePolicies }),
    reminders: {
      list: () => listReminders(tenantId),
      get: (id) => getReminder(tenantId, id),
      add: (input, viewer) => addReminder(tenantId, input, viewer.id, viewer.name),
      complete: (id) => completeReminder(tenantId, id),
      snooze: (id) => snoozeReminder(tenantId, id),
      remove: (id) => deleteReminder(tenantId, id),
    },
    onStageChange: (body: StageChangeRequestBody, viewer) => stageChange(tenantId, body, viewer.id, viewer.name),
    onUpdateChange: (id: number, body: UpdateChangeRequestBody, viewer) => {
      // "Reviewed by" always names the real signed-in viewer, never
      // client-supplied text — otherwise anyone could type any name into
      // the box and claim someone else reviewed a change.
      // An empty value takes the review back; anything else records the signed-in viewer, whatever was sent.
      if (body.reviewedBy !== undefined) return updateReviewer(tenantId, id, body.reviewedBy === "" ? "" : viewer.name);
      if (body.reason !== undefined) return updateReason(tenantId, id, body.reason);
      if (body.policyName !== undefined) return updateNewPolicyName(tenantId, id, body.policyName);
      throw new Error("reason, reviewedBy or policyName is required");
    },
    onRevertChange: (id: number) => revertChange(tenantId, id),
    onPushChange: (id, writeToken, viewer, report) => applyPush(id, writeToken, viewer, report, tenantId),
    getChangeById: (id: number) => getChangeById(tenantId, id),
  });
  console.log(`intuneatlas ui — ${url}`);
  if (!staticReport) console.log("No report yet — sign in, then scan from the page that just opened.");
  if (LOOPBACK_HOSTS.has(host)) {
    await open(url);
  } else {
    console.log("Share that URL with your team — everyone signs in with their own Microsoft account.");
    // The app itself only ever speaks plain HTTP — no built-in TLS. Entra's own
    // redirect-URI rule (https:// or exactly localhost) means sign-in can't
    // complete at all without something terminating TLS in front of this
    // (a reverse proxy, or a platform's ingress — which is also what makes
    // the session cookie Secure, see staticServer.ts), but there's nothing
    // here to catch a missing one — say so explicitly rather than relying on
    // someone having already read the docs.
    console.log("This must sit behind a real HTTPS reverse proxy (see intuneatlas.com/docs) — never expose it directly.");
  }
}

function enrichReport(report: ScanReport, tenant: string): RawEnrichedReport {
  return { ...report, notes: getAllNotes(tenant), changes: getAllChanges(tenant) };
}

/** Reads a canned report or the last stored scan — never touches Graph; live scanning only ever happens via a signed-in browser session (see runViewerTriggeredScan). */
async function resolveStaticReport(options: UiOptions, tenant: string | undefined): Promise<ScanReport | undefined> {
  if (options.report) {
    const raw = await readFile(options.report, "utf8");
    return JSON.parse(raw) as ScanReport;
  }
  // The same tenant the server signs in to — never another tenant's last scan.
  return tenant ? getLatestScan(tenant) : undefined;
}

async function runViewerTriggeredScan(tenantId: string, graphToken: string, baselinePath: string | undefined): Promise<ScanReport> {
  // recordScan persists only the raw report — evaluating against a
  // different baseline selection later never needs another scan.
  // The baselines only tell the scan which definitions to also look up, so settings a baseline expects but the tenant lacks have names.
  const baselineRules = await loadBaselines(baselineDirs(tenantId, baselinePath));
  // Set into the stored scan: whoever presses Sync may see only part of the tenant (see scan/merge.ts).
  const rawReport = await mergeWithPrevious(graphToken, getLatestScan(tenantId), await buildReport(graphToken, "interactive-browser", tenantId, baselineDefinitionIds(baselineRules)));
  recordScan(rawReport);
  return rawReport;
}

/**
 * Judges a raw (but notes/changes-enriched) report for one specific
 * viewer: loads whatever baseline rules currently exist on disk (fresh —
 * baselines are just YAML files, an edit takes effect on the very next
 * request, no restart needed), looks up that viewer's own active-pack
 * selection (undefined = never customized = every pack active), and
 * attaches the full discovered pack list too so the picker always has
 * something to show regardless of what's currently selected.
 */
/**
 * A redirect URI as Entra will compare it: http or https, nothing after
 * the path. Its address is also where the app has to be opened, since
 * the sign-in cookie is set there.
 */
function checkRedirectUri(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`--redirect-uri isn't an address: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("--redirect-uri must start with http:// or https://.");
  if (url.search || url.hash) throw new Error("--redirect-uri can't have a ? or # part.");
  // Kept as typed: Entra compares it as text, and "http://localhost:7878" is not "http://localhost:7878/".
  return value;
}

/** What the report knows of settings' names and labels: the scan's own, and those looked up for the baselines. */
function schemasOf(report: RawEnrichedReport): Record<string, SettingSchema> {
  const schemas: Record<string, SettingSchema> = { ...report.baselineDefinitions?.schemas };
  for (const entry of report.settings) Object.assign(schemas, entry.schemas);
  return schemas;
}

/** The report and its notes as far as a viewer's Intune role reaches (see scan/visibility.ts). */
function narrowForViewer(report: RawEnrichedReport, visible: ReadonlyMap<string, string>): RawEnrichedReport {
  const narrowed = restrictToPolicies(report, visible as ReadonlyMap<string, never>, report.groups);
  const keys = new Set<string>([...narrowed.settings.map((e) => e.key), ...visible.keys()]);
  return { ...narrowed, notes: Object.fromEntries(Object.entries(narrowed.notes).filter(([key]) => keys.has(key))) };
}

async function evaluateForViewer(
  report: RawEnrichedReport,
  viewer: ViewerIdentity,
  tenant: string,
  baselinePath: string | undefined,
): Promise<ViewerReport> {
  const baselineRules = await loadBaselines(baselineDirs(tenant, baselinePath));
  const activePacks = getSelectedPacks(viewer.id);
  // What each baseline's releases changed, from every baseline (not only the viewer's active ones) — knowledge, not a judgment.
  const baselineReleases = baselineReleaseChanges(baselineRules, schemasOf(report));
  // Narrowed first, so baselines judge only what this viewer may see.
  if (viewer.visiblePolicies) report = narrowForViewer(report, viewer.visiblePolicies);
  // The lookup table has done its job once the report is judged; the browser never reads it.
  const { baselineDefinitions: _lookups, ...evaluated } = applyBaselinesToReport(report, baselineRules, activePacks);
  return {
    ...evaluated,
    notes: report.notes,
    changes: report.changes,
    // A baseline can be renamed or removed from the UI only if it sits in the user's own folder.
    baselinePacks: listBaselinePacks(baselineRules).map((pack) => ({
      ...pack,
      editable: !baselinePath && existsSync(join(userBaselinesDir(tenant), ...pack.path.split("/"))),
    })),
    activeBaselinePacks: activePacks ?? null,
    baselineReleases,
    // Only for the settings this report shows, Missing ones included — the table holds the whole catalog's.
    definitionChanges: definitionChangesFor(evaluated.settings.flatMap((entry) => (entry.definitionId ? [entry.definitionId] : []))),
    // Said, rather than left as an empty page: an IntuneAtlas role without an Intune role shows nothing.
    ...(viewer.visibilityError
      ? { visibilityError: viewer.visibilityError }
      : viewer.visiblePolicies?.size === 0
        ? { visibilityError: "Your Intune role doesn't let you see any policies in this tenant, so there's nothing to show here." }
        : {}),
    ...(baselinePath ? {} : { baselineFolder: userBaselinesDir(tenant) }),
    scansKept: getScansKept(tenant),
  };
}
