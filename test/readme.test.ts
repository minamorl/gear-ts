import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../src/index.ts";
import { shell } from "../src/effects.ts";
import statusGear from "./fixtures/readme.ts";

describe("the README example", () => {
  it("runs once with the effects passed as values", async () => {
    const repo = mkdtempSync(join(tmpdir(), "gear-readme-"));
    expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
    expect(await run(statusGear, { repo }, { allow: [shell] })).toMatchObject({
      state: "done",
      value: { repo, dirty: false },
    });
    writeFileSync(join(repo, "new.txt"), "x");
    expect(await run(statusGear, { repo }, { allow: [shell] })).toMatchObject({
      state: "done",
      value: { dirty: true },
    });
    expect(await run(statusGear, { repo })).toMatchObject({
      state: "failed",
      error: { code: "outside_authority" },
    });
  });
});
