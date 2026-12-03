import { berylx } from "@minamorl/berylx";
import { z } from "zod";
import { cron, gear } from "../../src/index.ts";

type Count = { n: number };
const inc = berylx<Count>().task("inc", (focus) =>
  focus.at("n").update((n) => n + 1),
);

export default gear(cron({ at: "0 3 * * *", tz: "Asia/Tokyo" }, inc), {
  parse: z.object({ n: z.number() }).parse,
});
