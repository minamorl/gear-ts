import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catch, berylx, defineEffect } from "@minamorl/berylx";
import { describe, expect, it } from "vitest";
import {
  fileJournal,
  fold,
  gear,
  memoryJournal,
  merge,
  on,
  readJournal,
  resume,
  routine,
  run,
  type Entry,
  type Port,
  type Question,
} from "../src/index.ts";
import { now, random, remote } from "../src/effects.ts";

type N = { n: number };
const b = berylx<N>();

const double = defineEffect<Promise<number>, { x: number }>(
  "test.double",
  async (raw) => {
    const v = await raw;
    if (typeof v !== "number") throw new TypeError("double answers a number");
    return v;
  },
);

function counting(
  answer: (x: number, calls: number) => unknown = (x) => x * 2,
) {
  let calls = 0;
  const port: Port = {
    effect: double,
    handle: (payload) => answer((payload as { x: number }).x, ++calls),
  };
  return { port, calls: () => calls };
}

const doubler = b.asyncTask("doubler", async (focus, io) => {
  const v = await io.perform(double, { x: focus.at("n").get() });
  return focus.at("n").set(v);
});

const kinds = (entries: readonly Entry[]) =>
  entries.map((e) =>
    e.kind === "state"
      ? e.state
      : e.kind === "receipt"
        ? `receipt:${e.outcome}`
        : e.kind,
  );

