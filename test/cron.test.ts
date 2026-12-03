import { berylx } from "@minamorl/berylx";
import { describe, expect, it } from "vitest";
import {
  cron,
  due,
  gear,
  nextFire,
  overlapDecision,
  parseCron,
  run,
} from "../src/index.ts";

const at = (iso: string) => Date.parse(iso);

describe("cron times", () => {
  it("reads five fields with ranges, steps and lists", () => {
    const c = parseCron("*/15 9-17 1,15 * 1-5");
    expect([...c.minute]).toEqual([0, 15, 30, 45]);
    expect([...c.hour]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect([...c.dom]).toEqual([1, 15]);
    expect(parseCron("0 0 * * 7").dow.has(0)).toBe(true);
    expect(() => parseCron("0 0 * *")).toThrow(/five fields/);
    expect(() => parseCron("61 0 * * *")).toThrow();
  });

  it("finds the next time in the given time zone", () => {
    expect(
      nextFire(
        { at: "0 3 * * *", tz: "Asia/Tokyo" },
        at("2026-12-03T12:00:00Z"),
      ),
    ).toBe(at("2026-12-03T18:00:00Z"));
    expect(nextFire({ at: "30 1 * * *" }, at("2026-12-03T01:30:00Z"))).toBe(
      at("2026-12-04T01:30:00Z"),
    );
    expect(nextFire({ at: "0 0 1 1 *" }, at("2026-12-03T00:00:00Z"))).toBe(
      at("2027-01-01T00:00:00Z"),
    );
  });

  it("discards missed times by default, or runs once on wake", () => {
    const spec = { at: "0 * * * *" };
    const lastSeen = at("2026-12-03T00:30:00Z");
    const wake = at("2026-12-03T05:10:00Z");
    expect(due(spec, lastSeen, wake)).toMatchObject({ fire: false, missed: 5 });
    expect(
      due({ ...spec, missed: "run_once_on_wake" }, lastSeen, wake),
    ).toMatchObject({ fire: true, missed: 5 });
    expect(due(spec, lastSeen, at("2026-12-03T01:00:20Z"))).toMatchObject({
      fire: true,
      missed: 0,
    });
    expect(due(spec, lastSeen, wake).next).toBe(at("2026-12-03T06:00:00Z"));
  });

  it("skips by default while a run is in flight", () => {
    expect(overlapDecision(undefined, 0, false)).toBe("start");
    expect(overlapDecision(undefined, 1, false)).toBe("skip");
    expect(overlapDecision("queue_once", 1, false)).toBe("queue");
    expect(overlapDecision("queue_once", 1, true)).toBe("skip");
    expect(overlapDecision("parallel", 3, false)).toBe("start");
  });
});

describe("cron node", () => {
  it("is a berylx node; run directly it runs its child once", async () => {
    const b = berylx<{ n: number }>();
    const inc = b.task("inc", (focus) => focus.at("n").update((n) => n + 1));
    const tree = cron({ at: "* * * * *" }, inc).then(inc);
    expect(await run(gear(tree), { n: 0 })).toMatchObject({
      state: "done",
      value: { n: 2 },
    });
  });

  it("rejects a malformed spec or time zone when built", () => {
    const inc = berylx<{ n: number }>().task("inc", (f) => f);
    expect(() => cron({ at: "bad" }, inc)).toThrow();
    expect(() => cron({ at: "* * * * *", tz: "Nowhere/City" }, inc)).toThrow();
  });
});
