import { z } from "zod";
import { gear } from "../../src/index.ts";

export const greet = gear({
  parse: z.object({ name: z.string() }).parse,
  run: ({ name }) => ({ shout: name.toUpperCase() }),
});
