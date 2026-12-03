import { ShieldCheck, DeviceMobile, Check, Clock, Faders, ArrowsInLineHorizontal } from "@phosphor-icons/react";
import { PageSubtitle, SeverityChip, Stat, Empty } from "../components/bits.js";
import { severityRank } from "../lib/styles.js";
import { isComplianceSetting, platformLabel } from "../lib/format.js";
import type { Change, RawSimplePolicy, Scope, SettingIndexEntry } from "../types.js";
import type { View } from "../lib/route.js";

interface OverviewProps {
  settingIndex: SettingIndexEntry[];
  compliancePolicies: RawSimplePolicy[];
  enrollmentConfigurations: RawSimplePolicy[];
  changes: Record<string, Change>;
  /** Goes to a page, optionally already filtered to one state. */
  onGo: (page: View, state?: string) => void;
  onOpen: (key: string) => void;
  scope?: Scope;
}

function Overview({ settingIndex, compliancePolicies, enrollmentConfigurations, changes, onGo, onOpen, scope }: OverviewProps) {
  // The counts are of configuration settings, as on the Settings page; what compliance policies
  // demand has its own page. The "fix these first" list below draws on both.
  const configuration = settingIndex.filter((e) => !isComplianceSetting(e));
  const conflicts = configuration.filter((e) => e.conflict).length;
  const unassigned = configuration.filter((e) => e.state === "Not assigned").length;
  // "Missing" entries are synthetic — a baseline rule with no matching
  // setting anywhere in the tenant, not something actually configured —
  // so they're excluded from what "Settings managed" claims to count.
  const managedCount = configuration.filter((e) => e.state !== "Missing").length;
  const belowBaseline = configuration.filter((e) => e.state === "Differs from baseline").length;
  // One row per (setting, recommendation) — a setting can have several,
  // from different sources, so this can list the same setting more than
  // once if more than one baseline flags it.
  const recs = settingIndex
    .flatMap((e) => e.recs.map((rec) => ({ entry: e, rec })))
    .sort((a, b) => severityRank(a.rec.severity) - severityRank(b.rec.severity));
  const complianceDeployed = compliancePolicies.filter((p) => p.deployed).length;
  const enrollmentDeployed = enrollmentConfigurations.filter((p) => p.deployed).length;
  const changeList = Object.values(changes).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-xl font-semibold">Overview</h1>
        <PageSubtitle scope={scope} />
      </header>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="Settings managed"
          value={managedCount}
          sub={conflicts + " conflicting, " + unassigned + " not assigned"}
          icon={Faders}
        />
        <Stat label="Compliance policies" value={compliancePolicies.length} sub={complianceDeployed + " assigned"} icon={ShieldCheck} />
        <Stat
          label="Enrollment configs"
          value={enrollmentConfigurations.length}
          sub={enrollmentDeployed + " assigned"}
          icon={DeviceMobile}
        />
        <Stat label="Conflicts" value={conflicts} icon={ArrowsInLineHorizontal} />
      </div>

      <div className="grid gap-4 lg:grid-cols-5">
        <section className="rounded-lg border border-stone-200 bg-surface lg:col-span-3">
          <div className="flex items-center justify-between border-b border-stone-200 px-4 py-3">
            <h2 className="text-sm font-semibold">Fix these first</h2>
            {belowBaseline > 0 && (
              <button
                onClick={() => onGo("configuration", "Differs from baseline")}
                className="rounded text-xs font-medium text-teal-600 hover:text-teal-700 focus:outline-none focus-visible:ring-1 focus-visible:ring-teal-500"
              >
                {belowBaseline} {belowBaseline === 1 ? "differs" : "differ"} from baseline
              </button>
            )}
          </div>
          {recs.length === 0 ? (
            <Empty bare>Nothing outstanding</Empty>
          ) : (
            <ul className="divide-y divide-stone-100">
              {recs.slice(0, 5).map(({ entry: e, rec }) => (
                <li key={e.key + "::" + rec.ruleId}>
                  <button
                    onClick={() => onOpen(e.key)}
                    className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-stone-50 focus:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-teal-500"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium">{e.name}</span>
                      <span className="mt-0.5 block truncate text-xs text-stone-500">
                        {platformLabel(e.platform)} · {e.category} · {rec.source}
                      </span>
                    </span>
                    <SeverityChip severity={rec.severity} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="space-y-4 lg:col-span-2">
          <div className="rounded-lg border border-stone-200 bg-surface p-4">
            <h2 className="text-sm font-semibold">Recent changes</h2>
            {changeList.length === 0 ? (
              <Empty bare>Nothing staged</Empty>
            ) : (
              <ul className="mt-3 space-y-2">
                {changeList.slice(0, 4).map((c) => (
                  <li key={c.id} className="flex items-center gap-2 text-xs">
                    {c.ready ? (
                      <Check className="h-3.5 w-3.5 shrink-0 text-teal-600" />
                    ) : (
                      <Clock className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                    )}
                    <span className="truncate text-stone-700">{c.targetName}</span>
                    <span className="ml-auto shrink-0 text-stone-400">{c.ready ? "ready" : "needs review"}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

export { Overview };
