import { gear } from "../../src/index.ts";

export const a = gear({
  parse: (raw: unknown) => Number(raw),
  run: (n) => n + 1,
});
export const b = gear({
  parse: (raw: unknown) => Number(raw),
  run: (n) => n * 2,
});
