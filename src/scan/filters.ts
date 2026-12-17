import type { AssignmentFilter, AssignmentTarget } from "./types.js";

/**
 * Intune assignment filters: a rule about a device's properties that
 * narrows an assignment to the devices it matches (mode "include") or to
 * the ones it doesn't ("exclude").
 *
 * The scan knows no devices, so a rule is never run. One question is
 * answered from the rules' text alone: can any device at all pass both
 * of two filtered assignments? (keptApart) When it provably can't —
 * "manufacturer is Dell" against "manufacturer is HP", or the same filter
 * included by one policy and excluded by the other — the two policies
 * don't meet there, whatever groups they share.
 *
 * The answer errs one way only. A rule this can't read, an operator it
 * doesn't know, properties that merely tend to differ: all of that is
 * "can't tell", and two assignments are kept apart only on proof.
 *
 * Nothing here talks to Graph (the filters are read in groups.ts), so the
 * web UI can use it too.
 */

/** What follows an assignment's audience when a filter narrows it: which filter, and which way round. */
export function filterNote(target: AssignmentTarget, filters: Record<string, AssignmentFilter> | undefined): string {
  if (!target.filtered && !target.filter) return "";
  const name = target.filter && filters?.[target.filter.id]?.name;
  if (!name) return " (filtered)";
  return target.filter!.mode === "exclude" ? ` (excluding filter: ${name})` : ` (filter: ${name})`;
}

// ── Reading a rule ──────────────────────────────────────────────────────

type Operator = "in" | "notIn" | "startsWith" | "notStartsWith" | "contains" | "notContains" | "gt" | "ge" | "lt" | "le";

/** One comparison. `-eq x` is read as `-in [x]`, `-ne x` as `-notIn [x]`. Values are lowercased: rules ignore case. */
interface Condition {
  property: string;
  op: Operator;
  values: string[];
}

type Expression = { all: Expression[] } | { any: Expression[] } | Condition;

/** What a rule says is absent: `-eq null`. Not a string a device could report. */
const NULL = "\u0000null";

const OPERATORS: Record<string, Operator | "eq" | "ne"> = {
  eq: "eq",
  equals: "eq",
  ne: "ne",
  notequals: "ne",
  in: "in",
  notin: "notIn",
  startswith: "startsWith",
  contains: "contains",
  notcontains: "notContains",
  gt: "gt",
  greaterthan: "gt",
  ge: "ge",
  greaterthanorequals: "ge",
  lt: "lt",
  lessthan: "lt",
  le: "le",
  lessthanorequals: "le",
};

type Token = { kind: "punct"; text: string } | { kind: "string"; text: string } | { kind: "word"; text: string };

