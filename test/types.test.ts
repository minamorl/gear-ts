import { describe, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { shell } from "../src/effects.ts";
import {
  cron,
  gear,
  machine,
  on,
  par,
  run,
  seq,
  type Gear,
  type Result,
} from "../src/index.ts";

// These checks run in `npm run typecheck` (tsc -p test). The vitest bodies are trivial.

const greet = gear({
  parse: z.object({ name: z.string() }).parse,
  run: ({ name }) => ({ shout: name.toUpperCase() }),
});

const status = gear({
  run: async ({ repo }: { repo: string }, io) => {
    const { stdout } = await io(shell, {
      argv: ["git", "-C", repo, "status", "--short"],
    });
    expectTypeOf(stdout).toEqualTypeOf<string>();
    return { dirty: stdout !== "" };
  },
});

const counter = machine({
  init: ({ limit }: { limit: number }) => ({ n: 0, limit }),
  step: (s, _event: { tick: number }) =>
    s.n + 1 >= s.limit ? { done: s.n + 1 } : { next: { ...s, n: s.n + 1 } },
});

const report = gear({ run: ({ dirty }: { dirty: boolean }) => ({ dirty }) });

describe("types", () => {
  it("infers input from parse and output from the return value", () => {
    expectTypeOf(greet).toEqualTypeOf<
      Gear<{ name: string }, { shout: string }>
    >();
    expectTypeOf(status).toEqualTypeOf<
      Gear<{ repo: string }, { dirty: boolean }>
    >();
    expectTypeOf(counter).toEqualTypeOf<Gear<{ limit: number }, number>>();
  });

  it("types composition", () => {
    const nightly = cron(
      { at: "0 3 * * *", tz: "Asia/Tokyo", overlap: "skip" },
      on("vultr", seq(status, report)),
    );
    expectTypeOf(nightly).toEqualTypeOf<
      Gear<{ repo: string }, { dirty: boolean }>
    >();
    const both = par(greet, counter);
    expectTypeOf(both).toEqualTypeOf<
      Gear<{ name: string } & { limit: number }, [{ shout: string }, number]>
    >();
    // @ts-expect-error greet's output does not fit status's input
    seq(greet, status);
  });

  it("types run's input and result", () => {
    const r = run(greet, { name: "Ada" }, { allow: [] });
    expectTypeOf(r).toEqualTypeOf<Promise<Result<{ shout: string }>>>();
    // @ts-expect-error the input must match the parse result
    void run(greet, { name: 1 }, { allow: [] });
    // @ts-expect-error effects are allowed by value, never by string
    void run(greet, { name: "Ada" }, { allow: ["gear.shell"] });
  });
});
