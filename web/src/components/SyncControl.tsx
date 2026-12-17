import { useEffect, useState, type ReactNode } from "react";
import { ArrowsClockwise, Info, X } from "@phosphor-icons/react";
import { sinceLabel } from "../lib/format.js";

interface SyncControlProps {
  syncing: boolean;
  /** Minutes since the last scan. */
  syncedAgo: number;
  onSync: () => void;
  compact?: boolean;
  statusVisible?: boolean;
  canSync?: boolean;
  /** Kinds of policy the last scan wasn't allowed to read: the scanner's Intune role has no read access to them. */
  unreadable?: string[];
  /** Policies the scan doesn't read at all, counted (see src/scan/notScanned.ts). */
  notScanned?: { intents?: number; administrativeTemplates?: number; otherProfiles?: number };
  /** Sits beside "Sync now", at its right: the settings button. */
  beside?: ReactNode;
}

const KIND_LABELS: Record<string, string> = {
  catalog: "Settings Catalog policies",
  legacy: "device configuration profiles",
  adminTemplate: "Administrative Templates profiles",
  compliance: "compliance policies",
  enrollment: "enrollment configurations",
};

const counted = (count: number | undefined, one: string, many: string) => (count ? [`${count} ${count === 1 ? one : many}`] : []);

/**
 * "compliance policies and 2 Administrative Templates profiles" — what the last scan's role couldn't
 * read, and what the scan doesn't read at all. A setting configured only there shows as Missing.
 */
function notReadList(kinds: string[], notScanned: NonNullable<SyncControlProps["notScanned"]>): string {
  const labels = [
    ...kinds.map((kind) => KIND_LABELS[kind] ?? kind),
    ...counted(notScanned.intents, "security baseline or Endpoint Security policy from an older template", "security baseline and Endpoint Security policies from older templates"),
    ...counted(notScanned.administrativeTemplates, "Administrative Templates profile", "Administrative Templates profiles"),
    ...counted(notScanned.otherProfiles, "device configuration profile of another type", "device configuration profiles of other types"),
  ];
  if (labels.length === 0) return "";
  return labels.length > 1 ? labels.slice(0, -1).join(", ") + " and " + labels[labels.length - 1] : labels[0];
}

const DISMISSED_KEY = "intuneatlas.not-read-dismissed";
/** What was dismissed, for which tenant — so the card comes back when a scan leaves something else unread. */
function dismissedNotRead(): string {
  try {
    return window.localStorage.getItem(DISMISSED_KEY) ?? "";
  } catch {
    return "";
  }
}

/**
 * What the last scan didn't read, as a card above the sync status that can
 * be put away with its ×. Put away, it stays away — across reloads, in this
 * browser — until a scan leaves something different unread. The Missing
 * count on the Settings page keeps saying how many policies weren't read.
 *
 * Put away, it folds shut before it is taken out — its height and the
 * space under it go together, so what is below slides up instead of
 * jumping. That is why the space under the card belongs to the card.
 */
const DISMISS_MS = 200;

function NotReadCard({ tenant, unreadable = [], notScanned = {} }: { tenant: string; unreadable?: string[]; notScanned?: SyncControlProps["notScanned"] }) {
  const list = notReadList(unreadable, notScanned);
  const mark = tenant + "\n" + list;
  const [dismissed, setDismissed] = useState(dismissedNotRead);
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    if (!closing) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => {
      setDismissed(mark);
      setClosing(false);
    }, reduced ? 0 : DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [closing, mark]);
  if (!list || dismissed === mark) return null;
  return (
    <div className={"grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none " + (closing ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr]")}>
    <div className="min-h-0 overflow-hidden">
    <div role="note" className="relative mb-3 rounded-md bg-teal-950/40 px-2.5 py-2 text-xs ring-1 ring-inset ring-teal-800">
      <div className="flex items-center gap-1.5 pr-5 font-medium text-amber-300">
        <Info weight="bold" className="h-3.5 w-3.5 shrink-0" />
        Not read
      </div>
      <p className="mt-1 leading-relaxed text-teal-100">{list.charAt(0).toUpperCase() + list.slice(1)}</p>
      <button
        type="button"
        aria-label="Dismiss"
        title="Dismiss"
        onClick={() => {
          try {
            window.localStorage.setItem(DISMISSED_KEY, mark);
          } catch {
            // Without storage it is put away until the page is loaded again.
          }
          setClosing(true);
        }}
        className="absolute right-1 top-1 rounded p-1 text-teal-300 hover:bg-teal-800 hover:text-teal-50 focus:outline-none focus-visible:ring-1 focus-visible:ring-teal-300"
      >
        <X weight="bold" className="h-3 w-3" />
      </button>
    </div>
    </div>
    </div>
  );
}

function SyncControl({ syncing, syncedAgo, onSync, compact = false, statusVisible = true, canSync = true, unreadable = [], notScanned = {}, beside }: SyncControlProps) {
  const dot = syncing ? "animate-pulse bg-teal-300" : syncedAgo >= 60 ? "bg-amber-400" : "bg-teal-400";
  const disabled = syncing || !canSync;
  const deniedTitle = "Sign in to scan the tenant.";
  const notRead = notReadList(unreadable, notScanned);

  if (compact) {
    return (
      <button
        onClick={onSync}
        disabled={disabled}
        aria-label={syncing ? "Syncing" : "Sync tenant"}
        title={!canSync ? deniedTitle : syncing ? "Reading tenant…" : "Synced " + sinceLabel(syncedAgo) + (notRead ? ". Not read: " + notRead : "")}
        className="relative rounded-md p-1.5 text-teal-100 hover:bg-teal-800 focus:outline-none focus-visible:ring-1 focus-visible:ring-teal-300 disabled:text-teal-400"
      >
        <ArrowsClockwise weight="bold" className={"h-4 w-4 " + (syncing ? "animate-spin" : "")} />
        <span className={"absolute right-0.5 top-0.5 h-2 w-2 rounded-full border-2 border-teal-900 " + dot} />
      </button>
    );
  }

  return (
    <div>
      <div className={"flex items-center gap-2 px-1 transition-opacity duration-200 " + (statusVisible ? "opacity-100" : "opacity-0")}>
        <span className={"h-1.5 w-1.5 shrink-0 rounded-full " + dot} />
        <span className="min-w-0 truncate text-xs text-teal-300">{syncing ? "Reading tenant…" : "Synced " + sinceLabel(syncedAgo)}</span>
      </div>
      <div className="mt-2 flex items-center gap-1.5">
        <button
          onClick={onSync}
          disabled={disabled}
          title={!canSync ? deniedTitle : undefined}
          className="flex h-7 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-teal-50 ring-1 ring-inset ring-teal-700 hover:bg-teal-800 focus:outline-none focus-visible:ring-1 focus-visible:ring-teal-300 disabled:text-teal-400"
        >
          <ArrowsClockwise weight="bold" className={"h-3.5 w-3.5 shrink-0 " + (syncing ? "animate-spin" : "")} />
          {syncing ? "Syncing" : "Sync now"}
        </button>
        {beside}
      </div>
    </div>
  );
}

export { SyncControl, NotReadCard };
