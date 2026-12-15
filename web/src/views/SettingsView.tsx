import { useMemo, useRef, useState } from "react";
import { useWindowVirtualizer } from "@tanstack/react-virtual";
import { MagnifyingGlass, DownloadSimple, ChatCircle, ListChecks, Faders, NotEquals, ArrowsInLineHorizontal, LinkBreak, CircleDashed } from "@phosphor-icons/react";
import { Chip, PageSubtitle, Stat, Empty } from "../components/bits.js";
import { STATE_STYLE } from "../lib/styles.js";
import { platformLabel } from "../lib/format.js";
import { settingsCsv } from "../lib/exportCsv.js";
import type { Change, Note, Scope, SettingIndexEntry } from "../types.js";

type ListItem = { type: "header"; category: string } | { type: "row"; entry: SettingIndexEntry };

interface SettingsViewProps {
  title?: string;
  searchPlaceholder?: string;
  conflicts?: boolean;
  /** A state to start filtered to — "All" or one of the setting states. */
  initialState?: string;
  entries: SettingIndexEntry[];
  notes?: Record<string, Note[]>;
  changes?: Record<string, Change>;
  query: string;
  setQuery: (text: string) => void;
  platform: string;
  setPlatform: (platform: string) => void;
  onOpen: (key: string) => void;
  scope?: Scope;
  /** How many policies the last scan didn't read at all (see src/scan/notScanned.ts): what only they set shows as Missing. */
  policiesNotRead?: number;
}

const HEADER_ROW_HEIGHT = 33; // category label, ~= mb-2 + line height
const SETTING_ROW_HEIGHT = 61; // one list row at its common (non-wrapping) height

/**
 * The list of settings, used twice: for what configuration policies set
 * ("Settings") and for what compliance policies demand ("Compliance").
 * `conflicts` is off for the latter — compliance settings never conflict,
 * so the state, its filter and its count aren't offered there.
 */
