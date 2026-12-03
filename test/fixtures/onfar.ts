import { z } from "zod";
import { gear, on } from "../../src/index.ts";

export const onfar = on(
  "far",
  gear({
    parse: z.object({ n: z.number() }).parse,
    run: ({ n }) => n + 1,
  }),
);
