import { berylx } from "@minamorl/berylx";
import { gear } from "../../src/index.ts";

// No parse: this gear does not take input from outside.
export default gear(
  berylx<{ n: number }>().task("inc", (focus) =>
    focus.at("n").update((n) => n + 1),
  ),
);
