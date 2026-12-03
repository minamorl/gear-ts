// The machine: submissions go in (intake), and each explicit step picks one up
// and gives it one run. Its record is plain data that only grows; the ticket
// numbers travel with the record, so a rebuilt machine continues them.
import { utc } from "./clock.ts";
import type { CronSpec, Envelope, RunResult, Submission } from "./types.ts";

export type MachineEntry =
  | {
      readonly kind: "intake";
      readonly ticket: number;
      readonly ts: string;
      readonly submission: Submission;
    }
  | { readonly kind: "pickup"; readonly ticket: number; readonly ts: string }
  | {
      readonly kind: "finished";
      readonly ticket: number;
      readonly ts: string;
      readonly result: RunResult<unknown>;
    }
  | {
      readonly kind: "armed";
      readonly key: string;
      readonly ts: string;
      readonly spec: CronSpec;
      readonly submission: Submission;
    }
  | { readonly kind: "seen"; readonly key: string; readonly ts: string };

export interface MachineRecord {
  readonly v: 1;
  readonly nextTicket: number;
  readonly maxDepth: number;
  readonly entries: readonly MachineEntry[];
}

export function machine(
  maxDepth = 4,
  entries: readonly MachineEntry[] = [],
): MachineRecord {
  const tickets = entries.flatMap((e) => ("ticket" in e ? [e.ticket] : []));
  return { v: 1, nextTicket: Math.max(0, ...tickets) + 1, maxDepth, entries };
}

function add(
  m: MachineRecord,
  entry: MachineEntry,
  nextTicket = m.nextTicket,
): MachineRecord {
  return { ...m, nextTicket, entries: [...m.entries, entry] };
}

export type Intake =
  | {
      readonly ok: true;
      readonly record: MachineRecord;
      readonly ticket: number;
      readonly entry: MachineEntry;
    }
  | { readonly ok: false; readonly reason: Pick<Envelope, "code" | "message"> };

/** Take a submission in. Its depth is bounded by the machine. */
export function intake(m: MachineRecord, submission: Submission): Intake {
  if (
    submission.authority.depth < 0 ||
    submission.authority.depth > m.maxDepth
  ) {
    return {
      ok: false,
      reason: {
        code: "depth_out_of_bounds",
        message: `depth must be within 0..${m.maxDepth}`,
      },
    };
  }
  const entry: MachineEntry = {
    kind: "intake",
    ticket: m.nextTicket,
    ts: utc(),
    submission,
  };
  return {
    ok: true,
    record: add(m, entry, m.nextTicket + 1),
    ticket: m.nextTicket,
    entry,
  };
}

/** Tickets taken in but not yet picked up, oldest first. */
export function pending(m: MachineRecord): readonly number[] {
  const picked = new Set(
    m.entries.flatMap((e) => (e.kind === "pickup" ? [e.ticket] : [])),
  );
  return m.entries.flatMap((e) =>
    e.kind === "intake" && !picked.has(e.ticket) ? [e.ticket] : [],
  );
}

/** Tickets picked up but not finished (for example, interrupted by a restart). */
export function unfinished(m: MachineRecord): readonly number[] {
  const done = new Set(
    m.entries.flatMap((e) => (e.kind === "finished" ? [e.ticket] : [])),
  );
  return m.entries.flatMap((e) =>
    e.kind === "pickup" && !done.has(e.ticket) ? [e.ticket] : [],
  );
}

export function submissionOf(
  m: MachineRecord,
  ticket: number,
): Submission | undefined {
  const e = m.entries.find((x) => x.kind === "intake" && x.ticket === ticket);
  return e?.kind === "intake" ? e.submission : undefined;
}

/** One explicit step: pick up the oldest pending ticket. */
export function pickup(m: MachineRecord): {
  readonly record: MachineRecord;
  readonly ticket: number;
  readonly entry: MachineEntry;
} | null {
  const ticket = pending(m)[0];
  if (ticket === undefined) return null;
  const entry: MachineEntry = { kind: "pickup", ticket, ts: utc() };
  return { record: add(m, entry), ticket, entry };
}

export function finish(
  m: MachineRecord,
  ticket: number,
  result: RunResult<unknown>,
): { readonly record: MachineRecord; readonly entry: MachineEntry } {
  const entry: MachineEntry = { kind: "finished", ticket, ts: utc(), result };
  return { record: add(m, entry), entry };
}

export function note(m: MachineRecord, entry: MachineEntry): MachineRecord {
  return add(m, entry);
}

/** The latest armed schedules and when each was last looked at. */
export function schedules(m: MachineRecord): ReadonlyMap<
  string,
  {
    readonly spec: CronSpec;
    readonly submission: Submission;
    readonly seen: string;
  }
> {
  const out = new Map<
    string,
    { spec: CronSpec; submission: Submission; seen: string }
  >();
  for (const e of m.entries) {
    if (e.kind === "armed")
      out.set(e.key, { spec: e.spec, submission: e.submission, seen: e.ts });
    if (e.kind === "seen") {
      const s = out.get(e.key);
      if (s) s.seen = e.ts;
    }
  }
  return out;
}
