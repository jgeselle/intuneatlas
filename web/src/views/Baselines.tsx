import { useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { FolderOpen, PencilSimple, Plus, Trash } from "@phosphor-icons/react";
import { PageSubtitle, Empty, dayLabel } from "../components/bits.js";
import { platformLabel } from "../lib/format.js";
import type { BaselinePack, Scope, Session, SettingIndexEntry } from "../types.js";
import { allows } from "../lib/permissions.js";

/** A baseline being added, with its files read — see AddPackInput in src/baselines/manage.ts. */
/** A baseline's name and, when all three are given, which release it is — see PATCH /api/baselines. */
export interface PackEdit {
  name: string;
  baseline?: string;
  version?: string;
  released?: string;
}

export interface NewBaseline {
  source: string;
  /** The baseline it is a release of, e.g. "windows". */
  baseline: string;
  version: string;
  /** YYYY-MM-DD. */
  released: string;
  name: string;
  files: Array<{ path: string; contentBase64: string }>;
}

interface Standing {
  meets: number;
  below: number;
  missing: number;
  unjudged: number;
}

const FIELD =
  "w-full rounded-md border border-stone-300 bg-surface px-2.5 py-1.5 text-sm placeholder-stone-400 focus:border-teal-600 focus:outline-none focus:ring-1 focus:ring-teal-600";
const BUTTON =
  "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium text-stone-600 ring-1 ring-inset ring-stone-300 hover:bg-stone-50 focus:outline-none focus-visible:ring-1 focus-visible:ring-teal-500 disabled:text-stone-300 disabled:ring-stone-200";
const PRIMARY =
  "inline-flex items-center gap-1.5 rounded-md bg-teal-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-teal-700 dark:hover:bg-teal-400 active:scale-[0.97] focus:outline-none focus-visible:ring-1 focus-visible:ring-teal-500 disabled:bg-stone-200 disabled:text-stone-400";

/** How the tenant stands against one baseline, counted from the checks each setting carries for it. */
function standing(settingIndex: SettingIndexEntry[], packPath: string): Standing {
  const counts = { meets: 0, below: 0, missing: 0, unjudged: 0 };
  for (const entry of settingIndex) {
    const check = (entry.checks ?? []).find((c) => c.pack === packPath);
    if (!check) continue;
    if (entry.state === "Missing") counts.missing++;
    else if (check.passed === true) counts.meets++;
    else if (check.passed === false) counts.below++;
    else counts.unjudged++;
  }
  return counts;
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    // A data URL is "data:<type>;base64,<payload>" — only the payload is the file.
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.readAsDataURL(file);
  });
}

/**
 * Picks a downloaded baseline's folder and uploads the files that make it
 * one: the exported policies (any .json, at any depth) and a baseline.yml
 * at the top, if there is one. Scripts, docs and everything else stay on
 * the user's disk — the server would only discard them.
 */
