import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  memoryJournal,
  moduleRef,
  runSubmission,
  submission,
  type Entry,
  type Submission,
  type Transport,
} from "../src/index.ts";
import { all, now, remote, shell } from "../src/effects.ts";

const fixture = (name: string) =>
  fileURLToPath(new URL(`./fixtures/${name}.ts`, import.meta.url));
const origin = { machine: "tau", submitter: "minamorl" };

describe("submissions from outside", () => {
  it("runs a module's gear after parsing the outside input", async () => {
    const sub = submission(
      moduleRef(fixture("greet")),
      { name: "Ada" },
      { origin, allow: all },
    );
    const out = await runSubmission(sub, { allow: all });
    expect(out.result).toMatchObject({
      state: "done",
      value: { name: "Ada", greeting: "Hello, Ada!" },
    });
  });

  it("refuses outside input to a gear without parse, without running it", async () => {
    const sub = submission(
      moduleRef(fixture("plain")),
      { n: 1 },
      { origin, allow: all },
    );
    const journal = memoryJournal();
    const out = await runSubmission(sub, { allow: all, journal });
    expect(out.result).toMatchObject({
      state: "denied",
      reason: { code: "no_parse" },
    });
    expect(journal.entries).toHaveLength(0);
  });

  it("refuses invalid input, a changed module and a bad tree path", async () => {
    const ref = moduleRef(fixture("greet"));
    const bad = await runSubmission(
      submission(ref, { name: 3 }, { origin, allow: all }),
      { allow: all },
    );
    expect(bad.result).toMatchObject({
      state: "denied",
      reason: { code: "input_invalid" },
    });
    const changed: Submission = {
      ...submission(ref, { name: "x" }, { origin, allow: all }),
      module: { ...ref, hash: "sha256:0" },
    };
    expect((await runSubmission(changed, { allow: all })).result).toMatchObject(
      {
        reason: { code: "module_hash_mismatch" },
      },
    );
    const path: Submission = {
      ...submission(ref, { name: "x" }, { origin, allow: all }),
      tree: { at: [9] },
    };
    expect((await runSubmission(path, { allow: all })).result).toMatchObject({
      reason: { code: "tree_path_invalid" },
    });
    const junk = await runSubmission({ v: 2 } as unknown as Submission, {
      allow: all,
    });
    expect(junk.result).toMatchObject({
      reason: { code: "submission_invalid" },
    });
  });

  it("authority is the narrower of both sides", async () => {
    const sub = submission(
      moduleRef(fixture("far")),
      { word: "hi", echoed: "", done: false },
      {
        origin,
        allow: [now],
        on: "nowhere",
      },
    );
    const out = await runSubmission(sub, { allow: all });
    expect(out.result).toMatchObject({
      state: "failed",
      error: { code: "outside_authority" },
    });
  });
});

describe("on(site, node)", () => {
  it("runs the subtree on the site as its own run and records it as one effect", async () => {
    const siteJournal = memoryJournal();
    const seen: Submission[] = [];
    const far: Transport = (s) => {
      seen.push(s);
      return runSubmission(s, {
        allow: [shell],
        journal: siteJournal,
        machine: "far",
      });
    };
    const ref = moduleRef(fixture("far"));
    const journal = memoryJournal();
    const out = await runSubmission(
      submission(
        ref,
        { word: "hello", echoed: "", done: false },
        { origin, allow: all },
      ),
      { allow: all, sites: { far }, journal, machine: "tau" },
    );
    expect(out.result).toMatchObject({
      state: "done",
      value: { word: "hello", echoed: "hello", done: true },
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      module: ref,
      tree: { at: [0, 0] },
      origin: { machine: "tau" },
    });
    expect(seen[0]!.authority).toMatchObject({ depth: 3 });
    expect(JSON.stringify(seen[0])).not.toContain("function");

    const receipts = journal.entries.filter(
      (e): e is Extract<Entry, { kind: "receipt" }> => e.kind === "receipt",
    );
    expect(receipts.map((r) => r.tag)).toEqual([remote.tag]);
    const raw = receipts[0]!.raw as {
      result: { state: string };
      run: string;
      receipt: string;
    };
    const remoteReceipts = siteJournal.entries.filter(
      (e) => e.kind === "receipt",
    );
    expect(raw.result.state).toBe("done");
    expect(raw.receipt).toBe(
      (remoteReceipts.at(-1) as Extract<Entry, { kind: "receipt" }>).id,
    );
    expect(remoteReceipts.map((e) => (e as { tag: string }).tag)).toEqual([
      shell.tag,
    ]);
    expect(new Set(siteJournal.entries.map((e) => e.run))).toEqual(
      new Set([raw.run]),
    );
  });

  it("descending spends depth until it is refused", async () => {
    const ref = moduleRef(fixture("far"));
    const out = await runSubmission(
      submission(
        ref,
        { word: "x", echoed: "", done: false },
        { origin, allow: all, depth: 0 },
      ),
      {
        allow: all,
        sites: { far: () => Promise.reject(new Error("must not be called")) },
      },
    );
    expect(out.result).toMatchObject({
      state: "failed",
      error: { code: "depth_exhausted" },
    });
  });

  it("the innermost site wins", async () => {
    const seen: string[] = [];
    const site =
      (name: string): Transport =>
      (s) => {
        seen.push(name);
        return runSubmission(s, { allow: all, sites: { far: site("far") } });
      };
    const ref = moduleRef(fixture("far"));
    const out = await runSubmission(
      submission(
        ref,
        { word: "x", echoed: "", done: false },
        { origin, allow: all, on: "outer" },
      ),
      { allow: all, sites: { outer: site("outer"), far: site("far") } },
    );
    expect(out.result.state).toBe("done");
    expect(seen).toEqual(["outer", "far"]);
  });
});
