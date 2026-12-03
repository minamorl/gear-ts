import { z } from "zod";
import { cron, gear, seq } from "../../src/index.ts";

const check = gear({
  parse: z.object({ n: z.number() }).parse,
  run: ({ n }) => n + 1,
});
const report = gear({ run: (n: number) => ({ report: n }) });

export const nightly = cron(
  { at: "0 3 * * *", tz: "Asia/Tokyo", overlap: "skip" },
  seq(check, report),
);
