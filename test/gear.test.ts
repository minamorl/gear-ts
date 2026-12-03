import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  cron,
  effect,
  gear,
  memoryJournal,
  machine,
  noop,
  on,
  par,
  run,
  seq,
  shape,
  type Gear,
} from "../src/index.ts";
import { admitInput } from "../src/gear.ts";

const ok = { allow: [] };

describe("gear and machine", () => {
  it("runs the README one-step form with zod parse", async () => {
    const greet = gear({
      parse: z.object({ name: z.string() }).parse,
      run: ({ name }) => ({ shout: name.toUpperCase() }),
    });
    const r = await run(greet, { name: "Ada" }, ok);
    expect(r).toEqual({ state: "done", value: { shout: "ADA" } });
  });

  it("runs the README state machine form", async () => {
    const counter = machine({
      init: ({ limit }: { limit: number }) => ({ n: 0, limit }),
      step: (s, _event: { tick: number }) =>
        s.n + 1 >= s.limit ? { done: s.n + 1 } : { next: { ...s, n: s.n + 1 } },
    });
    expect(await run(counter, { limit: 5 }, ok)).toEqual({
      state: "done",
      value: 5,
    });
  });

  it("gives each step its tick", async () => {
    const ticks = machine({
      init: () => [] as number[],
      step: (s, e) => (s.length === 3 ? { done: s } : { next: [...s, e.tick] }),
    });
    expect(await run(ticks, undefined, ok)).toEqual({
      state: "done",
      value: [0, 1, 2],
    });
  });

  it("fails a step that returns neither done nor next", async () => {
    const bad = machine({
      init: () => 0,
      step: () => ({}) as unknown as { done: number },
    });
    const r = await run(bad, undefined, ok);
    expect(r.state).toBe("failed");
    if (r.state === "failed") expect(r.error.code).toBe("bad_step");
  });

  it("turns a thrown error into a failed state without a stack", async () => {
    const boom = gear({
      run: () => {
        throw new Error("boom");
      },
    });
    const r = await run(boom, undefined, ok);
    expect(r).toMatchObject({
      state: "failed",
      error: {
        code: "gear_error",
        message: "boom",
        details: { name: "Error" },
      },
    });
    expect(JSON.stringify(r)).not.toContain("at ");
  });

  it("builds plain frozen data, no classes", () => {
    const g = gear({ run: (x: number) => x });
    expect(Object.getPrototypeOf(g)).toBe(Object.prototype);
    expect(Object.isFrozen(g)).toBe(true);
    expect(g.gear).toBe("machine");
  });
});

describe("composition", () => {
  const inc = gear({ run: (x: number) => x + 1 });
  const dbl = gear({ run: (x: number) => x * 2 });

  it("seq feeds outputs forward and flattens", async () => {
    const g = seq(seq(inc, dbl), inc);
    expect(shape(g)).toEqual({
      gear: "seq",
      parts: [{ gear: "machine" }, { gear: "machine" }, { gear: "machine" }],
    });
    expect(await run(g, 1, ok)).toEqual({ state: "done", value: 5 });
  });

  it("noop is the unit of seq", () => {
    expect(seq(noop, inc)).toBe(inc);
    expect(seq(inc, noop)).toBe(inc);
    expect(seq()).toBe(noop);
  });

  it("par runs every branch on the same input and returns the tuple", async () => {
    const g = par(inc, dbl);
    expect(await run(g, 5, ok)).toEqual({ state: "done", value: [6, 10] });
  });

  it("par waits for every branch even when one fails", async () => {
    let finished = false;
    const slow = gear({
      run: async (x: number) => {
        await new Promise((r) => setTimeout(r, 30));
        finished = true;
        return x;
      },
    });
    const fail = gear({
      run: (): number => {
        throw new Error("no");
      },
    });
    const r = await run(par(fail, slow), 1, ok);
    expect(r.state).toBe("failed");
    expect(finished).toBe(true);
  });

  it("cron and on are gears; the innermost on wins", () => {
    const n = cron({ at: "0 3 * * *", tz: "Asia/Tokyo" }, inc);
    expect(shape(n)).toEqual({
      gear: "cron",
      schedule: {
        at: "0 3 * * *",
        tz: "Asia/Tokyo",
        overlap: "skip",
        missed: "discard",
      },
      body: { gear: "machine" },
    });
    expect(shape(on("a", on("b", inc)))).toEqual({
      gear: "on",
      site: "b",
      body: { gear: "machine" },
    });
  });

  it("running a cron node directly fires its body once", async () => {
    expect(await run(cron({ at: "* * * * *" }, inc), 1, ok)).toEqual({
      state: "done",
      value: 2,
    });
  });

  it("rejects malformed cron specs at definition", () => {
    expect(() => cron({ at: "61 * * * *" }, inc)).toThrow();
    expect(() => cron({ at: "* * *" }, inc)).toThrow();
    expect(() => cron({ at: "* * * * *", tz: "Not/AZone" }, inc)).toThrow();
  });
});