describe("run", () => {
  it("runs a berylx task and ends in one done state with the output", async () => {
    const c = counting();
    const journal = memoryJournal();
    const r = await run(
      gear(doubler),
      { n: 21 },
      { allow: [double], ports: [c.port], journal },
    );
    expect(r).toMatchObject({ state: "done", value: { n: 42 } });
    expect(kinds(journal.entries)).toEqual([
      "submitted",
      "admitted",
      "running",
      "request",
      "receipt:ok",
      "done",
    ]);
    const ticks = journal.entries.map((e) => e.tick);
    expect(ticks).toEqual([...ticks].sort((x, y) => x - y));
    expect(new Set(ticks).size).toBe(ticks.length);
  });

  it("output type comes from the task's return", async () => {
    type Order = { name: string; total: number };
    const summarize = berylx<Order>().task("summarize", (focus) =>
      focus.put("name", focus.at("name").get().toUpperCase()),
    );
    const r = await run(gear(summarize), { name: "ada", total: 2 });
    expect(r).toMatchObject({
      state: "done",
      value: { name: "ADA", total: 2 },
    });
  });

  it("denies an effect outside the allow list, with a denied receipt", async () => {
    const c = counting();
    const journal = memoryJournal();
    const r = await run(gear(doubler), { n: 1 }, { ports: [c.port], journal });
    expect(r.state).toBe("failed");
    if (r.state === "failed") expect(r.error.code).toBe("outside_authority");
    expect(c.calls()).toBe(0);
    expect(kinds(journal.entries)).toEqual([
      "submitted",
      "admitted",
      "running",
      "request",
      "receipt:denied",
      "failed",
    ]);
    const receipt = journal.entries.find((e) => e.kind === "receipt");
    expect(receipt).toMatchObject({
      outcome: "denied",
      error: { details: { admission: "denied" } },
    });
  });

  it("a Catch in the tree cannot swallow a denial", async () => {
    const c = counting();
    const caught = doubler.then(
      Catch.of("swallow", null, {}, (_e, focus) => focus),
    );
    const r = await run(gear(caught), { n: 1 }, { ports: [c.port] });
    expect(r.state).toBe("failed");
  });

  it("the policy judges the run with its origin, then each effect", async () => {
    const c = counting();
    const seen: Question[] = [];
    const policy = {
      judge: (q: Question) => {
        seen.push(q);
        return q.kind === "effect" &&
          q.payload !== null &&
          (q.payload as { x: number }).x > 10
          ? { admit: false as const, code: "too_big", message: "x > 10" }
          : { admit: true as const };
      },
    };
    const origin = { machine: "tau", submitter: "minamorl" };
    const r = await run(
      gear(doubler),
      { n: 11 },
      { allow: [double], ports: [c.port], policy, origin },
    );
    expect(r).toMatchObject({ state: "failed", error: { code: "too_big" } });
    expect(seen[0]).toMatchObject({ kind: "run", origin });
    expect(seen[1]).toMatchObject({
      kind: "effect",
      tag: "test.double",
      origin,
    });
    const refused = await run(
      gear(doubler),
      { n: 1 },
      {
        allow: [double],
        ports: [c.port],
        policy: {
          judge: (q) =>
            q.kind === "run"
              ? { admit: false, message: "closed" }
              : { admit: true },
        },
      },
    );
    expect(refused).toMatchObject({
      state: "denied",
      reason: { code: "denied_by_policy" },
    });
    expect(c.calls()).toBe(0);
  });

  it("counts the budget at effect start", async () => {
    const c = counting();
    const twice = doubler.then(doubler);
    const r = await run(
      gear(twice),
      { n: 1 },
      { allow: [double], ports: [c.port], budget: 1 },
    );
    expect(r).toMatchObject({
      state: "failed",
      error: { code: "budget_exhausted" },
    });
    expect(c.calls()).toBe(1);
  });

  it("a failing port leaves an error receipt and the run fails", async () => {
    const c = counting(() => {
      throw new Error("boom");
    });
    const journal = memoryJournal();
    const r = await run(
      gear(doubler),
      { n: 1 },
      { allow: [double], ports: [c.port], journal },
    );
    expect(r.state).toBe("failed");
    expect(kinds(journal.entries)).toContain("receipt:error");
  });

  it("checks the external answer with the effect's decoder inside the handler", async () => {
    const c = counting(() => "not a number");
    const journal = memoryJournal();
    const r = await run(
      gear(doubler),
      { n: 1 },
      { allow: [double], ports: [c.port], journal },
    );
    expect(r).toMatchObject({ state: "failed", error: { code: "TypeError" } });
    const receipt = journal.entries.find((e) => e.kind === "receipt");
    expect(receipt).toMatchObject({ outcome: "error", raw: "not a number" });
  });

  it("chains receipts in completion order, with structured grounds", async () => {
    const c = counting();
    const journal = memoryJournal();
    await run(
      gear(doubler.then(doubler)),
      { n: 1 },
      { allow: [double], ports: [c.port], journal },
    );
    const receipts = journal.entries.filter((e) => e.kind === "receipt");
    expect(receipts).toHaveLength(2);
    const [first, second] = receipts as Extract<Entry, { kind: "receipt" }>[];
    expect(first!.prev).toBeNull();
    expect(second!.prev).toBe(first!.id);
    expect(first!.grounds).toMatchObject({
      authority: { allow: ["test.double"] },
      verdict: { admit: true },
    });
  });

  it("joins every parallel branch even when one fails", async () => {
    const c = counting((x) => {
      if (x === 0) throw new Error("left fails");
      return x * 2;
    });
    const left = b.asyncTask("left", async (focus, io) =>
      focus.at("n").set(await io.perform(double, { x: 0 })),
    );
    const right = b.asyncTask("right", async (focus, io) =>
      focus.at("n").set(await io.perform(double, { x: 5 })),
    );
    const r = await run(
      gear(left.par(right)),
      { n: 0 },
      { allow: [double], ports: [c.port] },
    );
    expect(r.state).toBe("failed");
    expect(c.calls()).toBe(2);
  });

  it("random is seeded per run and now is recorded", async () => {
    const roll = b.asyncTask("roll", async (focus, io) => {
      const x = await io.perform(random);
      const t = await io.perform(now);
      expect(t).toMatch(/Z$/);
      return focus.at("n").set(x);
    });
    const a = await run(
      gear(roll),
      { n: 0 },
      { allow: [random, now], seed: 7 },
    );
    const a2 = await run(
      gear(roll),
      { n: 0 },
      { allow: [random, now], seed: 7 },
    );
    const c = await run(
      gear(roll),
      { n: 0 },
      { allow: [random, now], seed: 8 },
    );
    expect(
      a.state === "done" && a2.state === "done" && a.value.n === a2.value.n,
    ).toBe(true);
    expect(
      a.state === "done" && c.state === "done" && a.value.n !== c.value.n,
    ).toBe(true);
  });

  it("suspends at an effect and resumes from the journal without redoing recorded effects", async () => {
    let ready = false;
    const waits: Port = {
      effect: defineEffect<Promise<string>, undefined>(
        "test.approval",
        async (raw) => String(await raw),
      ),
      handle: (_p, ctx) =>
        ready ? "approved" : ctx.suspend("waiting for approval"),
    };
    const c = counting();
    const approve = b.asyncTask("approve", async (focus, io) => {
      await io.perform(waits.effect, undefined);
      return focus;
    });
    const g = gear(doubler.then(approve).then(doubler));
    const journal = memoryJournal();
    const allow = [double, waits.effect];
    const first = await run(
      g,
      { n: 1 },
      { allow, ports: [c.port, waits], journal },
    );
    expect(first.state).toBe("suspended");
    expect(c.calls()).toBe(1);
    ready = true;
    const second = await resume(g, journal.entries, {
      allow,
      ports: [c.port, waits],
      journal,
    });
    expect(second).toMatchObject({
      state: "done",
      run: first.run,
      value: { n: 4 },
    });
    expect(c.calls()).toBe(2);
    expect(
      kinds(journal.entries).filter(
        (k) => !k.startsWith("receipt") && k !== "request",
      ),
    ).toEqual([
      "submitted",
      "admitted",
      "running",
      "suspended",
      "running",
      "done",
    ]);
    expect(fold(journal.entries).get(first.run)).toMatchObject({
      state: "done",
      effects: 4,
    });
  });

  it("raises a replay mismatch instead of reading back silently", async () => {
    const c = counting();
    const journal = memoryJournal();
    const pause: Port = {
      effect: defineEffect<Promise<null>, undefined>(
        "test.pause",
        async () => null,
      ),
      handle: (_p, ctx) => ctx.suspend("pause"),
    };
    const stop = b.asyncTask("stop", async (focus, io) => {
      await io.perform(pause.effect, undefined);
      return focus;
    });
    const allow = [double, pause.effect];
    await run(
      gear(doubler.then(stop)),
      { n: 1 },
      { allow, ports: [c.port, pause], journal },
    );
    const other = b.asyncTask("other", async (focus, io) =>
      focus.at("n").set(await io.perform(double, { x: 99 })),
    );
    const r = await resume(gear(other.then(stop)), journal.entries, {
      allow,
      ports: [c.port, pause],
    });
    expect(r).toMatchObject({
      state: "failed",
      error: { code: "replay_mismatch" },
    });
  });

  it("refuses replay when the writer module hash differs, and does not read old journals", async () => {
    const c = counting();
    const journal = memoryJournal();
    const g = gear(doubler);
    const root = g.node;
    await run(
      g,
      { n: 1 },
      {
        allow: [double],
        ports: [c.port],
        journal,
        module: { ref: { path: "/p.ts", hash: "sha256:a" }, root },
      },
    );
    const suspendedCopy = journal.entries.filter(
      (e) => e.kind !== "state" || e.state !== "done",
    );
    const r = await resume(g, suspendedCopy, {
      allow: [double],
      ports: [c.port],
      module: { ref: { path: "/p.ts", hash: "sha256:b" }, root },
    });
    expect(r).toMatchObject({
      state: "failed",
      error: { code: "replay_refused" },
    });
    const legacy = await resume(g, [{ kind: "state" } as unknown as Entry], {});
    expect(legacy).toMatchObject({
      state: "failed",
      error: { code: "journal_unreadable" },
    });
  });

  it("an aborted signal suspends the run at its next effect", async () => {
    const c = counting();
    const ac = new AbortController();
    ac.abort();
    const r = await run(
      gear(doubler),
      { n: 1 },
      { allow: [double], ports: [c.port], signal: ac.signal },
    );
    expect(r).toMatchObject({
      state: "suspended",
      reason: { code: "interrupted" },
    });
    expect(c.calls()).toBe(0);
  });

  it("writes the journal as line-delimited JSON and reads it back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gear-journal-"));
    const path = join(dir, "run.jsonl");
    const j = fileJournal(path);
    if (!j.ok || !j.sink) throw new Error("journal");
    await run(
      gear(doubler),
      { n: 2 },
      { allow: [double], ports: [counting().port], journal: j.sink },
    );
    const text = readFileSync(path, "utf8");
    expect(
      text
        .trim()
        .split("\n")
        .every((l) => JSON.parse(l).v === 1),
    ).toBe(true);
    const back = readJournal(text);
    expect(back.ok && back.entries.length).toBe(6);
    writeFileSync(path, `${text}{not json\n`);
    const broken = fileJournal(path);
    expect(broken).toMatchObject({ ok: false, line: 7 });
  });

  it("refuses siblings that place the same node on two sites", async () => {
    const r = await run(
      gear(on("a", doubler).par(on("b", doubler))),
      { n: 1 },
      { allow: [remote] },
    );
    expect(r).toMatchObject({
      state: "denied",
      reason: { code: "placement_conflict" },
    });
  });

  it("on() outside a module fails instead of guessing what to send", async () => {
    const r = await run(
      gear(on("far", doubler)),
      { n: 1 },
      { allow: [remote, double] },
    );
    expect(r).toMatchObject({
      state: "failed",
      error: { code: "remote_needs_module" },
    });
  });
});

