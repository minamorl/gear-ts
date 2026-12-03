import { describe, expect, it } from "vitest";
import {
  finish,
  intake,
  machine,
  pending,
  pickup,
  unfinished,
  type Submission,
} from "../src/index.ts";

const sub = (depth = 4): Submission => ({
  v: 1,
  module: { path: "/p.ts", hash: "sha256:x" },
  input: {},
  tree: { at: [] },
  origin: { machine: "tau", submitter: "minamorl" },
  authority: { allow: [], depth, budget: null },
  trace_id: "t",
});

describe("machine", () => {
  it("takes submissions in, then each step picks one up", () => {
    let m = machine();
    const a = intake(m, sub());
    if (!a.ok) throw new Error("intake");
    m = a.record;
    const b = intake(m, sub());
    if (!b.ok) throw new Error("intake");
    m = b.record;
    expect([a.ticket, b.ticket]).toEqual([1, 2]);
    expect(pending(m)).toEqual([1, 2]);
    const p = pickup(m);
    m = p!.record;
    expect(p!.ticket).toBe(1);
    expect(unfinished(m)).toEqual([1]);
    const before = m.entries.length;
    m = finish(m, 1, { state: "done", run: "r", value: null }).record;
    expect(m.entries.length).toBe(before + 1);
    expect(unfinished(m)).toEqual([]);
  });

  it("a rebuilt machine continues the ticket numbers from its record", () => {
    let m = machine();
    for (let i = 0; i < 3; i++) {
      const r = intake(m, sub());
      if (r.ok) m = r.record;
    }
    const rebuilt = machine(4, JSON.parse(JSON.stringify(m.entries)));
    const r = intake(rebuilt, sub());
    expect(r.ok && r.ticket).toBe(4);
    expect(pending(rebuilt)).toEqual([1, 2, 3]);
  });

  it("bounds the depth a submission may carry", () => {
    expect(intake(machine(2), sub(3))).toMatchObject({
      ok: false,
      reason: { code: "depth_out_of_bounds" },
    });
    expect(intake(machine(2), sub(2)).ok).toBe(true);
  });
});
