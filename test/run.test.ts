import { describe, expect, it } from "vitest";
import { now, random, remote } from "../src/effects.ts";
import {
  effect,
  gear,
  machine,
  memoryJournal,
  on,
  par,
  readJournal,
  routine,
  run,
  view,
  type JournalRecord,
  type Sites,
} from "../src/index.ts";

const fetchUser = effect("test.user", (input: { id: number }) => ({
  id: input.id,
  name: `user${input.id}`,
}));
const explode = effect("test.explode", (_input: void): number => {
  throw new Error("kaput");
});

const lookup = gear({
  run: async ({ id }: { id: number }, io) => {
    const user = await io(fetchUser, { id });
    return user.name;
  },
});

function records(lines: readonly string[]): readonly JournalRecord[] {
  const read = readJournal(lines);
  if (!read.ok) throw new Error(read.code);
  return read.records;
}

const program = {
  module: { path: "/p/m.ts", hash: "h1" },
  export: "g",
  at: [],
} as const;

describe("admission", () => {
  it("allows effects only by value", async () => {
    expect(await run(lookup, { id: 1 }, { allow: [fetchUser] })).toEqual({
      state: "done",
      value: "user1",
    });
    const r = await run(lookup, { id: 1 }, { allow: [] });
    expect(r).toMatchObject({
      state: "denied",
      reason: { code: "not_allowed" },
    });
  });

  it("treats a same-named different effect as not allowed", async () => {
    const impostor = effect("test.user", () => ({ id: 0, name: "x" }));
    const r = await run(lookup, { id: 1 }, { allow: [impostor] });
    expect(r).toMatchObject({
      state: "denied",
      reason: { code: "not_allowed" },
    });
  });

  it("asks the policy within the ceiling and passes the origin", async () => {
    const seen: string[] = [];
    const r = await run(
      lookup,
      { id: 2 },
      {
        allow: [fetchUser],
        origin: { machine: "m1", user: "alice" },
        policy: {
          judge: (req) => {
            seen.push(`${req.origin.machine}/${req.origin.user}/${req.effect}`);
            return req.origin.user === "alice"
              ? { admit: false, reason: "not_today" }
              : { admit: true };
          },
        },
      },
    );
    expect(seen).toEqual(["m1/alice/test.user"]);
    expect(r).toMatchObject({ state: "denied", reason: { code: "not_today" } });
  });

  it("stays denied even if the gear catches the denial", async () => {
    const sneaky = gear({
      run: async (_: void, io) => {
        try {
          await io(fetchUser, { id: 1 });
        } catch {
          return "carried on";
        }
        return "unreachable";
      },
    });
    const r = await run(sneaky, undefined, { allow: [] });
    expect(r.state).toBe("denied");
  });

  it("counts the budget at effect start", async () => {
    const twice = gear({
      run: async (_: void, io) => {
        await io(fetchUser, { id: 1 });
        await io(fetchUser, { id: 2 });
        return "both";
      },
    });
    const journal = memoryJournal();
    const r = await run(twice, undefined, {
      allow: [fetchUser],
      budget: 1,
      journal,
    });
    expect(r).toMatchObject({
      state: "denied",
      reason: { code: "budget_exhausted" },
    });
    const kinds = records(journal.lines)
      .filter((x) => x.t === "receipt")
      .map((x) => (x.t === "receipt" ? x.outcome.kind : ""));
    expect(kinds).toEqual(["value", "denied"]);
  });

  it("denies, not fails, when parallel branches race for the last budget unit", async () => {
    let calls = 0;
    const counted = effect("test.count", (_input: void) => ++calls);
    const branch = gear({
      run: async (_: void, io) => {
        try {
          return await io(counted);
        } catch (error) {
          return { caught: (error as { code: string }).code };
        }
      },
    });
    const slowPolicy = {
      judge: async () => {
        await new Promise((r) => setTimeout(r, 5));
        return { admit: true } as const;
      },
    };
    const r = await run(par(branch, branch), undefined, {
      allow: [counted],
      budget: 1,
      policy: slowPolicy,
    });
    expect(r).toMatchObject({
      state: "denied",
      reason: { code: "budget_exhausted" },
    });
    expect(calls).toBe(1);
  });

  it("refuses two different effects with one name", async () => {
    const twin = effect("test.user", () => ({ id: 0, name: "" }));
    const r = await run(lookup, { id: 1 }, { allow: [fetchUser, twin] });
    expect(r).toMatchObject({
      state: "failed",
      error: { code: "duplicate_effect" },
    });
  });
});

