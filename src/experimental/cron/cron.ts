/**
 * Dependency-free 5-field cron parser and slot arithmetic.
 *
 * Fields: minute hour dom month dow. Accepted term syntax per field: `*`,
 * `a`, `a-b`, `a/n`, `a-b/n`, and comma-separated lists of those. dow accepts
 * 0-7 with 7 wrapping to 0 (Sunday). `@hourly`, `@daily`, `@midnight`,
 * `@weekly`, `@monthly`, `@yearly`, `@annually` expand to their classic
 * expressions before parsing.
 *
 * dom/dow follow Vixie cron's OR rule: when BOTH are restricted the day matches
 * if either matches, so `0 0 13 * 5` is the 13th AND every Friday.
 *
 * Wall-clock local time, no timezone field (kolega-code's posture). A DST
 * spring-forward can skip a slot and a fall-back can repeat one; at most one
 * fire per side, because the debt ledger anchors on slots, not on a tick count.
 */

const MINUTE_MS = 60_000;
/** Day-jumps before nextSlotAfter gives up (8 years + 2 days: Feb 29's worst gap). */
const MAX_SCAN_DAYS = 3000;

export interface CronSpec {
  /** Original expression, shortcuts expanded. */
  expr: string;
  minute: Set<number>;
  hour: Set<number>;
  month: Set<number>;
  /** null = unrestricted (`*`), which is what enables the dom/dow OR rule. */
  dom: Set<number> | null;
  dow: Set<number> | null;
}

const SHORTCUTS: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

const FIELD_RANGES: Array<[number, number]> = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // dom
  [1, 12], // month
  [0, 7], // dow (7 folds to 0)
];

function parseField(raw: string, lo: number, hi: number): Set<number> | null {
  const values = new Set<number>();
  for (const part of raw.split(",")) {
    const term = part.trim();
    if (!term) return null;
    const parts = term.split("/");
    if (parts.length > 2) return null;
    const [rawRange, stepPart] = parts;
    const rangePart = rawRange ?? "*";
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) return null;
      step = Number(stepPart);
      if (step < 1) return null;
    }
    let lo2: number;
    let hi2: number;
    if (rangePart === "*") {
      lo2 = lo;
      hi2 = hi;
    } else if (rangePart === "") {
      // "/5" is a step with no range: reject, do not silently read it as */5.
      return null;
    } else if (rangePart.includes("-")) {
      const range = rangePart.split("-");
      if (range.length !== 2) return null; // "1-2-3" is malformed, not "1-2"
      const [a, b] = range;
      if (!a || !b || !/^\d+$/.test(a) || !/^\d+$/.test(b)) return null;
      lo2 = Number(a);
      hi2 = Number(b);
      if (lo2 > hi2) return null;
    } else if (/^\d+$/.test(rangePart)) {
      lo2 = Number(rangePart);
      // A bare number is that value; only a step widens it ("5/20" = from 5, every 20).
      hi2 = stepPart !== undefined ? hi : lo2;
    } else {
      return null;
    }
    if (lo2 < lo || hi2 > hi) return null;
    for (let v = lo2; v <= hi2; v += step) values.add(v === 7 && hi === 7 ? 0 : v);
  }
  return values.size > 0 ? values : null;
}

/** Parse an expression (or @shortcut) into a spec; null when malformed. */
export function parseCron(input: string): CronSpec | null {
  // hasOwn, not a bare lookup: "constructor"/"__proto__" would resolve to
  // inherited Object.prototype values and crash the .replace below.
  const key = input.trim().toLowerCase();
  const expr = (Object.hasOwn(SHORTCUTS, key) ? SHORTCUTS[key]! : input.trim()).replace(/\s+/g, " ");
  const fields = expr.split(" ");
  if (fields.length !== 5) return null;
  const parsed: Array<Set<number> | null> = [];
  for (let i = 0; i < 5; i++) {
    const field = parseField(fields[i]!, FIELD_RANGES[i]![0], FIELD_RANGES[i]![1]);
    if (!field) return null;
    parsed.push(field);
  }
  return {
    expr,
    minute: parsed[0]!,
    hour: parsed[1]!,
    month: parsed[3]!,
    dom: fields[2] === "*" ? null : parsed[2]!,
    dow: fields[4] === "*" ? null : parsed[4]!,
  };
}

