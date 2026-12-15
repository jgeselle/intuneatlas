import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { GearSix } from "@phosphor-icons/react";
import { Segmented } from "./bits.js";

/** As the server's ALL_SCANS (src/storage/retention.ts): no scan is ever removed. */
const ALL_SCANS = 0;
const CHOICES = [5, 10, 30, ALL_SCANS];
const labelOf = (kept: number) => (kept === ALL_SCANS ? "All" : String(kept));

interface ScanSettingsProps {
  /** How many of the tenant's scans are kept in full; 0 for all. */
  scansKept: number;
  /** Saves the number; resolves to whether it was saved. */
  onChange: (kept: number) => Promise<boolean>;
  /** Beside "Sync now" in the sidebar footer: the panel opens upward, out over the page. */
  up?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * The square button beside "Sync now", and the small panel it opens: the
 * app's own settings for the tenant. There is one — how many scans are
 * kept in full. Shown to admins only; it applies to everyone.
 */
function ScanSettings({ scansKept, onChange, up = false, onOpenChange }: ScanSettingsProps) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [place, setPlace] = useState<CSSProperties | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  // A number set by hand that isn't one of the choices is still shown as what is chosen.
  const choices = CHOICES.includes(scansKept) ? CHOICES : [...CHOICES, scansKept].sort((a, b) => (a === ALL_SCANS ? 1 : b === ALL_SCANS ? -1 : a - b));

  useEffect(() => {
    onOpenChange?.(open);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // In the sidebar footer the panel is wider than the sidebar, which would clip it — so it's put in
  // the page and lined up from there: from the sidebar's left edge, just above this button.
  useLayoutEffect(() => {
    if (!open || !up) return;
    const measure = () => {
      const button = trigger.current?.getBoundingClientRect();
      const aside = trigger.current?.closest("aside")?.getBoundingClientRect();
      if (button) setPlace({ bottom: window.innerHeight - button.top + 8, left: (aside?.left ?? 0) + 12 });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open, up]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // Shown as chosen at once, so the switch moves with the click; put back if it couldn't be saved.
  const [pending, setPending] = useState<number | null>(null);
  const shown = pending ?? scansKept;
  async function choose(kept: number) {
    if (kept === scansKept || saving) return;
    setSaving(true);
    setPending(kept);
    await onChange(kept);
    setPending(null);
    setSaving(false);
  }

  return (
    <div className="relative shrink-0">
      <button
        ref={trigger}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-label="Settings"
        aria-haspopup="true"
        aria-expanded={open}
        title="Settings"
        className={
          "flex items-center justify-center rounded-md text-teal-50 hover:bg-teal-800 focus:outline-none focus-visible:ring-1 focus-visible:ring-teal-300 " +
          // Beside "Sync now" it is that button's height and outline; in the top bar, an icon like its neighbours.
          (up ? "h-7 w-7 ring-1 ring-inset ring-teal-700" : "p-1.5 text-teal-100")
        }
      >
        <GearSix weight="bold" className={up ? "h-3.5 w-3.5" : "h-4 w-4"} />
      </button>

      {portalIf(
        up,
        <>
          {/* Over the sidebar too when the panel is out in the page: a click anywhere but the panel closes it. */}
      {open && <div className={"fixed inset-0 " + (up ? "z-40" : "z-30")} onClick={() => setOpen(false)} />}
          <div
            role="group"
            aria-label="Settings"
            aria-hidden={!open}
            style={up ? (place ?? { bottom: 0, left: 0 }) : undefined}
            className={
              (up ? "z-50 " : "z-40 ") +
          "w-[min(18rem,calc(100vw-1.5rem))] rounded-lg border border-stone-200 bg-surface p-3 text-xs text-stone-900 shadow-xl transition duration-150 ease-out " +
              (up ? "fixed origin-bottom-left " : "absolute right-0 mt-2 origin-top-right ") +
              (open ? "translate-y-0 scale-100 opacity-100" : "pointer-events-none scale-95 opacity-0 " + (up ? "translate-y-1.5" : "-translate-y-1.5"))
            }
          >
            <div className="text-stone-500">Scans kept</div>
            <div className="mt-1.5">
              <Segmented label="Scans kept" options={choices.map((kept) => ({ value: kept, label: labelOf(kept) }))} value={shown} onChange={choose} disabled={saving} />
            </div>
            {/* Two lines whichever is chosen, so the panel keeps its height. */}
            <p className="mt-2 min-h-8 text-balance leading-4 text-stone-500">
              {shown === ALL_SCANS ? "No snapshots are deleted." : "Older snapshots are deleted at the next scan."} Change history is retained.
            </p>
          </div>
        </>,
      )}
    </div>
  );
}

/** In the page, out of the sidebar's clipping, where `inPage` — in place otherwise. */
function portalIf(inPage: boolean, children: ReactNode) {
  return inPage ? createPortal(children, document.body) : children;
}

export { ScanSettings };