describe("receipts", () => {
  it("records every effect with grounds, chained by predecessor", async () => {
    const two = gear({
      run: async (_: void, io) => [
        await io(fetchUser, { id: 1 }),
        await io(fetchUser, { id: 2 }),
      ],
    });
    const journal = memoryJournal();
    await run(two, undefined, { allow: [fetchUser], journal });
    const rs = records(journal.lines);
    const receipts = rs.filter((r) => r.t === "receipt");
    expect(receipts).toHaveLength(2);
    const [first, second] = receipts as [
      Extract<JournalRecord, { t: "receipt" }>,
      Extract<JournalRecord, { t: "receipt" }>,
    ];
    expect(first.prev).toBeNull();
    expect(second.prev).toBe(first.id);
    expect(first.grounds).toMatchObject({
      admission: { admit: true },
      authority: { allow: ["test.user"] },
    });
    expect(rs[0]?.t).toBe("run");
    expect(rs.at(-1)?.t).toBe("end");
    expect(view(rs)).toMatchObject({
      state: "done",
      receipts: 2,
      last: second.id,
    });
  });

  it("records a failed effect and lets the gear handle it", async () => {
    const careful = gear({
      run: async (_: void, io) => {
        try {
          return await io(explode);
        } catch (error) {
          return (error as { code: string }).code;
        }
      },
    });
    const journal = memoryJournal();
    const r = await run(careful, undefined, { allow: [explode], journal });
    expect(r).toEqual({ state: "done", value: "effect_error" });
    const receipt = records(journal.lines).find((x) => x.t === "receipt");
    expect(receipt).toMatchObject({
      outcome: { kind: "error", error: { message: "kaput" } },
    });
  });

  it("orders the chain by completion across parallel branches", async () => {
    const wait = effect("test.wait", async (ms: number) => {
      await new Promise((r) => setTimeout(r, ms));
      return ms;
    });
    const slow = gear({ run: (_: void, io) => io(wait, 40) });
    const fast = gear({ run: (_: void, io) => io(wait, 5) });
    const journal = memoryJournal();
    await run(par(slow, fast), undefined, { allow: [wait], journal });
    const receipts = records(journal.lines).filter((r) => r.t === "receipt");
    expect(receipts.map((r) => (r.t === "receipt" ? r.input : null))).toEqual([
      5, 40,
    ]);
  });
});

