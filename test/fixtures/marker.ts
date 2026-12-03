import { writeFileSync } from "node:fs";
import { gear } from "../../src/index.ts";

// Top-level code with a visible trace: it must not run for a refused submission.
const marker = process.env.GEAR_TEST_MARKER;
if (marker !== undefined) writeFileSync(marker, "ran");

export const g = gear({
  parse: (raw: unknown) => String(raw),
  run: (s) => s,
});
