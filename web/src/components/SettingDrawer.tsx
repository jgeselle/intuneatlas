import { filterNote } from "../../../src/scan/filters.js";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { WarningCircle, CheckCircle, MinusCircle } from "@phosphor-icons/react";
import { DrawerShell } from "./DrawerShell.js";
import { RemindersSection, type ReminderInput } from "./Reminders.js";
import { RevertButton, Chip, SeverityChip, Differences, RefPath, NotesSection, HistoryList, BaselineReleaseList, DefinitionChangeList, ValueDisplay, Empty } from "./bits.js";
import { STATE_STYLE } from "../lib/styles.js";
import { platformLabel, refLabel, isComplianceSetting, isCustomOmaSetting, isAdminTemplateSetting, isProfilePropertySetting } from "../lib/format.js";
import { rangeLabel } from "../lib/schema.js";
import { renderNode, nodeFromText, nodeFromPrevious, validateNode, normalizeNode, applyExpected } from "../lib/settingValue.js";
import { ValueEditor } from "./ValueEditor.js";
import { formatDate } from "../lib/reminders.js";
import type { BaselineCheck, BaselineReleaseChange, Change, NoticedDefinitionChange, GroupDirectory, HistoryEntry, Note, Reminder, Session, SettingIndexEntry, SettingIndexSource, SettingSchema, SettingValueNode } from "../types.js";
import { allows } from "../lib/permissions.js";

type Schemas = Record<string, SettingSchema> | undefined;

/** What staging a value sends, besides which setting and policy — see stageChange in App.tsx. */
export interface StageInput {
  ruleId: string;
  from: string;
  to: string;
  toStructured?: Change["toStructured"];
  reason: string;
  /** Staging into a policy that doesn't exist yet: the name to create it under. */
  newPolicyName?: string;
}


const SECTION_HEADING = "font-sans text-xs font-semibold uppercase tracking-wide text-stone-500";

/**
 * One baseline's position on this setting: which baseline (and which
 * policy inside it) expects what, whether the tenant's value meets it,
 * and — where the baseline's annotations say — how much it matters and
 * why. Shown for every baseline that covers the setting, passing ones
 * too. Several can coexist, and can disagree with each other.
 */
const COMPARE_SUFFIX: Record<NonNullable<BaselineCheck["compare"]> | "exact", string> = { exact: "", atMost: " or less", atLeast: " or more" };

interface BaselineCheckCardProps {
  check: BaselineCheck;
  canUse: boolean;
  isSelected: boolean;
  onUse: () => void;
  onStageNew?: () => void;
  newPolicyPending: boolean;
}

