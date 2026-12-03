import type { CronSchedule, CronSpec } from "./types.ts";

type Field = { readonly values: ReadonlySet<number>; readonly any: boolean };
type Expr = {
  readonly minute: Field;
  readonly hour: Field;
  readonly day: Field;
  readonly month: Field;
  readonly weekday: Field;
};

const BOUNDS: readonly (readonly [number, number])[] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

const MINUTE = 60_000;
const SCAN_LIMIT = 366 * 24 * 60;

function parseField(text: string, [lo, hi]: readonly [number, number]): Field {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (range === undefined || !Number.isInteger(step) || step < 1)
      throw new TypeError(`invalid cron field "${text}"`);
    let from = lo;
    let to = hi;
    if (range !== "*") {
      const [a, b] = range.split("-");
      from = Number(a);
      to = b === undefined ? (stepText === undefined ? from : hi) : Number(b);
    }
    if (
      !Number.isInteger(from) ||
      !Number.isInteger(to) ||
      from < lo ||
      to > hi ||
      from > to
    )
      throw new TypeError(`invalid cron field "${text}"`);
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return { values, any: text === "*" };
}

/** Parse a five-field cron expression: minute hour day-of-month month day-of-week. */
export function parseCron(at: string): Expr {
  const fields = at.trim().split(/\s+/);
  if (fields.length !== 5)
    throw new TypeError(`cron expression needs five fields: "${at}"`);
  const [minute, hour, day, month, weekday] = fields.map((f, i) =>
    parseField(f, BOUNDS[i] as readonly [number, number]),
  ) as [Field, Field, Field, Field, Field];
  if (weekday.values.has(7)) {
    const values = new Set(weekday.values);
    values.add(0);
    values.delete(7);
    return { minute, hour, day, month, weekday: { ...weekday, values } };
  }
  return { minute, hour, day, month, weekday };
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (f === undefined) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
    });
    formatters.set(tz, f);
  }
  return f;
}

/** Whether the minute starting at `time` (UTC ms) matches the expression in zone `tz`. */
export function matches(expr: Expr, tz: string, time: number): boolean {
  const parts: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(time)) parts[p.type] = p.value;
  const minute = Number(parts.minute);
  const hour = Number(parts.hour);
  const day = Number(parts.day);
  const month = Number(parts.month);
  const weekday = WEEKDAYS[parts.weekday ?? ""] ?? -1;
  if (!expr.minute.values.has(minute) || !expr.hour.values.has(hour))
    return false;
  if (!expr.month.values.has(month)) return false;
  const dayOk = expr.day.values.has(day);
  const weekdayOk = expr.weekday.values.has(weekday);
  if (expr.day.any || expr.weekday.any)
    return (expr.day.any || dayOk) && (expr.weekday.any || weekdayOk);
  return dayOk || weekdayOk;
}

/**
 * Due minutes in the window (from, to]: the latest one, and whether an earlier one exists.
 * The scan is bounded to one year; a longer window reports earlier = true.
 */
export function dueIn(
  expr: Expr,
  tz: string,
  from: number,
  to: number,
): { readonly latest: number | null; readonly earlier: boolean } {
  let latest: number | null = null;
  let scanned = 0;
  for (
    let m = Math.floor(to / MINUTE) * MINUTE;
    m > from;
    m -= MINUTE, scanned++
  ) {
    if (scanned >= SCAN_LIMIT) return { latest, earlier: true };
    if (matches(expr, tz, m)) {
      if (latest !== null) return { latest, earlier: true };
      latest = m;
    }
  }
  return { latest, earlier: false };
}

/** Validate and complete a cron spec with its defaults (overlap skip, missed discard, UTC). */
export function schedule(spec: CronSpec): CronSchedule {
  parseCron(spec.at);
  const tz = spec.tz ?? "UTC";
  formatter(tz);
  const overlap = spec.overlap ?? "skip";
  const missed = spec.missed ?? "discard";
  if (!["skip", "queue_once", "parallel"].includes(overlap))
    throw new TypeError(`invalid overlap "${overlap}"`);
  if (!["run_once_on_wake", "discard"].includes(missed))
    throw new TypeError(`invalid missed "${missed}"`);
  return { at: spec.at, tz, overlap, missed };
}
