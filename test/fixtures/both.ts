import { z } from "zod";
import { gear, par } from "../../src/index.ts";

const left = gear({
  parse: z.object({ n: z.coerce.number() }).parse,
  run: ({ n }) => ({ type: typeof n, plus1: n + 1 }),
});
const right = gear({
  parse: z.object({ n: z.coerce.number() }).parse,
  run: ({ n }) => n * 2,
});

export const both = par(left, right);