function tokenize(rule: string): Token[] | undefined {
  const tokens: Token[] = [];
  let i = 0;
  while (i < rule.length) {
    const c = rule[i]!;
    if (/\s/.test(c)) i++;
    else if ("()[],".includes(c)) {
      tokens.push({ kind: "punct", text: c });
      i++;
    } else if (c === '"' || c === "'") {
      const end = rule.indexOf(c, i + 1);
      if (end < 0) return undefined;
      tokens.push({ kind: "string", text: rule.slice(i + 1, end) });
      i = end + 1;
    } else {
      let end = i;
      while (end < rule.length && !/[\s()[\],"']/.test(rule[end]!)) end++;
      tokens.push({ kind: "word", text: rule.slice(i, end) });
      i = end;
    }
  }
  return tokens;
}

/**
 * A rule as a tree of conditions, or undefined when any part of it isn't
 * understood — including "and" and "or" side by side without parentheses,
 * whose order of evaluation Microsoft doesn't document for filters.
 */
export function parseRule(rule: string): Expression | undefined {
  const tokens = tokenize(rule);
  if (!tokens || tokens.length === 0) return undefined;
  let at = 0;
  const peek = () => tokens[at];
  const punct = (text: string) => {
    const t = peek();
    if (t?.kind === "punct" && t.text === text) {
      at++;
      return true;
    }
    return false;
  };
  const joiner = (): "and" | "or" | undefined => {
    const t = peek();
    const word = t?.kind === "word" ? t.text.toLowerCase().replace(/^-/, "") : "";
    return word === "and" || word === "or" ? word : undefined;
  };

  const value = (): string | undefined => {
    const t = peek();
    if (!t || t.kind === "punct") return undefined;
    at++;
    if (t.kind === "word" && /^\$?null$/i.test(t.text)) return NULL;
    return t.text.toLowerCase();
  };

  const condition = (): Expression | undefined => {
    const property = peek();
    if (property?.kind !== "word" || !/^(device|app)\.\w+$/i.test(property.text)) return undefined;
    at++;
    const opToken = peek();
    if (opToken?.kind !== "word") return undefined;
    const op = OPERATORS[opToken.text.toLowerCase().replace(/^-/, "")];
    if (!op) return undefined;
    at++;
    let values: string[];
    if (punct("[")) {
      values = [];
      while (!punct("]")) {
        if (values.length > 0 && !punct(",")) return undefined;
        const v = value();
        if (v === undefined) return undefined;
        values.push(v);
      }
      if (op !== "in" && op !== "notIn") return undefined;
    } else {
      const v = value();
      if (v === undefined || op === "in" || op === "notIn") return undefined;
      values = [v];
    }
    const name = property.text.toLowerCase();
    if (op === "eq") return { property: name, op: "in", values };
    if (op === "ne") return { property: name, op: "notIn", values };
    return { property: name, op, values };
  };

  const operand = (): Expression | undefined => {
    if (punct("(")) {
      const inner = expression();
      return inner && punct(")") ? inner : undefined;
    }
    return condition();
  };

  function expression(): Expression | undefined {
    const first = operand();
    if (!first) return undefined;
    const parts = [first];
    const how = joiner();
    if (!how) return first;
    while (joiner()) {
      if (joiner() !== how) return undefined;
      at++;
      const next = operand();
      if (!next) return undefined;
      parts.push(next);
    }
    return how === "and" ? { all: parts } : { any: parts };
  }

  const parsed = expression();
  return parsed && at === tokens.length ? parsed : undefined;
}

// ── Can two rules both hold? ────────────────────────────────────────────

const OPPOSITE: Record<Operator, Operator | undefined> = {
  in: "notIn",
  notIn: "in",
  startsWith: "notStartsWith",
  notStartsWith: "startsWith",
  contains: "notContains",
  notContains: "contains",
  gt: "le",
  le: "gt",
  lt: "ge",
  ge: "lt",
};

/** The devices an expression does not match. */
function negate(e: Expression): Expression {
  if ("all" in e) return { any: e.all.map(negate) };
  if ("any" in e) return { all: e.any.map(negate) };
  return { ...e, op: OPPOSITE[e.op]! };
}

/** More alternatives than this and the question is left unanswered rather than worked out. */
const MAX_ALTERNATIVES = 256;

/**
 * An expression as alternatives, each a list of conditions that must all
 * hold: (A or B) and C becomes [A, C] or [B, C]. Undefined when there
 * would be too many.
 */
function alternatives(e: Expression): Condition[][] | undefined {
  if ("any" in e) {
    const out: Condition[][] = [];
    for (const part of e.any) {
      const alts = alternatives(part);
      if (!alts) return undefined;
      out.push(...alts);
      if (out.length > MAX_ALTERNATIVES) return undefined;
    }
    return out;
  }
  if ("all" in e) {
    let out: Condition[][] = [[]];
    for (const part of e.all) {
      const alts = alternatives(part);
      if (!alts || out.length * alts.length > MAX_ALTERNATIVES) return undefined;
      out = out.flatMap((left) => alts.map((right) => [...left, ...right]));
    }
    return out;
  }
  return [[e]];
}

/** A version as its numbers, trailing zeros dropped so 10.0 and 10.0.0 are one. Undefined when it isn't one. */
function version(text: string): number[] | undefined {
  if (!/^\d+(\.\d+)*$/.test(text)) return undefined;
  const parts = text.split(".").map(Number);
  while (parts.length > 1 && parts[parts.length - 1] === 0) parts.pop();
  return parts;
}

function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

const ORDERED: Operator[] = ["gt", "ge", "lt", "le"];

/** Whether one concrete value passes a condition. Undefined: can't say (a version that isn't one). */
function passes(candidate: string, c: Condition, asVersion: boolean): boolean | undefined {
  const same = (a: string, b: string): boolean | undefined => {
    if (!asVersion || a === NULL || b === NULL) return a === b;
    const va = version(a);
    const vb = version(b);
    return va && vb ? compareVersions(va, vb) === 0 : undefined;
  };
  switch (c.op) {
    case "in":
    case "notIn": {
      const matches = c.values.map((v) => same(candidate, v));
      if (matches.includes(undefined)) return undefined;
      return matches.includes(true) === (c.op === "in");
    }
    case "startsWith":
      return candidate !== NULL && candidate.startsWith(c.values[0]!);
    case "notStartsWith":
      return candidate === NULL || !candidate.startsWith(c.values[0]!);
    case "contains":
      return candidate !== NULL && candidate.includes(c.values[0]!);
    case "notContains":
      return candidate === NULL || !candidate.includes(c.values[0]!);
    default: {
      const a = candidate === NULL ? undefined : version(candidate);
      const b = version(c.values[0]!);
      if (!a || !b) return undefined;
      const d = compareVersions(a, b);
      return c.op === "gt" ? d > 0 : c.op === "ge" ? d >= 0 : c.op === "lt" ? d < 0 : d <= 0;
    }
  }
}

/** Whether no value of one property can satisfy all of these conditions on it. Only ever true on proof. */
function impossible(conditions: Condition[]): boolean {
  // Versions are compared as numbers (10.0 is 10.0.0), wherever a rule orders them or the property is one by name.
  const asVersion = conditions.some((c) => ORDERED.includes(c.op) || c.property.endsWith("version"));
  const lists = conditions.filter((c) => c.op === "in");

  // "Is one of …" somewhere: the value is one of a known few, so each can simply be tried.
  if (lists.length > 0) {
    return lists[0]!.values.every((candidate) => conditions.some((c) => passes(candidate, c, asVersion) === false));
  }

  if (asVersion) {
    // A range: empty when the lowest allowed version is above the highest.
    let low: { v: number[]; open: boolean } | undefined;
    let high: { v: number[]; open: boolean } | undefined;
    for (const c of conditions) {
      if (!ORDERED.includes(c.op)) continue;
      const v = version(c.values[0]!);
      if (!v) return false;
      const open = c.op === "gt" || c.op === "lt";
      if (c.op === "gt" || c.op === "ge") {
        const d = low ? compareVersions(v, low.v) : 1;
        if (d > 0 || (d === 0 && open)) low = { v, open };
      } else {
        const d = high ? compareVersions(v, high.v) : -1;
        if (d < 0 || (d === 0 && open)) high = { v, open };
      }
    }
    if (!low || !high) return false;
    const d = compareVersions(low.v, high.v);
    return d > 0 || (d === 0 && (low.open || high.open));
  }

  // Text with no list of allowed values: only the contradictions that hold for every possible text.
  const of = (op: Operator) => conditions.filter((c) => c.op === op).map((c) => c.values[0]!);
  const starts = of("startsWith");
  if (starts.some((a) => starts.some((b) => !a.startsWith(b) && !b.startsWith(a)))) return true;
  if (starts.some((s) => of("notStartsWith").some((n) => s.startsWith(n)))) return true;
  const required = [...starts, ...of("contains")];
  return required.some((r) => of("notContains").some((n) => r.includes(n)));
}

/** Whether no device can match both expressions. */
function exclusive(a: Expression, b: Expression): boolean {
  const alts = alternatives({ all: [a, b] });
  if (!alts) return false;
  return alts.every((conditions) => {
    const byProperty = new Map<string, Condition[]>();
    for (const c of conditions) byProperty.set(c.property, [...(byProperty.get(c.property) ?? []), c]);
    return [...byProperty.values()].some(impossible);
  });
}

/**
 * Whether two assignments are kept apart by their filters: no device can
 * pass both. False whenever that can't be shown — an assignment without a
 * filter, a filter the scan has no rule for, a rule that isn't understood.
 */
export function keptApart(a: AssignmentTarget, b: AssignmentTarget, filters: Record<string, AssignmentFilter> | undefined): boolean {
  if (!a.filter || !b.filter) return false;
  // One filter, taken by one and left out by the other: no need to read it.
  if (a.filter.id === b.filter.id) return a.filter.mode !== b.filter.mode;
  const matched = (t: NonNullable<AssignmentTarget["filter"]>): Expression | undefined => {
    const rule = filters?.[t.id]?.rule;
    const parsed = rule ? parseRule(rule) : undefined;
    return parsed && (t.mode === "include" ? parsed : negate(parsed));
  };
  const ea = matched(a.filter);
  const eb = matched(b.filter);
  return Boolean(ea && eb && exclusive(ea, eb));
}
