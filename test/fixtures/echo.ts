import { z } from "zod";
import { gear } from "../../src/index.ts";
import { shell } from "../../src/effects.ts";

export const echo = gear({
  parse: z.object({ text: z.string() }).parse,
  run: async ({ text }, io) => {
    const { stdout } = await io(shell, { argv: ["printf", "%s", text] });
    return { echoed: stdout };
  },
});