/** Day-level predicate: month plus the dom/dow rule, without time-of-day. */
function dayMatches(spec: CronSpec, d: Date): boolean {
  if (!spec.month.has(d.getMonth() + 1)) return false;
  const dom = spec.dom !== null && spec.dom.has(d.getDate());
  const dow = spec.dow !== null && spec.dow.has(d.getDay());
  if (spec.dom !== null && spec.dow !== null) return dom || dow;
  if (spec.dom !== null) return dom;
  if (spec.dow !== null) return dow;
  return true;
}

/** True when `d` falls on a slot the spec matches. */
export function cronMatches(spec: CronSpec, d: Date): boolean {
  if (!spec.minute.has(d.getMinutes())) return false;
  if (!spec.hour.has(d.getHours())) return false;
  return dayMatches(spec, d);
}

/** Midnight of the day AFTER `ms`, DST-safe (calendar day, not 86400s). */
function nextMidnight(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** The next slot strictly after `fromMs`, or null when none falls in the scan window. */
export function nextSlotAfter(spec: CronSpec, fromMs: number): number | null {
  let t = Math.floor(fromMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  // Only whole-day jumps consume the scan budget; hour/minute skips are
  // bounded within a day and must not erode it (Feb 29's worst gap is 8 years).
  let dayJumps = 0;
  while (dayJumps <= MAX_SCAN_DAYS) {
    const d = new Date(t);
    if (!dayMatches(spec, d)) {
      // Day-level miss: jump whole days instead of walking 1440 minutes.
      t = nextMidnight(t);
      dayJumps++;
      continue;
    }
    if (!spec.hour.has(d.getHours())) {
      const nd = new Date(t);
      nd.setMinutes(0, 0, 0);
      t = nd.getTime() + 3600_000;
      continue;
    }
    if (!spec.minute.has(d.getMinutes())) {
      t += MINUTE_MS;
      continue;
    }
    return t;
  }
  return null;
}

/**
 * The most recent slot at-or-before `nowMs`, searching back at most `windowMs`.
 * Null when the spec has no slot inside the window (a yearly cron queried with
 * a 24h catchup window, say) -- which is exactly the "nothing owed" answer.
 *
 * Walks back by DAY, and within a matching day scans the spec's own hours and
 * minutes in descending order: cost is proportional to the spec and the
 * window, not to MAX_SCAN_DAYS, and a non-matching day is one predicate
 * check. The day loop stops once the day's midnight falls before the window's
 * oldest instant: every slot on that day and all earlier days is then older
 * than the window.
 */
export function latestSlotAtOrBefore(spec: CronSpec, nowMs: number, windowMs: number): number | null {
  const oldest = nowMs - Math.max(0, windowMs);
  const hours = [...spec.hour].sort((a, b) => b - a);
  const minutes = [...spec.minute].sort((a, b) => b - a);
  const oldestDay = new Date(oldest);
  oldestDay.setHours(0, 0, 0, 0);
  let dayMs = new Date(nowMs);
  dayMs.setHours(0, 0, 0, 0);
  for (let i = 0; i < MAX_SCAN_DAYS; i++) {
    if (dayMs.getTime() < oldestDay.getTime()) break;
    if (dayMatches(spec, dayMs)) {
      for (const h of hours) {
        for (const m of minutes) {
          const t = new Date(dayMs);
          t.setHours(h, m, 0, 0);
          // DST spring-forward: a skipped wall time normalizes forward (02:30
          // becomes 03:30), so verify the slot still exists at that wall time
          // before returning it -- a fabricated slot would fire on a tick that
          // cronMatches rejects.
          if (t.getHours() !== h || t.getMinutes() !== m) continue;
          const ms = t.getTime();
          if (ms <= nowMs && ms >= oldest) return ms;
        }
      }
    }
    dayMs = new Date(dayMs);
    dayMs.setDate(dayMs.getDate() - 1);
  }
  return null;
}

/** Local-time stamp for display (the schedule itself is local wall clock). */
export function formatSlot(ms: number | null): string {
  if (ms === null) return "never";
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}`;
}
