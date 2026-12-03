import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { run, type Gear } from "../src/index.ts";
import { shell } from "../src/effects.ts";
import statusGear, { nightly } from "./fixtures/readme.ts";

type Repo = { repo: string };

describe("the README example", () => {
  it("widens the state with put and carries it through then", () => {
    expectTypeOf(statusGear).toEqualTypeOf<
      Gear<{ repo: string }, Repo & { dirty: boolean }>
    >();
    expectTypeOf(nightly).toEqualTypeOf<
      Gear<Repo, Repo & { dirty: boolean } & { line: string }>
    >();
  });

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