describe("journal and replay", () => {
  const counting = machine({
    init: (n: number) => ({ i: 0, n, sum: 0 }),
    step: async (s, _e, io) => {
      if (s.i === s.n) return { done: s.sum };
      const u = await io(fetchUser, { id: s.i });
      return { next: { ...s, i: s.i + 1, sum: s.sum + u.id } };
    },
  });

  it("suspends at maxTicks and resumes from the journal without repeating effects", async () => {
    let calls = 0;
    const counted = effect("test.user", (input: { id: number }) => {
      calls += 1;
      return { id: input.id, name: "" };
    });
    const g = machine({
      init: (n: number) => ({ i: 0, n, sum: 0 }),
      step: async (s, _e, io) => {
        if (s.i === s.n) return { done: s.sum };
        const u = await io(counted, { id: s.i });
        return { next: { ...s, i: s.i + 1, sum: s.sum + u.id } };
      },
    });
    const journal = memoryJournal();
    const first = await run(g, 4, { allow: [counted], journal, maxTicks: 2 });
    expect(first).toEqual({ state: "suspended" });
    expect(calls).toBe(2);
    const second = await run(g, 4, { allow: [counted], journal });
    expect(second).toEqual({ state: "done", value: 6 });
    expect(calls).toBe(4);
    const again = await run(g, 4, { allow: [counted], journal });
    expect(again).toEqual(second);
    expect(calls).toBe(4);
  });

  it("refuses to replay a journal written by another module", async () => {
    const journal = memoryJournal();
    await run(counting, 1, { allow: [fetchUser], journal, program });
    const r = await run(counting, 1, {
      allow: [fetchUser],
      journal,
      program: { ...program, module: { path: "/p/m.ts", hash: "h2" } },
    });
    expect(r).toMatchObject({
      state: "failed",
      error: { code: "replay_refused" },
    });
  });

  it("detects a recorded call that differs in payload", async () => {
    const journal = memoryJournal();
    await run(counting, 2, { allow: [fetchUser], journal, maxTicks: 1 });
    const changed = machine({
      init: (n: number) => ({ i: 0, n, sum: 0 }),
      step: async (s, _e, io) => {
        if (s.i === s.n) return { done: s.sum };
        const u = await io(fetchUser, { id: s.i + 100 });
        return { next: { ...s, i: s.i + 1, sum: s.sum + u.id } };
      },
    });
    const r = await run(changed, 2, { allow: [fetchUser], journal });
    expect(r).toMatchObject({
      state: "failed",
      error: {
        code: "replay_mismatch",
        details: {
          call: "/:0.0",
          recorded: { input: { id: 0 } },
          current: { input: { id: 100 } },
        },
      },
    });
  });

  it("detects a different input on resume", async () => {
    const journal = memoryJournal();
    await run(counting, 3, { allow: [fetchUser], journal, maxTicks: 1 });
    const r = await run(counting, 4, { allow: [fetchUser], journal });
    expect(r).toMatchObject({
      state: "failed",
      error: { code: "replay_mismatch" },
    });
  });

  it("does not read back legacy or unreadable journals", async () => {
    const legacy = memoryJournal(['{"type":"something-old"}']);
    expect(
      await run(counting, 1, { allow: [fetchUser], journal: legacy }),
    ).toMatchObject({ state: "failed", error: { code: "legacy_journal" } });
    const journal = memoryJournal();
    await run(counting, 1, { allow: [fetchUser], journal, maxTicks: 1 });
    const broken = memoryJournal([...journal.lines, "{not json"]);
    expect(
      await run(counting, 1, { allow: [fetchUser], journal: broken }),
    ).toMatchObject({
      state: "failed",
      error: { code: "journal_unreadable", details: { line: 4 } },
    });
  });

  it("returns values as journaled JSON so live and replay agree", async () => {
    const dated = effect("test.date", (_input: void) => ({
      when: "2026-01-01",
      n: 1,
    }));
    const g = gear({ run: (_: void, io) => io(dated) });
    expect(await run(g, undefined, { allow: [dated] })).toEqual({
      state: "done",
      value: { n: 1, when: "2026-01-01" },
    });
  });

  it("seeds randomness per run and per call", async () => {
    const g = gear({
      run: async (_: void, io) => [await io(random), await io(random)],
    });
    const a = await run(g, undefined, { allow: [random], seed: "s" });
    const b = await run(g, undefined, { allow: [random], seed: "s" });
    const c = await run(g, undefined, { allow: [random], seed: "t" });
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    if (a.state === "done") expect(a.value[0]).not.toBe(a.value[1]);
  });

  it("records the clock reading as an external result", async () => {
    const g = gear({ run: (_: void, io) => io(now) });
    const journal = memoryJournal();
    const r = await run(g, undefined, { allow: [now], journal });
    const receipt = records(journal.lines).find((x) => x.t === "receipt");
    expect(r.state === "done" && receipt?.t === "receipt").toBe(true);
    if (r.state === "done" && receipt?.t === "receipt")
      expect(receipt.outcome).toEqual({ kind: "value", value: r.value });
  });

  it("turns a journal back into a routine that runs through the same gate", async () => {
    const journal = memoryJournal();
    await run(counting, 3, { allow: [fetchUser], journal });
    const r = routine(journal.lines, [fetchUser]);
    if (!("gear" in r)) throw new Error(r.code);
    expect(await run(r, undefined, { allow: [fetchUser] })).toEqual({
      state: "done",
      value: [
        { id: 0, name: "user0" },
        { id: 1, name: "user1" },
        { id: 2, name: "user2" },
      ],
    });
    expect((await run(r, undefined, { allow: [] })).state).toBe("denied");
  });
});

