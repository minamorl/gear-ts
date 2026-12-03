import { Focus, Task, berylx, type AsyncTask } from "@minamorl/berylx";
import { describe, expectTypeOf, it } from "vitest";
import { z } from "zod";
import {
  cron,
  gear,
  on,
  run,
  type Gear,
  type RunResult,
} from "../src/index.ts";
import { shell } from "../src/effects.ts";

type Order = { user: string; total: number };
type Summary = { label: string; count: number };

describe("types", () => {
  it("input comes from the lay type and output from the task's return", () => {
    const summarize = Task.of("summarize", (focus: Focus<Order, []>) =>
      Focus.of<Summary>({
        label: focus.at("user").get(),
        count: focus.at("total").get(),
      }),
    );
    const tag = berylx<Summary>().task("tag", (focus) =>
      focus.put("tagged", true),
    );
    expectTypeOf(gear(summarize)).toEqualTypeOf<Gear<Order, Summary>>();
    expectTypeOf(gear(summarize.then(tag))).toEqualTypeOf<
      Gear<Order, Summary & { tagged: boolean }>
    >();
    // @ts-expect-error The next node reads the previous node's output.
    summarize.then(summarize);
  });

  it("a parse decides the input type of outside values", () => {
    type Repo = { repo: string };
    const t = berylx<Repo>().asyncTask("status", async (focus, io) => {
      const r = await io.perform(shell, { argv: ["true"] });
      expectTypeOf(r.code).toEqualTypeOf<number>();
      return focus;
    });
    const g = gear(t, { parse: z.object({ repo: z.string() }).parse });
    expectTypeOf(g).toEqualTypeOf<Gear<{ repo: string }, Repo>>();
    expectTypeOf(run(g, { repo: "/srv/x" })).toEqualTypeOf<
      Promise<RunResult<Repo>>
    >();
  });

  it("cron and on return berylx nodes over their child's input and output", () => {
    const t = berylx<Summary>().task("t", (f) => f);
    const c: AsyncTask<Summary, Summary> = cron({ at: "0 3 * * *" }, t);
    const o: AsyncTask<Summary, Summary> = on("vultr", t);
    expectTypeOf(gear(c.then(o))).toEqualTypeOf<Gear<Summary, Summary>>();
    const tag = berylx<Summary>().task("tag", (f) => f.put("tagged", true));
    expectTypeOf(cron({ at: "0 3 * * *" }, on("vultr", tag))).toEqualTypeOf<
      AsyncTask<Summary, Summary & { tagged: boolean }>
    >();
    // @ts-expect-error A node over another state does not compose.
    c.then(berylx<Order>().task("other", (f) => f));
  });
});