describe("the run's life", () => {
  const allowed = new Set([
    "submitted>admitted",
    "submitted>denied",
    "admitted>running",
    "running>suspended",
    "suspended>running",
    "running>done",
    "running>failed",
  ]);

  it("moves only along submitted → admitted | denied → running → suspended ⇄ running → done | failed", async () => {
    const journal = memoryJournal();
    let ready = false;
    const gatePort: Port = {
      effect: defineEffect<Promise<string>, undefined>(
        "test.gate",
        async (raw) => String(await raw),
      ),
      handle: (_p, ctx) => (ready ? "open" : ctx.suspend("closed")),
    };
    const waiting = b.asyncTask("waiting", async (focus, io) => {
      await io.perform(gatePort.effect, undefined);
      return focus;
    });
    const c = counting();
    const allow = [double, gatePort.effect];
    const ports = [c.port, gatePort];
    await run(gear(doubler), { n: 1 }, { allow, ports, journal });
    await run(gear(doubler), { n: 1 }, { ports, journal });
    await run(
      gear(doubler),
      { n: 1 },
      {
        allow,
        ports,
        journal,
        policy: {
          judge: (q) =>
            q.kind === "run"
              ? { admit: false, message: "no" }
              : { admit: true },
        },
      },
    );
    const first = await run(gear(waiting), { n: 1 }, { allow, ports, journal });
    ready = true;
    await resume(
      gear(waiting),
      journal.entries.filter((e) => e.run === first.run),
      { allow, ports, journal },
    );

    const byRun = new Map<string, string[]>();
    for (const e of journal.entries) {
      if (e.kind === "state")
        byRun.set(e.run, [...(byRun.get(e.run) ?? []), e.state]);
    }
    expect(byRun.size).toBe(4);
    for (const states of byRun.values()) {
      for (let i = 1; i < states.length; i++) {
        expect(allowed).toContain(`${states[i - 1]}>${states[i]}`);
      }
      expect(["denied", "done", "failed"]).toContain(states.at(-1));
    }
  });
});