function SettingsView({
  title = "Settings",
  searchPlaceholder = "Search by name, category, or CSP path",
  conflicts = true,
  initialState = "All",
  entries,
  notes = {},
  changes = {},
  query,
  setQuery,
  platform,
  setPlatform,
  onOpen,
  scope,
  policiesNotRead = 0,
}: SettingsViewProps) {
  const [state, setState] = useState(initialState);
  // How many changes are staged per setting — a setting can have several: one per policy, existing or new.
  const stagedCount = useMemo(() => {
    const counts: Record<string, number> = {};
    // A change made before changes recorded their setting is keyed by the setting itself.
    for (const change of Object.values(changes)) counts[change.settingKey || change.targetKey] = (counts[change.settingKey || change.targetKey] ?? 0) + 1;
    return counts;
  }, [changes]);
  const platforms = ["All", ...Array.from(new Set(entries.map((e) => e.platform)))];
  const states = ["All", "Differs from baseline", "Conflict", "Missing", "Not assigned", "Meets baseline", "Not checked"].filter((s) => conflicts || s !== "Conflict");

  // Search and platform narrow the list and the state buttons' counts alike; the stats above stay the whole picture.
  const matching = entries.filter(
    (e) =>
      (platform === "All" || e.platform === platform) &&
      (e.name.toLowerCase().includes(query.toLowerCase()) ||
        e.category.toLowerCase().includes(query.toLowerCase()) ||
        (e.cspPath || "").toLowerCase().includes(query.toLowerCase())),
  );
  const shown = matching.filter((e) => state === "All" || e.state === state);

  const categories = Array.from(new Set(shown.map((e) => e.category)));
  const count = (s: string) => entries.filter((e) => e.state === s).length;
  const matchingCount = (s: string) => matching.filter((e) => e.state === s).length;
  // "Missing" entries are synthetic — a baseline rule with no matching
  // setting anywhere in the tenant, not something actually configured —
  // so they're excluded from what "Managed" claims to count.
  const managedCount = entries.length - count("Missing");

  // Flattened so category headers and their rows live in one virtualized
  // list — the alternative (virtualizing per-category) can't share a
  // single window scroll position across categories.
  const flatItems = useMemo(() => {
    const items: ListItem[] = [];
    for (const cat of categories) {
      items.push({ type: "header", category: cat });
      for (const e of shown) {
        if (e.category === cat) items.push({ type: "row", entry: e });
      }
    }
    return items;
  }, [categories, shown]);

  const listRef = useRef<HTMLDivElement>(null);
  const virtualizer = useWindowVirtualizer({
    count: flatItems.length,
    estimateSize: (i) => (flatItems[i].type === "header" ? HEADER_ROW_HEIGHT : SETTING_ROW_HEIGHT),
    overscan: 12,
    getItemKey: (i) => {
      const item = flatItems[i];
      return item.type === "header" ? "h:" + item.category : item.entry.key;
    },
    scrollMargin: listRef.current?.offsetTop ?? 0,
  });

  return (
    <div className="space-y-5">
      {/* Cancels out the page wrapper's own top padding (App.tsx's `py-6
          lg:py-8`) with a matching negative margin, then restores the same
          visual gap as internal padding. Otherwise this element's box starts
          24-32px below the true document top, so `sticky top-0` only takes
          effect after scrolling past that gap instead of immediately. */}
      <div className="sticky top-0 z-10 -mt-6 space-y-5 bg-stone-50 pb-4 pt-6 lg:-mt-8 lg:pt-8">
        <header>
          <h1 className="text-xl font-semibold">{title}</h1>
          <PageSubtitle scope={scope} />
        </header>

        <div className={"grid grid-cols-2 gap-3 " + (conflicts ? "sm:grid-cols-3 lg:grid-cols-5" : "lg:grid-cols-4")}>
          <Stat label="Managed" value={managedCount} icon={Faders} />
          <Stat label="Differs from baseline" value={count("Differs from baseline")} icon={NotEquals} />
          {conflicts && <Stat label="Conflicting" value={count("Conflict")} icon={ArrowsInLineHorizontal} />}
          <Stat label="Not assigned" value={count("Not assigned")} icon={LinkBreak} />
          <Stat
            label="Missing"
            value={count("Missing")}
            icon={CircleDashed}
            sub={policiesNotRead && count("Missing") > 0 ? `${policiesNotRead} ${policiesNotRead === 1 ? "policy" : "policies"} not read` : undefined}
          />
        </div>

        <div className="flex flex-col gap-3">
        <div className="flex gap-2">
          <div className="relative flex-1">
            <MagnifyingGlass className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-stone-400" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={searchPlaceholder}
              className="w-full rounded-md border border-stone-300 bg-surface py-2 pl-9 pr-3 text-sm placeholder-stone-400 focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500"
            />
          </div>
          <button
            type="button"
            disabled={shown.length === 0}
            onClick={() => downloadCsv(settingsCsv(shown, notes), `intuneatlas-${title.toLowerCase()}-${new Date().toISOString().slice(0, 10)}.csv`)}
            title={`Download the ${shown.length === 1 ? "setting" : `${shown.length} settings`} shown as a CSV file`}
            className="flex shrink-0 items-center gap-1.5 rounded-md bg-surface px-3 text-sm font-medium text-stone-600 ring-1 ring-inset ring-stone-300 hover:bg-stone-50 focus:outline-none focus-visible:ring-teal-500 disabled:opacity-50"
          >
            <DownloadSimple className="h-4 w-4" />
            Export CSV
          </button>
        </div>
        <div className="flex flex-wrap gap-1">
          {states.map((s) => (
            <button
              key={s}
              onClick={() => setState(s)}
              className={
                "shrink-0 rounded-md px-3 py-1.5 text-xs font-medium focus:outline-none focus-visible:ring-1 focus-visible:ring-teal-500 " +
                (state === s ? "bg-stone-900 text-white dark:text-stone-50" : "bg-surface text-stone-600 ring-1 ring-inset ring-stone-300 hover:bg-stone-50")
              }
            >
              {s}
              <span className="ml-1.5 tabular-nums opacity-60">{s === "All" ? matching.length : matchingCount(s)}</span>
            </button>
          ))}
          <span className="mx-1 hidden w-px bg-stone-200 sm:block" />
          {platforms.map((p) => (
            <button
              key={p}
              onClick={() => setPlatform(p)}
              className={
                "shrink-0 rounded-md px-3 py-1.5 text-xs font-medium focus:outline-none focus-visible:ring-1 focus-visible:ring-teal-500 " +
                (platform === p ? "bg-teal-700 text-white dark:text-stone-50" : "bg-surface text-stone-600 ring-1 ring-inset ring-stone-300 hover:bg-stone-50")
              }
            >
              {p === "All" ? "All" : platformLabel(p)}
            </button>
          ))}
        </div>
        </div>
      </div>

      {shown.length === 0 ? (
        <Empty>{entries.length === 0 ? "No settings" : "No settings match that filter"}</Empty>
      ) : (
        <div ref={listRef} style={{ position: "relative", height: virtualizer.getTotalSize(), width: "100%" }}>
          {virtualizer.getVirtualItems().map((vi) => {
            const item = flatItems[vi.index];
            return (
              <div
                key={vi.key}
                data-index={vi.index}
                ref={virtualizer.measureElement}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${vi.start - virtualizer.options.scrollMargin}px)`,
                }}
              >
                {item.type === "header" ? (
                  <h2 className="pb-2 pt-5 font-sans text-xs font-semibold uppercase tracking-wide text-stone-500">{item.category}</h2>
                ) : (
                  <div className="pb-2">
                    <button
                      onClick={() => onOpen(item.entry.key)}
                      className="flex w-full items-center gap-3 rounded-lg border border-stone-200 bg-surface px-4 py-3 text-left hover:bg-stone-50 focus:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-teal-500"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-sm font-medium">{item.entry.name}</span>
                          {(notes[item.entry.key] || []).length > 0 && (
                            <span
                              className="inline-flex shrink-0 items-center gap-0.5 text-xs text-stone-400"
                              title={(notes[item.entry.key] || []).length + " notes"}
                            >
                              <ChatCircle className="h-3.5 w-3.5" />
                              <span className="tabular-nums">{(notes[item.entry.key] || []).length}</span>
                            </span>
                          )}
                          {/* Same icon as the Change log in the sidebar: something is staged for this setting. */}
                          {stagedCount[item.entry.key] > 0 && (
                            <span
                              className="inline-flex shrink-0 items-center gap-0.5 text-xs text-teal-700"
                              title={stagedCount[item.entry.key] === 1 ? "1 staged change" : stagedCount[item.entry.key] + " staged changes"}
                            >
                              <ListChecks weight="bold" className="h-3.5 w-3.5" />
                              <span className="tabular-nums">{stagedCount[item.entry.key]}</span>
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-stone-500">
                          {platformLabel(item.entry.platform)} ·{" "}
                          {item.entry.sources.length === 0
                            ? "No policy"
                            : item.entry.sources.length === 1
                              ? item.entry.sources[0].policyName
                              : item.entry.sources.length + " policies"}
                        </div>
                      </div>
                      <div className="hidden w-56 shrink-0 sm:block">
                        <div className={"truncate text-sm " + (item.entry.conflict ? "text-red-700" : "text-stone-700")}>
                          {item.entry.values.length === 0
                            ? "Not configured"
                            : item.entry.values.map((v) => v.replace(/\n/g, ", ")).join(" / ")}
                        </div>
                      </div>
                      {/* Fixed width: the chip's own width varies with its label, which would otherwise shift the value column row by row. */}
                      <div className="flex w-36 shrink-0 justify-end">
                        <Chip className={STATE_STYLE[item.entry.state]}>{item.entry.state}</Chip>
                      </div>
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export { SettingsView };

/** Hands a CSV to the browser as a download. */
function downloadCsv(csv: string, fileName: string): void {
  // The byte-order mark makes Excel read it as UTF-8, not the system's code page.
  const url = URL.createObjectURL(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}