function BaselineCheckCard({ check, canUse, isSelected, onUse, onStageNew, newPolicyPending }: BaselineCheckCardProps) {
  const failed = check.passed === false;
  const Icon = check.passed === true ? CheckCircle : failed ? WarningCircle : MinusCircle;
  const iconTone = check.passed === true ? "text-teal-600" : failed ? "text-amber-500" : "text-stone-400";
  return (
    <li className="rounded-md border border-stone-200 p-3">
      <div className="flex items-start gap-2">
        <Icon className={"mt-0.5 h-4 w-4 shrink-0 " + iconTone} />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium leading-snug text-stone-800">{check.source}</div>
          {check.policyName && (
            <div className="mt-0.5 truncate text-xs text-stone-500" title={check.policyName}>
              {check.policyName}
            </div>
          )}
        </div>
        <SeverityChip severity={check.severity} className="shrink-0" />
      </div>

      <div className="mt-2.5">
        {failed && check.differences?.length ? (
          <Differences differences={check.differences} />
        ) : (
          <>
            <div className="flex items-center gap-2 text-xs">
              <span className="text-stone-500">Expects</span>
              {check.passed === true && <span className="text-teal-700">Satisfied</span>}
              {check.passed === null && <span className="text-stone-400">Not judged in this state</span>}
            </div>
            <div className="mt-1 rounded border border-stone-200 bg-stone-50 px-2 py-1 text-sm font-medium text-stone-700">
              <ValueDisplay value={check.expected + COMPARE_SUFFIX[check.compare ?? "exact"]} compact={check.expected.includes("\n")} />
            </div>
          </>
        )}
      </div>

      {Boolean(check.alternatives?.length) && (
        <div className="mt-2 text-xs text-stone-500">
          Also accepted by this baseline: {check.alternatives!.map((a) => a.replace(/\n/g, ", ")).join(" · ")}
        </div>
      )}
      {check.why && <p className="mt-2 text-xs leading-relaxed text-stone-600">{check.why}</p>}
      {check.reference && <p className="mt-1 text-xs text-stone-400">{check.reference}</p>}

      {failed && (canUse || onStageNew) && (
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
          {canUse && (
            <button
              type="button"
              onClick={onUse}
              disabled={isSelected}
              className="text-xs font-medium text-teal-700 hover:underline focus:outline-none disabled:cursor-default disabled:text-teal-800 disabled:no-underline"
            >
              {isSelected ? "Filled in above" : "Use this value"}
            </button>
          )}
          {/* Puts a new policy, holding this baseline's value, among the policies above — named, reasoned and staged there. */}
          {onStageNew && (
            <button
              type="button"
              onClick={onStageNew}
              disabled={newPolicyPending}
              className="text-xs font-medium text-teal-700 hover:underline focus:outline-none disabled:cursor-default disabled:text-teal-800 disabled:no-underline"
            >
              {newPolicyPending ? "Added above" : "Stage to new policy"}
            </button>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * One policy's value of this setting — the same card whether one policy
 * sets it or five, whether they agree or not, and whether the policy
 * exists yet: its name, who it's assigned to (or that it is a new policy),
 * and its value, edited right where it's shown (see ValueEditor for the
 * controls). There is no separate "current value" or "change it" block:
 * what the setting is set to is what its policies say, so that's where
 * it's read and changed.
 *
 * Editing doesn't touch the tenant; it reveals the reason field and a
 * "Stage change" button. Once something is staged the card keeps showing
 * the editor — now on the staged value, which can be edited and staged
 * again — with what the tenant actually has noted underneath and a link
 * to revert.
 *
 * A new policy starts the same way, one step earlier: a card with a name
 * field (`nameField`) holding the value it was created with, not staged
 * until "Stage change" is clicked here like on any other card.
 *
 * `draft` is the value being edited as a node, or null when this value
 * can't be edited at all (several lines of text with no structure behind
 * them — a legacy profile, or a scan stored before structure was kept).
 * `settled` is the text the draft counts as unchanged against: the
 * tenant's value, or the staged one while there is a staged change.
 */
/** A staged change that takes the setting out of the policy instead of changing its value. */
const isRemoval = (change: Change | undefined) => change?.toStructured?.kind === "removed";

interface PolicyValueCardProps {
  /** The rules of the assignment filters named in the subtitle — what decides which devices the policy reaches there. */
  filterRules?: Array<{ name: string; rule: string }>;
  title?: string;
  nameField?: { value: string; onChange: (value: string) => void };
  subtitle: ReactNode;
  isNew?: boolean;
  alert?: boolean;
  settled: string;
  tenantValue?: string;
  schemas: Schemas;
  canStage: boolean;
  change?: Change;
  canRevert?: boolean;
  draft: SettingValueNode | null;
  setDraft: (node: SettingValueNode) => void;
  onReset: () => void;
  onStage: (node: SettingValueNode, reason: string) => void;
  onRevert?: (change: Change) => void;
  onStageRemoval?: (reason: string) => void;
}

function PolicyValueCard({ title, nameField, subtitle, filterRules = [], isNew = false, alert = false, settled, tenantValue, schemas, canStage, change, canRevert, draft, setDraft, onReset, onStage, onRevert, onStageRemoval }: PolicyValueCardProps) {
  const [reason, setReason] = useState(change?.reason ?? "");
  // Asked for, not yet staged: the card shows what staging it will do in place of the editor.
  const [removing, setRemoving] = useState(false);
  const removal = isRemoval(change);
  // A staged removal has no value to edit; revert it to get the editor back.
  const editable = canStage && draft !== null && !removal;
  // A policy that isn't staged yet (it has a name field instead of a name) is unsaved by definition.
  const dirty = editable && (Boolean(nameField) || renderNode(draft) !== settled);
  const error = dirty ? (nameField && !nameField.value.trim() ? "Give the policy a name." : validateNode(draft, schemas)) : null;
  const cardRef = useRef<HTMLLIElement>(null);
  // A card that has just been added by a link further down the panel is brought into view.
  useEffect(() => {
    if (nameField) cardRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, []);
  const rootSchema = draft ? schemas?.[draft.definitionId] : undefined;
  const range = draft?.kind === "simple" && rootSchema?.valueType === "integer" ? rangeLabel(rootSchema) : null;

  return (
    <li
      ref={cardRef}
      className={
        "rounded-md border p-3 " +
        // Dashed: nothing in the tenant sets this yet.
        (isNew ? "animate-rise-in border-dashed border-teal-300 bg-teal-50" : alert ? "border-red-200 bg-red-50" : "border-stone-200")
      }
    >
      {nameField ? (
        <input
          type="text"
          value={nameField.value}
          onChange={(e) => nameField.onChange(e.target.value)}
          aria-label="New policy name"
          placeholder="New policy name"
          className="w-full rounded-md border border-stone-300 bg-surface px-2.5 py-1.5 text-xs font-medium text-stone-700 placeholder-stone-400 focus:border-teal-600 focus:outline-none focus:ring-1 focus:ring-teal-600"
        />
      ) : (
        <div className={"truncate text-xs font-medium " + (alert ? "text-red-900" : "text-stone-700")} title={title}>
          {title}
        </div>
      )}
      <div className={(nameField ? "mt-1 " : "mt-0.5 ") + "break-words text-xs " + (isNew ? "text-teal-700" : "text-stone-500")}>{subtitle}</div>
      {filterRules.map((filter) => (
        <div key={filter.name} className="mt-0.5 break-words text-xs text-stone-500">
          {filter.name}: <span className="font-mono text-[11px]">{filter.rule}</span>
        </div>
      ))}

      <div className="mt-2">
        {editable && removing ? (
          <div>
            <p className="text-sm font-medium text-stone-700">Not configured</p>
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Reason (optional)"
              className="mt-2.5 w-full rounded-md border border-stone-300 bg-surface px-2.5 py-1.5 text-xs placeholder-stone-400 focus:border-teal-600 focus:outline-none focus:ring-1 focus:ring-teal-600"
            />
            <div className="mt-2 flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  onStageRemoval?.(reason);
                  setRemoving(false);
                }}
                className="rounded-md bg-teal-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-teal-700 dark:hover:bg-teal-400 active:scale-[0.97] focus:outline-none focus-visible:ring-1 focus-visible:ring-teal-500"
              >
                Stage removal
              </button>
              <button
                type="button"
                onClick={() => setRemoving(false)}
                className="rounded-md px-2.5 py-1.5 text-xs font-medium text-stone-600 hover:bg-stone-100 focus:outline-none focus-visible:ring-1 focus-visible:ring-teal-500"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : editable ? (
          <>
            <ValueEditor node={draft!} schemas={schemas} onChange={setDraft} />
            {error ? (
              <p className="mt-1.5 text-xs text-red-700">{error}</p>
            ) : range ? (
              <p className="mt-1 text-xs text-stone-500">Allowed: {range}</p>
            ) : null}
            {dirty && (
              <div className="mt-2.5">
                <input
                  type="text"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Reason (optional)"
                  className="w-full rounded-md border border-stone-300 bg-surface px-2.5 py-1.5 text-xs placeholder-stone-400 focus:border-teal-600 focus:outline-none focus:ring-1 focus:ring-teal-600"
                />
                <div className="mt-2 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onStage(draft!, reason)}
                    disabled={Boolean(error)}
                    className="rounded-md bg-teal-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-teal-700 dark:hover:bg-teal-400 active:scale-[0.97] focus:outline-none focus-visible:ring-1 focus-visible:ring-teal-500 disabled:bg-stone-200 disabled:text-stone-400"
                  >
                    {change ? "Update staged change" : "Stage change"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onReset();
                      setReason(change?.reason ?? "");
                    }}
                    className="rounded-md px-2.5 py-1.5 text-xs font-medium text-stone-600 hover:bg-stone-100 focus:outline-none focus-visible:ring-1 focus-visible:ring-teal-500"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
            {/* Taking the setting out of this policy altogether — offered while nothing else is being edited or staged here. */}
            {onStageRemoval && !dirty && !change && (
              <button
                type="button"
                onClick={() => setRemoving(true)}
                className="mt-2 text-xs font-medium text-stone-500 hover:text-stone-800 hover:underline focus:outline-none focus-visible:underline"
              >
                Remove from this policy
              </button>
            )}
          </>
        ) : (
          <div className={"text-sm font-medium " + (alert ? "text-red-900" : "")}>
            <ValueDisplay value={settled} compact={settled.includes("\n")} />
          </div>
        )}
      </div>

      {change && (
        <div className="mt-2.5 border-t border-stone-200/70 pt-2.5">
          <div className="flex items-center gap-2 text-xs text-stone-500">
            <Chip className={change.ready ? "bg-teal-50 text-teal-700 ring-teal-200" : "bg-amber-50 text-amber-800 ring-amber-200"}>
              {change.ready ? "Staged · ready" : "Staged · needs review"}
            </Chip>
            {change.stagedByName && <span className="truncate">{change.stagedByName}</span>}
            {canRevert && onRevert && <RevertButton compact onRevert={() => onRevert(change)} className="ml-auto shrink-0" />}
          </div>
          {/* What the tenant has while the staged value sits in the editor above — for a new policy, there is nothing to note. */}
          {tenantValue !== undefined && (
            <p className="mt-1.5 break-words text-xs text-stone-500">
              In the tenant: <span className="text-stone-700">{clipLine(tenantValue)}</span>
            </p>
          )}
          {change.reason && <p className="mt-1.5 text-xs leading-relaxed text-stone-600">{change.reason}</p>}
        </div>
      )}
    </li>
  );
}

/**
 * Who a policy is assigned to, in words: "All devices", group names, and
 * what it excludes. Group names come from the scan when it could read
 * them; otherwise the group's id stands in. A scan stored before targets
 * were kept only knows assigned-or-not.
 */
/** A policy the last scan didn't see — it's outside the scanner's scope tags — says when it was last seen. */
function withLastSeen(label: string, seenAt: string | undefined, scannedAt: string): string {
  return seenAt && seenAt < scannedAt ? `${label} · Last seen ${formatDate(seenAt.slice(0, 10))}` : label;
}

function targetsLabel(source: SettingIndexSource, groups: GroupDirectory | undefined): string {
  if (!source.targets) return source.deployed ? "Assigned" : "Not assigned";
  const name = (t: NonNullable<SettingIndexSource["targets"]>[number]) => (t.kind === "allDevices" ? "All devices" : t.kind === "allLicensedUsers" ? "All users" : (groups?.names?.[t.groupId] ?? t.groupId)) + filterNote(t, groups?.filters);
  const included = source.targets.filter((t) => t.kind !== "group" || !t.excluded).map(name);
  const excluded = source.targets.filter((t) => t.kind === "group" && t.excluded).map(name);
  if (included.length === 0) return "Not assigned";
  return included.join(", ") + (excluded.length ? " · except " + excluded.join(", ") : "");
}

/** The filters a policy's assignments use, each once, with its rule — for the ones whose rule the scan read. */
function filterRulesOf(source: SettingIndexSource, groups: GroupDirectory | undefined): Array<{ name: string; rule: string }> {
  const ids = [...new Set((source.targets ?? []).flatMap((t) => (t.filter ? [t.filter.id] : [])))];
  return ids.flatMap((id) => {
    const filter = groups?.filters?.[id];
    return filter?.rule ? [{ name: filter.name, rule: filter.rule }] : [];
  });
}

/** A value on one line, short enough to sit in a sentence. */
function clipLine(value: string): string {
  const line = String(value).replace(/\n/g, ", ");
  return line.length > 140 ? line.slice(0, 140) + "…" : line;
}

/** The value a staged change holds, as something the editor can open: its structure if it has one, else its text as one field. */
function stagedDraft(change: Change): SettingValueNode | null {
  return change.toStructured && change.toStructured.kind !== "removed" ? change.toStructured : nodeFromText(change.to);
}

/**
 * The setting as staged into a policy that doesn't exist yet. It is a
 * policy card like the others — the value stays editable, and staging
 * again under the same name updates it — only dashed, since nothing in
 * the tenant sets it yet.
 */
interface NewPolicyCardProps {
  change: Change;
  schemas: Schemas;
  canStage: boolean;
  canRevert: boolean;
  onStageNew?: (input: StageInput) => void;
  onRevert: (change: Change) => void;
}

function NewPolicyCard({ change, schemas, canStage, canRevert, onStageNew, onRevert }: NewPolicyCardProps) {
  const [draft, setDraft] = useState(() => stagedDraft(change));
  return (
    <PolicyValueCard
      title={change.policyName}
      subtitle="New policy"
      isNew
      settled={change.to}
      schemas={schemas}
      canStage={canStage}
      change={change}
      canRevert={canRevert}
      draft={draft}
      setDraft={setDraft}
      onReset={() => setDraft(stagedDraft(change))}
      onStage={(node, reason) => {
        const normalized = normalizeNode(node, schemas);
        onStageNew?.({
          newPolicyName: change.policyName,
          to: renderNode(normalized),
          ...(change.toStructured ? { toStructured: normalized } : {}),
          from: change.from,
          reason,
          ruleId: change.ruleId,
        });
      }}
      onRevert={onRevert}
    />
  );
}

/**
 * A new policy that has been put among the policies but not staged yet:
 * named, adjusted, given a reason and staged right here. "Cancel" takes
 * it away again.
 */
/** A new policy added from a baseline card, not staged yet. */
interface PendingNew {
  id: string;
  policyName: string;
  node: SettingValueNode;
  from: string;
  ruleId: string;
}

interface PendingNewPolicyCardProps {
  pending: PendingNew;
  schemas: Schemas;
  onStageNew?: (input: StageInput) => void;
  onDiscard: () => void;
}

function PendingNewPolicyCard({ pending, schemas, onStageNew, onDiscard }: PendingNewPolicyCardProps) {
  const [name, setName] = useState(pending.policyName);
  const [draft, setDraft] = useState<SettingValueNode | null>(pending.node);
  return (
    <PolicyValueCard
      nameField={{ value: name, onChange: setName }}
      subtitle="New policy · not staged yet"
      isNew
      settled=""
      schemas={schemas}
      canStage
      draft={draft}
      setDraft={setDraft}
      onReset={onDiscard}
      onStage={(node, reason) => {
        const normalized = normalizeNode(node, schemas);
        onStageNew?.({ newPolicyName: name.trim(), to: renderNode(normalized), toStructured: normalized, from: pending.from, reason, ruleId: pending.ruleId });
        onDiscard();
      }}
    />
  );
}

/** The node a policy card starts editing from: the scanned structure, or the plain text as one field. */
function initialDraft(source: SettingIndexSource): SettingValueNode | null {
  return source.structured ?? nodeFromText(source.value);
}

/**
 * Reads top to bottom as: what the setting is (name, state, reference
 * path, all in the header) -> which policies set it, each with its value
 * editable in place -> what the baselines expect -> notes. The sections are the same for every setting; only what's inside
 * them differs. The state itself is the chip in the header — nothing
 * here restates it in a sentence.
 */
interface SettingDrawerProps {
  entry: SettingIndexEntry;
  /** What baselines' releases changed about it, newest first — it comes with the report. */
  releases?: BaselineReleaseChange[];
  /** What Microsoft changed about its definition, newest first — it comes with the report. */
  definitionChanges?: NoticedDefinitionChange[];
  notes: Note[];
  reminders?: Reminder[];
  onAddReminder?: (input: ReminderInput) => Promise<boolean>;
  onCompleteReminder: (id: number) => void;
  onSnoozeReminder: (id: number) => void;
  onDeleteReminder: (id: number) => void;
  onAddNote: (text: string) => void;
  onDeleteNote: (id: number) => void;
  onClose: () => void;
  /** The changes staged for this setting, in any policy. */
  changes: Change[];
  groups?: GroupDirectory;
  onStage: (source: SettingIndexSource, input: StageInput) => void;
  onStageNew?: (input: StageInput) => void;
  onRevert: (change: Change) => void;
  viewer: Session | null;
  scannedAt: string;
  /** When each policy was last seen: older than the scan for one a scan by someone with a narrower scope kept as it was. */
  policiesSeen?: Record<string, { seenAt: string }>;
}

function SettingDrawer({ entry, releases = [], definitionChanges = [], notes, reminders = [], onAddReminder, onCompleteReminder, onSnoozeReminder, onDeleteReminder, onAddNote, onDeleteNote, onClose, changes, groups, onStage, onStageNew, onRevert, viewer, scannedAt, policiesSeen }: SettingDrawerProps) {
  // What scans have seen change in this setting — asked for when it is opened, and again after a new
  // scan. A setting no policy has any more (Missing) is asked for under the key it had while one did:
  // its history is how it came to be missing. With nothing recorded, a Missing setting shows no section.
  const [history, setHistory] = useState<HistoryEntry[] | undefined>(undefined);
  useEffect(() => {
    setHistory(undefined);
    const missing = entry.state === "Missing";
    let stale = false;
    fetch("/api/history?key=" + encodeURIComponent(entry.key.replace(/^uncovered::/, "")))
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { events?: HistoryEntry[] } | null) => {
        if (stale || !body) return;
        const events = body.events ?? [];
        if (events.length > 0 || !missing) setHistory(events);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [entry.key, entry.state, scannedAt]);
  const recs = entry.recs;
  const checks = entry.checks ?? [];
  const schemas = entry.schemas;
  const canNote = allows(viewer, "note");
  // An Administrative Templates setting can be edited where the scan could give it a shape: every option it has is one the editor knows.
  const canStage = allows(viewer, "stage") && !isCustomOmaSetting(entry) && !isProfilePropertySetting(entry) && (!isAdminTemplateSetting(entry) || Boolean(entry.schemas));
  // Such a setting is Enabled or Disabled and nothing else, so a profile's value the scan couldn't shape is never offered as a text field.
  const draftOf = (source: SettingIndexSource) => (isAdminTemplateSetting(entry) ? (source.structured ?? null) : initialDraft(source));
  const canRevert = (change: Change) => allows(viewer, "revertChange", change.stagedBy);

  const setDraft = (n: number, value: SettingValueNode | null) => setDrafts((d) => d.map((v, i) => (i === n ? value : v)));

  // A change staged before changes were per-policy targets the setting as
  // a whole; it's shown on the first policy.
  const existingChanges = changes.filter((c) => c.targetKind !== "new");
  const changeFor = (source: SettingIndexSource, n: number) =>
    existingChanges.find((c) => c.policyId === source.policyId) ?? (n === 0 ? existingChanges.find((c) => !c.policyId) : undefined);
  // The setting as staged into policies that don't exist yet — any number of them, one per policy name.
  const newPolicyChanges = changes.filter((c) => c.targetKind === "new");
  // New policies added from a baseline card that haven't been staged yet — only in this panel, gone if it's closed.
  const [pendingNew, setPendingNew] = useState<PendingNew[]>([]);

  // One draft per policy card: its staged value if it has one, the policy's actual value otherwise.
  const [drafts, setDrafts] = useState(() =>
    entry.sources.map((source, n) => {
      const change = changeFor(source, n);
      // A staged removal has no value of its own: the editor keeps the tenant's, ready for when it is reverted.
      return change && !isRemoval(change) ? stagedDraft(change) : draftOf(source);
    }),
  );

  const cardsRef = useRef<HTMLUListElement>(null);
  // An earlier value from the history, back in its policy's card: only for a policy that still sets this, a value
  // other than the one it has, and one that can be rebuilt from the text the history kept. Staged from the card.
  const restoreFrom = (event: HistoryEntry): (() => void) | undefined => {
    if (!canStage || (event.kind !== "changed" && event.kind !== "pushed") || event.from === undefined) return undefined;
    const n = entry.sources.findIndex((source) => source.policyId === event.policyId);
    if (n < 0 || entry.sources[n].value === event.from) return undefined;
    const earlier = nodeFromPrevious(event.from, draftOf(entry.sources[n]), schemas);
    if (!earlier) return undefined;
    return () => {
      setDraft(n, earlier);
      cardsRef.current?.querySelectorAll(":scope > li")[n]?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    };
  };

  // The policy cards a baseline's value can be filled into: the ones that reach devices and can be edited.
  const fillable = entry.sources
    .map((source, n) => ({ source, n }))
    .filter(({ source, n }) => canStage && source.deployed && drafts[n] !== null);

  return (
    <DrawerShell
      eyebrow={entry.category}
      title={entry.name}
      onClose={onClose}
      chips={
        <>
          <Chip className={STATE_STYLE[entry.state]}>{entry.state}</Chip>
          <Chip className="bg-stone-100 text-stone-600 ring-stone-200">{platformLabel(entry.platform)}</Chip>
        </>
      }
      detail={entry.cspPath ? <RefPath value={entry.cspPath} label={isAdminTemplateSetting(entry) ? "Group Policy path" : isProfilePropertySetting(entry) ? "Graph property" : isComplianceSetting(entry) && !entry.definitionId?.startsWith("compliance.catalog.") ? "Graph property" : refLabel(entry.platform)} /> : null}
    >
      <section>
        <h3 className={SECTION_HEADING}>
          Policies {entry.sources.length ? <span className="tabular-nums text-stone-400">· {entry.sources.length}</span> : null}
        </h3>
        {entry.sources.length === 0 && newPolicyChanges.length === 0 && pendingNew.length === 0 ? (
          <div className="mt-2">
            <Empty compact>No policy sets this</Empty>
          </div>
        ) : (
          <ul ref={cardsRef} className="mt-2 space-y-2">
            {entry.sources.map((source, n) => {
              const change = changeFor(source, n);
              return (
                <PolicyValueCard
                  key={n}
                  title={source.policyName}
                  subtitle={withLastSeen(targetsLabel(source, groups), policiesSeen?.[source.policyId]?.seenAt, scannedAt)}
                  filterRules={filterRulesOf(source, groups)}
                  alert={entry.conflict && source.deployed}
                  settled={change ? change.to : source.value}
                  tenantValue={change ? source.value : undefined}
                  schemas={schemas}
                  canStage={canStage}
                  change={change}
                  canRevert={change ? canRevert(change) : false}
                  draft={drafts[n]}
                  setDraft={(value) => setDraft(n, value)}
                  onReset={() => setDraft(n, change && !isRemoval(change) ? stagedDraft(change) : draftOf(source))}
                  // Where the setting can go back to "not configured": a policy's own setting with structure — not
                  // the tenant-wide settings, which aren't in a policy, nor the actions every compliance policy must have.
                  onStageRemoval={
                    source.structured && !/^compliance\.tenant\.|\.scheduledActionsForRule$/.test(entry.definitionId ?? "")
                      ? (reason) =>
                          onStage(source, {
                            to: "Not configured",
                            toStructured: { kind: "removed", definitionId: entry.definitionId, name: entry.name },
                            from: source.value,
                            reason,
                            ruleId: "manual",
                          })
                      : undefined
                  }
                  onStage={(draft, reason) => {
                    const node = normalizeNode(draft, schemas);
                    const to = renderNode(node);
                    onStage(source, {
                      to,
                      // Only a value that came with structure has one worth keeping.
                      ...(source.structured ? { toStructured: node } : {}),
                      from: source.value,
                      reason,
                      ruleId: recs.find((r) => r.recommended.trim().toLowerCase() === to.trim().toLowerCase())?.ruleId ?? "manual",
                    });
                  }}
                  onRevert={(c) => {
                    // Back to what the tenant has — otherwise the card would sit there offering the reverted value as a fresh edit.
                    setDraft(n, draftOf(source));
                    onRevert(c);
                  }}
                />
              );
            })}
            {newPolicyChanges.map((change) => (
              // Keyed on the staged value too: after an update the card starts over from what is now staged.
              <NewPolicyCard
                key={change.id + ":" + change.updatedAt}
                change={change}
                schemas={schemas}
                canStage={canStage && Boolean(onStageNew)}
                canRevert={canRevert(change)}
                onStageNew={onStageNew}
                onRevert={onRevert}
              />
            ))}
            {pendingNew.map((pending) => (
              <PendingNewPolicyCard
                key={pending.id}
                pending={pending}
                schemas={schemas}
                onStageNew={onStageNew}
                onDiscard={() => setPendingNew((list) => list.filter((x) => x.id !== pending.id))}
              />
            ))}
          </ul>
        )}
      </section>

      <section>
        <h3 className={SECTION_HEADING}>
          Baselines {checks.length ? <span className="tabular-nums text-stone-400">· {checks.length}</span> : null}
        </h3>
        {checks.length === 0 ? (
          <div className="mt-2">
            <Empty compact>No active baseline covers this</Empty>
          </div>
        ) : (
          <ul className="mt-2 space-y-2">
            {checks.map((check) => {
              // Only cards whose value actually came with structure can take a baseline's structured value.
              const fills = fillable
                .filter(({ source }) => source.structured)
                .map(({ n }) => ({ n, next: applyExpected(drafts[n], check.expectedNode) }));
              return (
                <BaselineCheckCard
                  key={check.ruleId}
                  check={check}
                  canUse={fills.length > 0}
                  isSelected={fills.length > 0 && fills.every(({ n, next }) => drafts[n] !== null && renderNode(drafts[n]) === renderNode(next))}
                  onUse={() => setDrafts((d) => d.map((v, i) => fills.find(({ n }) => n === i)?.next ?? v))}
                  newPolicyPending={pendingNew.some((x) => x.id === check.ruleId)}
                  onStageNew={
                    canStage && onStageNew && !entry.definitionId?.startsWith("compliance.tenant.")
                      ? () =>
                          setPendingNew((list) => [
                            ...list,
                            {
                              // One pending card per baseline: its link reads "Added above" while this exists.
                              id: check.ruleId,
                              policyName: check.policyName ?? "",
                              node: check.expectedNode,
                              from: entry.values[0] ?? "Not configured",
                              ruleId: check.ruleId,
                            },
                          ])
                      : undefined
                  }
                />
              );
            })}
          </ul>
        )}
      </section>

      {onAddReminder && (
        <RemindersSection
          reminders={reminders}
          canEdit={canNote}
          viewer={viewer}
          onAdd={onAddReminder}
          onDone={onCompleteReminder}
          onSnooze={onSnoozeReminder}
          onDelete={onDeleteReminder}
        />
      )}
      <NotesSection notes={notes} onAdd={onAddNote} onDelete={onDeleteNote} readOnly={!canNote} viewer={viewer} />

      <BaselineReleaseList changes={releases} />
      <DefinitionChangeList changes={definitionChanges} />
      <HistoryList events={history} restore={restoreFrom} />
    </DrawerShell>
  );
}

export { SettingDrawer };
