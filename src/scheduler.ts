import { dueIn, parseCron } from "./cron.ts";
import { now } from "./effects.ts";
import { machine } from "./gear.ts";
import type { CronSchedule, Effect, Gear, Tick } from "./types.ts";

/** One cron firing source. `since` starts the first window; null means "from now". */
export type CronEntry = {
  readonly ticket: string;
  readonly schedule: CronSchedule;
  readonly since: number | null;
  /** Firings of this entry still running, for example ones resumed after a restart. */
  readonly running?: number;
};

type EntryState = {
  readonly ticket: string;
  readonly schedule: CronSchedule;
  readonly checked: number | null;
  readonly running: number;
  readonly queued: boolean;
};

export type SchedulerState = { readonly entries: readonly EntryState[] };

export type SchedulerEvent = Tick & {
  readonly add?: readonly CronEntry[];
  readonly finished?: readonly string[];
};

export type Launch = { readonly ticket: string; readonly due: number | null };

/**
 * The cron scheduler is itself a gear: a machine that never finishes.
 * Each step reads the clock through an effect, starts due firings through `launch`, and returns the next state.
 * The caller decides when to step it; the machine holds no timer.
 */
export function scheduler(options: {
  readonly launch: Effect<Launch, unknown>;
  readonly graceMs?: number;
}): Gear<{ readonly entries: readonly CronEntry[] }, never> {
  const grace = options.graceMs ?? 90_000;
  return machine({
    init: (input: { readonly entries: readonly CronEntry[] }) => ({
      entries: input.entries.map(
        (e): EntryState => ({
          ticket: e.ticket,
          schedule: e.schedule,
          checked: e.since,
          running: e.running ?? 0,
          queued: false,
        }),
      ),
    }),
    step: async (
      s: SchedulerState,
      event: SchedulerEvent,
      io,
    ): Promise<{ readonly next: SchedulerState }> => {
      const t = await io(now);
      const entries = s.entries.map((e) => ({ ...e }));
      for (const add of event.add ?? [])
        if (!entries.some((e) => e.ticket === add.ticket))
          entries.push({
            ticket: add.ticket,
            schedule: add.schedule,
            checked: add.since ?? t,
            running: add.running ?? 0,
            queued: false,
          });
      for (const ticket of event.finished ?? []) {
        const e = entries.find((x) => x.ticket === ticket);
        if (e === undefined) continue;
        e.running = Math.max(0, e.running - 1);
        if (e.queued && e.running === 0) {
          await io(options.launch, { ticket: e.ticket, due: null });
          e.queued = false;
          e.running += 1;
        }
      }
      for (const e of entries) {
        const from = e.checked ?? t;
        e.checked = t;
        const { latest, earlier } = dueIn(
          parseCron(e.schedule.at),
          e.schedule.tz,
          from,
          t,
        );
        const onTime = latest !== null && t - latest <= grace;
        const missed = earlier || (latest !== null && !onTime);
        if (!onTime && !(missed && e.schedule.missed === "run_once_on_wake"))
          continue;
        if (e.running > 0 && e.schedule.overlap === "skip") continue;
        if (e.running > 0 && e.schedule.overlap === "queue_once") {
          e.queued = true;
          continue;
        }
        await io(options.launch, { ticket: e.ticket, due: latest });
        e.running += 1;
      }
      return { next: { entries } };
    },
  });
}