describe("gear values", () => {
  it("a gear of a gear flattens to one gear, and merge returns a gear", async () => {
    const parse = (raw: unknown) => raw as N;
    const g = gear(doubler, { parse });
    const again = gear(g);
    expect(again.node).toBe(g.node);
    expect(again.parse).toBe(parse);
    const inc = b.task("inc", (focus) => focus.at("n").update((n) => n + 1));
    const m = merge(
      gear(inc, { parse }),
      gear(
        b.task("noop", (f) => f),
        { parse },
      ),
    );
    expect(m.kind).toBe("gear");
    expect(m.parse).toBe(parse);
    expect(await run(m, { n: 1 })).toMatchObject({
      state: "done",
      value: { n: 2 },
    });
  });

  it("a routine made from a journal performs the same effects through the same gate", async () => {
    const c = counting();
    const journal = memoryJournal();
    await run(
      gear(doubler.then(doubler)),
      { n: 1 },
      { allow: [double], ports: [c.port], journal },
    );
    const again = routine<N>(journal.entries, [double]);
    const denied = await run(again, { n: 0 }, { ports: [c.port] });
    expect(denied.state).toBe("failed");
    const r = await run(again, { n: 0 }, { allow: [double], ports: [c.port] });
    expect(r).toMatchObject({ state: "done", value: { n: 0 } });
    expect(c.calls()).toBe(4);
  });
});