/** Today as YYYY-MM-DD, in the reader's own time zone — what a date field shows as today. */
function today(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function AddBaseline({ packs, onAdd }: { packs: BaselinePack[]; onAdd: (input: NewBaseline) => Promise<boolean> }) {
  const [source, setSource] = useState("");
  const [baseline, setBaseline] = useState("");
  const [version, setVersion] = useState("");
  const [released, setReleased] = useState(today);
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<{ folder: string; files: Array<{ file: File; path: string }>; skipped: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  function onPick(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []).map((file) => {
      // "ChosenFolder/sub/x.json" -> "sub/x.json": the chosen folder itself is the pack.
      const path = (file.webkitRelativePath || file.name).split("/").slice(file.webkitRelativePath ? 1 : 0).join("/");
      return { file, path };
    });
    const kept = files.filter(({ path }) => /\.json$/i.test(path) || path === "baseline.yml");
    const folder = files[0]?.file.webkitRelativePath?.split("/")[0] ?? "";
    setPicked({ folder, files: kept, skipped: files.length - kept.length });
  }

  // The baselines already under this source, offered as you type: a new release of one of them joins its line.
  const sourceFolder = source.trim().toLowerCase().replace(/\s+/g, "-");
  const known = Array.from(new Set(packs.filter((p) => p.release && p.path.split("/")[0] === sourceFolder).map((p) => p.release!.baseline)));

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!picked) return;
    setBusy(true);
    try {
      const files = await Promise.all(picked.files.map(async ({ file, path }) => ({ path, contentBase64: await readAsBase64(file) })));
      const added = await onAdd({ source, baseline, version, released, name, files });
      if (added) {
        setSource("");
        setBaseline("");
        setVersion("");
        setReleased(today());
        setName("");
        setPicked(null);
        if (inputRef.current) inputRef.current.value = "";
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="rounded-lg border border-stone-200 bg-surface p-4">
      <h2 className="text-sm font-semibold">Add a baseline</h2>
      <p className="mt-1 text-xs leading-relaxed text-stone-500">
        A folder of Settings Catalog policies exported from Intune as JSON. Other files in the folder are ignored.
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-3">
        {/* webkitdirectory isn't a prop React knows; set as an attribute it picks a whole folder in every current browser. */}
        <input ref={inputRef} type="file" multiple {...{ webkitdirectory: "", directory: "" }} onChange={onPick} className="hidden" id="baseline-folder" />
        <label htmlFor="baseline-folder" className={BUTTON + " cursor-pointer"}>
          <FolderOpen className="h-3.5 w-3.5" />
          Choose folder
        </label>
        {picked && (
          <span className="text-xs text-stone-600">
            {picked.folder ? <span className="font-medium">{picked.folder}</span> : null}
            {picked.folder ? " · " : ""}
            {picked.files.length} JSON {picked.files.length === 1 ? "file" : "files"}
            {picked.skipped > 0 ? " · " + picked.skipped + " other files ignored" : ""}
          </span>
        )}
      </div>

      <div className="mt-3 grid gap-3 sm:grid-cols-4">
        <label className="block">
          <span className="text-xs font-medium text-stone-500">Source</span>
          <input value={source} onChange={(e) => setSource(e.target.value)} placeholder="OIB" className={FIELD + " mt-1"} />
        </label>
        <label className="block">
          <span className="text-xs font-medium text-stone-500">Baseline</span>
          <input value={baseline} onChange={(e) => setBaseline(e.target.value)} placeholder="Windows" list="known-baselines" className={FIELD + " mt-1"} />
          <datalist id="known-baselines">
            {known.map((b) => (
              <option key={b} value={b} />
            ))}
          </datalist>
        </label>
        <label className="block">
          <span className="text-xs font-medium text-stone-500">Version</span>
          <input value={version} onChange={(e) => setVersion(e.target.value)} placeholder="4.0.1" className={FIELD + " mt-1"} />
        </label>
        <label className="block">
          <span className="text-xs font-medium text-stone-500">Released</span>
          <input type="date" value={released} onChange={(e) => setReleased(e.target.value)} className={FIELD + " mt-1"} />
        </label>
        <label className="block sm:col-span-4">
          <span className="text-xs font-medium text-stone-500">Display name (optional)</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder={[source, baseline, version].map((part) => part.trim()).filter(Boolean).join(" ") || "OIB Windows 4.0.1"} className={FIELD + " mt-1"} />
        </label>
      </div>

      <button
        type="submit"
        disabled={busy || !picked || picked.files.length === 0 || !source.trim() || !baseline.trim() || !version.trim() || !released}
        className={PRIMARY + " mt-3"}
      >
        <Plus className="h-3.5 w-3.5" />
        {busy ? "Adding" : "Add baseline"}
      </button>
    </form>
  );
}

interface PackCardProps {
  pack: BaselinePack;
  active: boolean;
  counts: Standing;
  canManage: boolean;
  onToggle: (pack: BaselinePack) => void;
  /** The baselines already known under this pack's source, to pick from. */
  knownBaselines: string[];
  onEdit: (pack: string, edit: PackEdit) => Promise<boolean>;
  onRemove: (pack: string) => Promise<boolean>;
}

function PackCard({ pack, active, counts, canManage, knownBaselines, onToggle, onEdit, onRemove }: PackCardProps) {
  const [editing, setEditing] = useState(false);
  const blank = () => ({ name: pack.name, baseline: pack.release?.baseline ?? "", version: pack.release?.version ?? "", released: pack.release?.released ?? "" });
  const [draft, setDraft] = useState(blank);
  const [confirming, setConfirming] = useState(false);
  const manageable = canManage && pack.editable;
  const releaseParts = [draft.baseline, draft.version, draft.released].filter((part) => part.trim()).length;

  async function save(e: FormEvent) {
    e.preventDefault();
    const edit: PackEdit = { name: draft.name.trim(), ...(releaseParts ? { baseline: draft.baseline.trim(), version: draft.version.trim(), released: draft.released } : {}) };
    if (await onEdit(pack.path, edit)) setEditing(false);
  }

  return (
    <li className="animate-rise-in rounded-lg border border-stone-200 bg-surface p-4">
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          checked={active}
          onChange={() => onToggle(pack)}
          aria-label={(active ? "Deactivate " : "Activate ") + pack.name}
          className="mt-1 h-4 w-4 shrink-0 accent-teal-700"
        />
        <div className="min-w-0 flex-1">
          {editing ? (
            <form onSubmit={save} className="grid gap-3 sm:grid-cols-3">
              <label className="block sm:col-span-3">
                <span className="text-xs font-medium text-stone-500">Name</span>
                <input autoFocus value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} className={FIELD + " mt-1"} />
              </label>
              <label className="block">
                <span className="text-xs font-medium text-stone-500">Baseline</span>
                <input value={draft.baseline} onChange={(e) => setDraft({ ...draft, baseline: e.target.value })} placeholder="Windows" list={"known-" + pack.path} className={FIELD + " mt-1"} />
                <datalist id={"known-" + pack.path}>
                  {knownBaselines.map((b) => (
                    <option key={b} value={b} />
                  ))}
                </datalist>
              </label>
              <label className="block">
                <span className="text-xs font-medium text-stone-500">Version</span>
                <input value={draft.version} onChange={(e) => setDraft({ ...draft, version: e.target.value })} placeholder="4.0.1" className={FIELD + " mt-1"} />
              </label>
              <label className="block">
                <span className="text-xs font-medium text-stone-500">Released</span>
                <input type="date" value={draft.released} onChange={(e) => setDraft({ ...draft, released: e.target.value })} className={FIELD + " mt-1"} />
              </label>
              <div className="flex items-center gap-2 sm:col-span-3">
                <button type="submit" disabled={!draft.name.trim() || (releaseParts > 0 && releaseParts < 3)} className={PRIMARY}>
                  Save
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDraft(blank());
                    setEditing(false);
                  }}
                  className={BUTTON}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <h3 className="text-sm font-medium leading-snug">{pack.name}</h3>
          )}
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-stone-500">
            <code className="font-mono text-stone-600">{pack.path}</code>
            {pack.release && (
              <>
                <span>·</span>
                <span>
                  Version <span className="tabular-nums">{pack.release.version}</span>, released{" "}
                  <time dateTime={pack.release.released}>{dayLabel(pack.release.released)}</time>
                </span>
              </>
            )}
            <span>·</span>
            <span className="tabular-nums">
              {pack.policyCount} {pack.policyCount === 1 ? "policy" : "policies"}
            </span>
            <span>·</span>
            <span className="tabular-nums">{pack.ruleCount} settings</span>
            {pack.platforms.filter(Boolean).length > 0 && (
              <>
                <span>·</span>
                <span>{pack.platforms.filter(Boolean).map(platformLabel).join(", ")}</span>
              </>
            )}
          </div>

          {active ? (
            <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-2 text-xs">
              {(
                [
                ["Meets", counts.meets, "text-teal-700"],
                ["Below", counts.below, counts.below ? "text-amber-700" : "text-stone-700"],
                ["Missing", counts.missing, counts.missing ? "text-purple-700" : "text-stone-700"],
                ["Not judged", counts.unjudged, "text-stone-700"],
                ] as Array<[string, number, string]>
              ).map(([label, value, tone]) => (
                <div key={label}>
                  <dt className="text-stone-500">{label}</dt>
                  <dd className={"mt-0.5 font-heading text-lg font-semibold tabular-nums leading-none " + tone}>{value}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="mt-3 text-xs text-stone-400">Not active</p>
          )}
        </div>

        {manageable && !editing && (
          <div className="flex shrink-0 items-center gap-2">
            {confirming ? (
              <>
                <span className="text-xs text-stone-600">Remove its files?</span>
                <button
                  onClick={async () => {
                    await onRemove(pack.path);
                    setConfirming(false);
                  }}
                  className="inline-flex items-center rounded-md bg-red-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-600 dark:bg-red-600 dark:hover:bg-red-500 focus:outline-none focus-visible:ring-1 focus-visible:ring-red-500"
                >
                  Remove
                </button>
                <button onClick={() => setConfirming(false)} className={BUTTON}>
                  Cancel
                </button>
              </>
            ) : (
              <>
                <button onClick={() => setEditing(true)} className={BUTTON}>
                  <PencilSimple className="h-3.5 w-3.5" />
                  Edit
                </button>
                <button onClick={() => setConfirming(true)} className={BUTTON}>
                  <Trash className="h-3.5 w-3.5" />
                  Remove
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

/**
 * Every baseline the app can see: what it's made of, whether it's active
 * for this viewer, how the tenant stands against it, and — for an Admin,
 * for baselines in the user's own folder — adding, editing and removing.
 */
interface BaselinesProps {
  packs: BaselinePack[];
  /** The paths of the active packs, or null for all of them. */
  activePacks: string[] | null;
  settingIndex: SettingIndexEntry[];
  folder?: string;
  viewer: Session | null;
  onUpdateSelection: (packs: string[] | null) => void;
  /** Absent where the baselines aren't the app's to manage. */
  onAdd?: (input: NewBaseline) => Promise<boolean>;
  onEdit: (pack: string, edit: PackEdit) => Promise<boolean>;
  onRemove: (pack: string) => Promise<boolean>;
  scope?: Scope;
}

function Baselines({ packs, activePacks, settingIndex, folder, viewer, onUpdateSelection, onAdd, onEdit, onRemove, scope }: BaselinesProps) {
  const canManage = allows(viewer, "manageBaselines") && Boolean(onAdd);
  const isActive = (pack: BaselinePack) => activePacks === null || activePacks.includes(pack.path);
  // A baseline added since the last sync can expect settings the scan never looked up — they show by their raw id until it does.
  const unnamed = settingIndex.filter((e) => e.state === "Missing" && e.name === e.definitionId).length;

  function toggle(pack: BaselinePack) {
    const next = packs.filter((p) => (p.path === pack.path ? !isActive(pack) : isActive(p))).map((p) => p.path);
    onUpdateSelection(next.length === packs.length ? null : next);
  }

  return (
    <div className="space-y-5">
      <header>
        <h1 className="text-xl font-semibold">Baselines</h1>
        <PageSubtitle scope={scope}>
          {folder && (
            <>
              Stored in <code className="font-mono text-xs text-stone-600">{folder}</code>
            </>
          )}
        </PageSubtitle>
      </header>

      {canManage && onAdd && <AddBaseline packs={packs} onAdd={onAdd} />}

      {unnamed > 0 && (
        <p className="rounded-md border border-stone-200 bg-stone-50 p-3 text-xs leading-relaxed text-stone-600">
          {unnamed} missing {unnamed === 1 ? "setting is" : "settings are"} shown by ID. Sync the tenant to load their names.
        </p>
      )}

      {packs.length === 0 ? (
        <Empty>No baselines</Empty>
      ) : (
        <ul className="space-y-3">
          {packs.map((pack) => (
            <PackCard
              key={pack.path}
              pack={pack}
              active={isActive(pack)}
              counts={standing(settingIndex, pack.path)}
              canManage={canManage}
              onToggle={toggle}
              knownBaselines={Array.from(new Set(packs.filter((p) => p.release && p.path.split("/")[0] === pack.path.split("/")[0]).map((p) => p.release!.baseline)))}
              onEdit={onEdit}
              onRemove={onRemove}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

export { Baselines };
