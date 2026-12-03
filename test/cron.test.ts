import { describe, expect, it } from "vitest";
import { dueIn, matches, parseCron } from "../src/cron.ts";
import { effect, scheduler, type CronEntry, type Io } from "../src/index.ts";
import type { CronSchedule } from "../src/types.ts";

const at = (iso: string) => Date.parse(iso);

describe("cron expressions", () => {
  it("matches minutes in the given time zone", () => {
    const e = parseCron("0 3 * * *");
    expect(matches(e, "Asia/Tokyo", at("2026-12-02T18:00:00Z"))).toBe(true);
    expect(matches(e, "UTC", at("2026-12-02T18:00:00Z"))).toBe(false);
    expect(matches(e, "UTC", at("2026-12-02T03:00:00Z"))).toBe(true);
  });

  it("supports lists, ranges, steps and Sunday as 0 or 7", () => {
    const e = parseCron("*/15 9-17 * * 1-5");
    expect(matches(e, "UTC", at("2026-12-03T09:45:00Z"))).toBe(true);
    expect(matches(e, "UTC", at("2026-12-03T09:50:00Z"))).toBe(false);
    expect(matches(e, "UTC", at("2026-12-06T09:45:00Z"))).toBe(false);
    const sunday = parseCron("0 0 * * 7");
    expect(matches(sunday, "UTC", at("2026-12-06T00:00:00Z"))).toBe(true);
  });

  it("treats day-of-month and day-of-week as either when both are set", () => {
    const e = parseCron("0 0 1 * 5");
    expect(matches(e, "UTC", at("2026-12-01T00:00:00Z"))).toBe(true);
    expect(matches(e, "UTC", at("2026-12-04T00:00:00Z"))).toBe(true);
    expect(matches(e, "UTC", at("2026-12-02T00:00:00Z"))).toBe(false);
  });

  it("finds the latest due minute in a window and whether earlier ones exist", () => {
    const e = parseCron("0 * * * *");
    expect(
      dueIn(e, "UTC", at("2026-12-03T10:30:00Z"), at("2026-12-03T11:00:30Z")),
    ).toEqual({
      latest: at("2026-12-03T11:00:00Z"),
      earlier: false,
    });
    expect(
      dueIn(e, "UTC", at("2026-12-03T07:30:00Z"), at("2026-12-03T11:00:30Z")),
    ).toEqual({
      latest: at("2026-12-03T11:00:00Z"),
      earlier: true,
    });
    expect(
      dueIn(e, "UTC", at("2026-12-03T11:00:00Z"), at("2026-12-03T11:30:00Z")),
    ).toEqual({
      latest: null,
      earlier: false,
    });
  });
});

function harness(clock: { t: number }) {
  const launched: string[] = [];
  const launch = effect("test.launch", (input: { ticket: string }) => {
    launched.push(input.ticket);
    return input.ticket;
  });
  const io: Io = (async (
    e: { effect: string; handle: (i: unknown, c: unknown) => unknown },
    input: unknown,
  ) => {
    if (e.effect === "gear.now") return clock.t;
    return e.handle(input, {});
  }) as Io;
  const g = scheduler({ launch, graceMs: 90_000 }) as unknown as {
    init: (i: { entries: readonly CronEntry[] }) => unknown;
    step: (s: unknown, e: unknown, io: Io) => Promise<{ next: unknown }>;
  };
  let state: unknown;
  let tick = 0;
  return {
    launched,
    init: (entries: readonly CronEntry[]) => {
      state = g.init({ entries });
    },
    step: async (extra: { finished?: string[]; add?: CronEntry[] } = {}) => {
      const r = await g.step(state, { tick: tick++, ...extra }, io);
      state = r.next;
    },
  };
}

const hourly = (overrides: Partial<CronSchedule> = {}): CronSchedule => ({
  at: "0 * * * *",
  tz: "UTC",
  overlap: "skip",
  missed: "discard",
  ...overrides,
});

describe("scheduler gear", () => {
  it("fires an entry on time and not again in the same window", async () => {
    const clock = { t: at("2026-12-03T10:59:01Z") };
    const h = harness(clock);
    h.init([]);
    await h.step({ add: [{ ticket: "c1", schedule: hourly(), since: null }] });
    clock.t = at("2026-12-03T11:00:01Z");
    await h.step();
    await h.step();
    expect(h.launched).toEqual(["c1"]);
  });

  it("skips a firing while the previous one runs (default overlap)", async () => {
    const clock = { t: at("2026-12-03T10:59:01Z") };
    const h = harness(clock);
    h.init([{ ticket: "c1", schedule: hourly(), since: clock.t }]);
    clock.t = at("2026-12-03T11:00:01Z");
    await h.step();
    clock.t = at("2026-12-03T12:00:01Z");
    await h.step();
    expect(h.launched).toEqual(["c1"]);
    clock.t = at("2026-12-03T13:00:01Z");
    await h.step({ finished: ["c1"] });
    expect(h.launched).toEqual(["c1", "c1"]);
  });

  it("queues one firing with queue_once and runs it when the previous finishes", async () => {
    const clock = { t: at("2026-12-03T10:59:01Z") };
    const h = harness(clock);
    h.init([
      {
        ticket: "q",
        schedule: hourly({ overlap: "queue_once" }),
        since: clock.t,
      },
    ]);
    clock.t = at("2026-12-03T11:00:01Z");
    await h.step();
    clock.t = at("2026-12-03T12:00:01Z");
    await h.step();
    clock.t = at("2026-12-03T12:10:00Z");
    await h.step();
    expect(h.launched).toEqual(["q"]);
    await h.step({ finished: ["q"] });
    expect(h.launched).toEqual(["q", "q"]);
  });

  it("counts firings still running from before a restart", async () => {
    const clock = { t: at("2026-12-03T10:59:01Z") };
    const h = harness(clock);
    h.init([{ ticket: "r", schedule: hourly(), since: clock.t, running: 1 }]);
    clock.t = at("2026-12-03T11:00:01Z");
    await h.step();
    expect(h.launched).toEqual([]);
  });

  it("starts overlapping firings with parallel", async () => {
    const clock = { t: at("2026-12-03T10:59:01Z") };
    const h = harness(clock);
    h.init([
      {
        ticket: "p",
        schedule: hourly({ overlap: "parallel" }),
        since: clock.t,
      },
    ]);
    clock.t = at("2026-12-03T11:00:01Z");
    await h.step();
    clock.t = at("2026-12-03T12:00:01Z");
    await h.step();
    expect(h.launched).toEqual(["p", "p"]);
  });

  it("discards missed firings by default and runs once on wake when asked", async () => {
    const asleep = at("2026-12-03T06:30:00Z");
    const woke = at("2026-12-03T11:20:00Z");
    const clock = { t: woke };
    const h = harness(clock);
    h.init([
      { ticket: "drop", schedule: hourly(), since: asleep },
      {
        ticket: "once",
        schedule: hourly({ missed: "run_once_on_wake" }),
        since: asleep,
      },
    ]);
    await h.step();
    expect(h.launched).toEqual(["once"]);
  });
});