describe("placement", () => {
  const echo = gear({ run: (x: { v: number }) => x.v });

  function fakeSites(reply: unknown, sent: unknown[] = []): Sites {
    return {
      self: "here",
      resolve: (site) =>
        site === "dup"
          ? ["a", "b"]
          : site === "here"
            ? ["here"]
            : site === "far"
              ? ["far"]
              : [],
      send: async (machine, submission) => {
        sent.push({ machine, submission });
        return reply as never;
      },
    };
  }

  it("refuses an unresolved or ambiguous site instead of running anywhere", async () => {
    const sites = fakeSites(null);
    expect(
      await run(on("nowhere", echo), { v: 1 }, { allow: [], sites }),
    ).toMatchObject({
      state: "denied",
      reason: { code: "site_unresolved" },
    });
    expect(
      await run(on("dup", echo), { v: 1 }, { allow: [], sites }),
    ).toMatchObject({
      state: "denied",
      reason: { code: "site_ambiguous" },
    });
    expect(await run(on("far", echo), { v: 1 }, { allow: [] })).toMatchObject({
      state: "denied",
      reason: { code: "site_unresolved" },
    });
  });

  it("runs in place when the site is this machine", async () => {
    expect(
      await run(
        on("here", echo),
        { v: 3 },
        { allow: [], sites: fakeSites(null) },
      ),
    ).toEqual({
      state: "done",
      value: 3,
    });
  });

  it("records a remote subtree as one effect and replays the recorded result", async () => {
    const sent: unknown[] = [];
    const reply = {
      result: { state: "done", value: 9 },
      run: "R1",
      receipt: "C1",
    };
    const journal = memoryJournal();
    const g = par(echo, on("far", echo));
    const opts = {
      allow: [remote],
      sites: fakeSites(reply, sent),
      journal,
      program: { module: { path: "/p/m.ts", hash: "h" }, export: "g", at: [] },
      depth: 2,
    };
    expect(await run(g, { v: 1 }, opts)).toEqual({
      state: "done",
      value: [1, 9],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      machine: "far",
      submission: {
        at: [1, 0],
        export: "g",
        input: { v: 1 },
        shape: { gear: "machine" },
        authority: { depth: 1, allow: ["gear.remote"] },
      },
    });
    const receipt = records(journal.lines).find((r) => r.t === "receipt");
    expect(receipt).toMatchObject({
      effect: "gear.remote",
      outcome: {
        kind: "value",
        value: { result: { value: 9 }, run: "R1", receipt: "C1" },
      },
    });
    // replay: drop the end record and run again; nothing is sent
    const replayed = memoryJournal(journal.lines.slice(0, -1));
    expect(await run(g, { v: 1 }, { ...opts, journal: replayed })).toEqual({
      state: "done",
      value: [1, 9],
    });
    expect(sent).toHaveLength(1);
  });

  it("bounds descent by depth and needs the module to leave the machine", async () => {
    const sites = fakeSites({
      result: { state: "done", value: 0 },
      run: "",
      receipt: null,
    });
    expect(
      await run(
        on("far", echo),
        { v: 1 },
        {
          allow: [remote],
          sites,
          depth: 0,
          program: { module: { path: "/p", hash: "h" }, export: "g", at: [] },
        },
      ),
    ).toMatchObject({ state: "denied", reason: { code: "depth_exhausted" } });
    expect(
      await run(on("far", echo), { v: 1 }, { allow: [remote], sites }),
    ).toMatchObject({
      state: "failed",
      error: { code: "no_module_ref" },
    });
  });

  it("gates the remote hand-off like any effect", async () => {
    const sites = fakeSites({
      result: { state: "done", value: 0 },
      run: "",
      receipt: null,
    });
    expect(
      await run(
        on("far", echo),
        { v: 1 },
        {
          allow: [],
          sites,
          program: { module: { path: "/p", hash: "h" }, export: "g", at: [] },
        },
      ),
    ).toMatchObject({ state: "denied", reason: { code: "not_allowed" } });
  });
});
