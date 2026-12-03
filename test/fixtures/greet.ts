import { berylx } from "@minamorl/berylx";
import { z } from "zod";
import { gear } from "../../src/index.ts";

type Greeting = { name: string; greeting: string };

const greet = berylx<Greeting>().task("greet", (focus) =>
  focus.put("greeting", `Hello, ${focus.at("name").get()}!`),
);

export default gear(greet, {
  parse: z
    .object({ name: z.string() })
    .transform((v): Greeting => ({ ...v, greeting: "" })).parse,
});