describe("outside input", () => {
  it("is checked by the entry parse and refused without one", () => {
    const parsed = gear({
      parse: z.object({ n: z.number() }).parse,
      run: ({ n }) => n,
    });
    const bare = gear({ run: (n: number) => n });
    expect(admitInput(parsed, { n: 1 })).toEqual({ ok: true, value: { n: 1 } });
    expect(admitInput(parsed, { n: "x" })).toMatchObject({
      ok: false,
      code: "input_rejected",
    });
    expect(admitInput(bare, 1)).toMatchObject({ ok: false, code: "no_parse" });
    expect(admitInput(seq(parsed, bare), { n: 2 })).toEqual({
      ok: true,
      value: { n: 2 },
    });
    expect(admitInput(noop, 1)).toMatchObject({ ok: false, code: "no_parse" });
  });

  it("gives each par branch its own parsed value and journals the raw one", async () => {
    const left = gear({
      parse: z.object({ n: z.coerce.number() }).parse,
      run: ({ n }) => ({ type: typeof n, plus1: n + 1 }),
    });
    const right = gear({
      parse: z.object({ n: z.coerce.number() }).parse,
      run: ({ n }) => n * 2,
    });
    const both = seq(par(left, right));
    const admitted = admitInput(both, { n: "3" });
    if (!admitted.ok) throw new Error(admitted.code);
    const journal = memoryJournal();
    const r = await run(both, admitted.value as never, { allow: [], journal });
    expect(r).toEqual({
      state: "done",
      value: [{ type: "number", plus1: 4 }, 6],
    });
    expect(JSON.parse(journal.lines[0] ?? "")).toMatchObject({
      input: { n: "3" },
    });
  });
});

// behavior = the result together with the effect calls, for the seq laws.
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const note = effect(
  "test.note",
  (input: { tag: number; x: number }) => input.x,
);

function leaf(tag: number): Gear<number, number> {
  return gear({
    run: async (x: number, io) => (await io(note, { tag, x })) * 3 + tag,
  });
}

function randomGear(rand: () => number, depth: number): Gear<number, number> {
  const roll = rand();
  if (depth <= 0 || roll < 0.35) return leaf(Math.floor(rand() * 10));
  if (roll < 0.45) return noop;
  return seq(randomGear(rand, depth - 1), randomGear(rand, depth - 1));
}

async function behavior(g: Gear<number, number>, input: number) {
  const calls: unknown[] = [];
  const result = await run(g, input, {
    allow: [note],
    policy: {
      judge: (req) => {
        calls.push([req.effect, req.input]);
        return { admit: true };
      },
    },
  });
  return { result, calls };
}

describe("seq laws", () => {
  it("is associative and has noop as both units (200 random trees)", async () => {
    const rand = lcg(7);
    for (let i = 0; i < 200; i++) {
      const [a, b, c] = [0, 1, 2].map(() => randomGear(rand, 3)) as [
        Gear<number, number>,
        Gear<number, number>,
        Gear<number, number>,
      ];
      const x = Math.floor(rand() * 100);
      const left = await behavior(seq(seq(a, b), c), x);
      expect(await behavior(seq(a, seq(b, c)), x)).toEqual(left);
      expect(await behavior(seq(noop, a), x)).toEqual(await behavior(a, x));
      expect(await behavior(seq(a, noop), x)).toEqual(await behavior(a, x));
    }
  });
});
