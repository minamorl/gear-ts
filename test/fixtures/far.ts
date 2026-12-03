import { berylx } from "@minamorl/berylx";
import { z } from "zod";
import { gear, on } from "../../src/index.ts";
import { shell } from "../../src/effects.ts";

type Job = { word: string; echoed: string; done: boolean };
const b = berylx<Job>();

const echo = b.asyncTask("echo", async (focus, io) => {
  const r = await io.perform(shell, { argv: ["echo", focus.at("word").get()] });
  return focus.put("echoed", r.stdout.trim());
});
const mark = b.task("mark", (focus) => focus.put("done", true));

export default gear(on("far", echo).then(mark), {
  parse: z.object({ word: z.string(), echoed: z.string(), done: z.boolean() })
    .parse,
});
