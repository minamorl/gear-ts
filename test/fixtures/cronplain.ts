import { cron, gear } from "../../src/index.ts";

export const cronplain = cron(
  { at: "0 3 * * *" },
  gear({ run: (_input: undefined) => "ran" }),
);
