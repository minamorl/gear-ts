// Cron times: five fields (minute hour day-of-month month day-of-week) in a time zone.
import type { CronSpec, Missed, Overlap } from "./types.ts";

export interface CronFields {
  readonly minute: ReadonlySet<number>;
  readonly hour: ReadonlySet<number>;
  readonly dom: ReadonlySet<number>;
  readonly month: ReadonlySet<number>;
  readonly dow: ReadonlySet<number>;
  readonly domAny: boolean;
  readonly dowAny: boolean;
}

function field(
  text: string,
  min: number,
  max: number,
  what: string,
): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`cron ${what}: cannot read "${part}"`);
    const lo = m[1] === "*" ? min : Number(m[2]);
    const hi =
      m[1] === "*"
        ? max
        : m[3] === undefined
          ? m[4]
            ? max
            : lo
          : Number(m[3]);
    const step = m[4] === undefined ? 1 : Number(m[4]);
    if (lo < min || hi > max || lo > hi || step < 1) {
      throw new Error(`cron ${what}: "${part}" is outside ${min}-${max}`);
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(at: string): CronFields {
  const parts = at.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`cron needs five fields, got "${at}"`);
  }
  const [mi, h, dom, mo, dow] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  const dowSet = field(dow, 0, 7, "day-of-week");
  if (dowSet.delete(7)) dowSet.add(0);
  return {
    minute: field(mi, 0, 59, "minute"),
    hour: field(h, 0, 23, "hour"),
    dom: field(dom, 1, 31, "day-of-month"),
    month: field(mo, 1, 12, "month"),
    dow: dowSet,
    domAny: dom === "*",
    dowAny: dow === "*",
  };
}

const WEEKDAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function localParts(fmt: Intl.DateTimeFormat, t: number) {
  const p: Record<string, string> = {};
  for (const { type, value } of fmt.formatToParts(t)) p[type] = value;
  return {
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour) % 24,
    minute: Number(p.minute),
    weekday: WEEKDAYS[p.weekday ?? ""] ?? 0,
  };
}

function formatter(tz: string | undefined): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz ?? "UTC",
    hourCycle: "h23",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
  });
}

const MINUTE = 60_000;

/** The first cron time strictly after `after` (epoch ms). */
export function nextFire(spec: CronSpec, after: number): number {
  const c = parseCron(spec.at);
  const fmt = formatter(spec.tz);
  let t = Math.floor(after / MINUTE) * MINUTE + MINUTE;
  for (let i = 0; i < 200_000; i++) {
    const p = localParts(fmt, t);
    const dayOk =
      c.domAny && c.dowAny
        ? true
        : c.domAny
          ? c.dow.has(p.weekday)
          : c.dowAny
            ? c.dom.has(p.day)
            : c.dom.has(p.day) || c.dow.has(p.weekday);
    if (!c.month.has(p.month) || !dayOk) {
      t += (24 * 60 - (p.hour * 60 + p.minute)) * MINUTE;
    } else if (!c.hour.has(p.hour)) {
      t += (60 - p.minute) * MINUTE;
    } else if (!c.minute.has(p.minute)) {
      t += MINUTE;
    } else {
      return t;
    }
  }
  throw new Error(`cron "${spec.at}" has no time in reach`);
}

/** How late a wake may be and still count as on time. */
export const ON_TIME_MS = MINUTE;

/**
 * What to do at `now`, given the last time this schedule was looked at. A time
 * passed long ago is a missed time: run once on wake, or discard (the default).
 */
export function due(
  spec: CronSpec,
  lastSeen: number,
  now: number,
): { readonly fire: boolean; readonly missed: number; readonly next: number } {
  let missed = 0;
  let onTime = false;
  let t = nextFire(spec, lastSeen);
  for (let i = 0; t <= now && i < 100_000; i++) {
    if (t >= now - ON_TIME_MS) onTime = true;
    else missed++;
    t = nextFire(spec, t);
  }
  const policy: Missed = spec.missed ?? "discard";
  return {
    fire: onTime || (missed > 0 && policy === "run_once_on_wake"),
    missed,
    next: t,
  };
}

/** What a firing does while earlier runs of the same schedule are in flight. */
export function overlapDecision(
  overlap: Overlap | undefined,
  inFlight: number,
  queued: boolean,
): "start" | "skip" | "queue" {
  if (inFlight === 0) return "start";
  switch (overlap ?? "skip") {
    case "parallel":
      return "start";
    case "queue_once":
      return queued ? "skip" : "queue";
    case "skip":
      return "skip";
  }
}
