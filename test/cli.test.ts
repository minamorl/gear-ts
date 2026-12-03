import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const socket = join(mkdtempSync(join(tmpdir(), "gear-cli-")), "none.sock");

function gear(...args: string[]) {
  const r = spawnSync(
    process.execPath,
    [join(root, "src", "cli.ts"), ...args],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GEAR_SOCKET: socket },
    },
  );
  return { code: r.status, out: r.stdout.trim(), err: r.stderr };
}

describe("gear CLI", () => {
  it("gear run runs a program in place when no service listens", () => {
    const r = gear("run", "test/fixtures/greet.ts", '{"name":"Ada"}');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({
      state: "done",
      value: { greeting: "Hello, Ada!" },
    });
    expect(JSON.parse(r.err.trim().split("\n")[0]!)).toMatchObject({
      level: "info",
      msg: "no service; running in place",
    });
  });

  it("refuses outside input to a gear without parse", () => {
    const r = gear("run", "test/fixtures/plain.ts", '{"n":1}');
    expect(r.code).toBe(3);
    expect(JSON.parse(r.out)).toMatchObject({
      state: "denied",
      reason: { code: "no_parse" },
    });
  });

  it("--on sends the gear to a site from the configured sites", () => {
    const r = gear(
      "run",
      "--on",
      "vultr",
      "test/fixtures/greet.ts",
      '{"name":"Ada"}',
    );
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({
      state: "failed",
      error: { code: "unknown_site" },
    });
  });

  it("prints usage for an unknown command", () => {
    const r = gear("frobnicate");
    expect(r.code).toBe(2);
  });
});
