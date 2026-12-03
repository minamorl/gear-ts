// The README example, as a program file.
import { berylx, type Focus } from "@minamorl/berylx";
import { cron, gear, on } from "../../src/index.ts";
import { shell } from "../../src/effects.ts";
import { z } from "zod";

type Repo = { repo: string };
const b = berylx<Repo>();

const status = b.asyncTask("status", async (focus, io) => {
  const { stdout } = await io.perform(shell, {
    argv: ["git", "-C", focus.at("repo").get(), "status", "--short"],
  });
  return focus.put("dirty", stdout !== "");
});

const report = berylx<Repo & { dirty: boolean }>().task("report", (focus) =>
  focus.put("line", focus.at("dirty").get() ? "dirty" : "clean"),
);

const statusGear = gear(status, {
  parse: z.object({ repo: z.string() }).parse,
});
export default statusGear;

export const nightly = gear(
  cron(
    { at: "0 3 * * *", tz: "Asia/Tokyo", overlap: "skip" },
    on("vultr", status.then(report)),
  ),
);
