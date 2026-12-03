import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { shape } from "../src/gear.ts";
import { loadProgram } from "../src/module.ts";
import { ping, request, service } from "../src/service.ts";

const root = resolve(import.meta.dirname, "..");
const cli = join(root, "src", "cli.ts");
const fixture = (name: string) => join(root, "test", "fixtures", name);
const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "gear-test-"));

function gear(
  args: string[],
  env: Record<string, string> = {},
  input?: string,
) {
  const r = spawnSync("node", [cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, GEAR_STATE: join(scratch, "no-service"), ...env },
    ...(input === undefined ? {} : { input }),
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

const residents: ReturnType<typeof spawn>[] = [];
afterAll(() => {
  for (const p of residents) p.kill("SIGTERM");
});

describe("gear run", () => {
  it("runs a program in place when no service listens", () => {
    const r = gear(["run", fixture("greet.ts"), '{"name":"Ada"}']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({
      state: "done",
      value: { shout: "ADA" },
    });
  });

  it("refuses outside input for a gear without parse, without running it", () => {
    const r = gear(["run", fixture("plain.ts"), '{"x":1}']);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out)).toMatchObject({
      state: "denied",
      reason: { code: "no_parse" },
    });
  });

  it("hands each par branch its own parsed input", () => {
    const r = gear(["run", fixture("both.ts"), '{"n":"3"}']);
    expect(JSON.parse(r.out)).toEqual({
      state: "done",
      value: [{ type: "number", plus1: 4 }, 6],
    });
  });

  it("rejects input that fails the parse", () => {
    const r = gear(["run", fixture("greet.ts"), '{"name":1}']);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out)).toMatchObject({
      reason: { code: "input_rejected" },
    });
  });

  it("picks an export by name and reports an ambiguous module", () => {
    expect(
      JSON.parse(gear(["run", `${fixture("two.ts")}#b`, "3"]).out),
    ).toEqual({
      state: "done",
      value: 6,
    });
    expect(JSON.parse(gear(["run", fixture("two.ts"), "3"]).out)).toMatchObject(
      {
        error: { code: "ambiguous_export" },
      },
    );
  });

  it("honours --allow as the ceiling", () => {
    const denied = gear([
      "run",
      "--allow",
      "now",
      fixture("echo.ts"),
      '{"text":"x"}',
    ]);
    expect(denied.code).toBe(2);
    expect(JSON.parse(denied.out)).toMatchObject({
      reason: { code: "not_allowed" },
    });
    const allowed = gear([
      "run",
      "--allow",
      "shell",
      fixture("echo.ts"),
      '{"text":"x"}',
    ]);
    expect(JSON.parse(allowed.out)).toEqual({
      state: "done",
      value: { echoed: "x" },
    });
  });

  it("writes and resumes a journal file", () => {
    const journal = join(scratch, "greet.jsonl");
    gear(["run", "--journal", journal, fixture("greet.ts"), '{"name":"Bo"}']);
    const lines = readFileSync(journal, "utf8").trim().split("\n");
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      t: "run",
      format: "gear/1",
    });
    const again = gear([
      "run",
      "--journal",
      journal,
      fixture("greet.ts"),
      '{"name":"Bo"}',
    ]);
    expect(JSON.parse(again.out)).toEqual({
      state: "done",
      value: { shout: "BO" },
    });
  });
});

describe("gear run --on", () => {
  it("hands the subtree to another machine through the sites transport", () => {
    const sites = join(scratch, "sites.json");
    writeFileSync(
      sites,
      JSON.stringify({
        self: "local",
        machines: [
          {
            name: "far",
            command: [
              "node",
              cli,
              "serve",
              "--stdio",
              "--state",
              join(scratch, "far"),
              "--name",
              "far",
            ],
          },
        ],
      }),
    );
    const journal = join(scratch, "parent.jsonl");
    const r = gear([
      "run",
      "--sites",
      sites,
      "--on",
      "far",
      "--journal",
      journal,
      fixture("echo.ts"),
      '{"text":"hey"}',
    ]);
    expect(JSON.parse(r.out)).toEqual({
      state: "done",
      value: { echoed: "hey" },
    });
    const receipt = readFileSync(journal, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .find((x) => x.t === "receipt");
    expect(receipt.effect).toBe("gear.remote");
    expect(typeof receipt.outcome.value.run).toBe("string");
    expect(typeof receipt.outcome.value.receipt).toBe("string");
    const far = readFileSync(join(scratch, "far", "machine.jsonl"), "utf8");
    expect(far).toContain('"ticket":"far-1"');
    // the export is already on("far", ...): the inner site wins over --on
    const inner = gear([
      "run",
      "--sites",
      sites,
      "--on",
      "elsewhere",
      fixture("onfar.ts"),
      '{"n":1}',
    ]);
    expect(inner.code).toBe(0);
    expect(JSON.parse(inner.out)).toEqual({ state: "done", value: 2 });
    const unknown = gear([
      "run",
      "--sites",
      sites,
      "--on",
      "nowhere",
      fixture("echo.ts"),
      '{"text":"x"}',
    ]);
    expect(JSON.parse(unknown.out)).toMatchObject({
      reason: { code: "site_unresolved" },
    });
  });
});

describe("gear serve --stdio", () => {
  it("answers each line, isolating a malformed one", async () => {
    const loaded = await loadProgram(fixture("greet.ts"), root, "t");
    if (!("gear" in loaded)) throw new Error(loaded.code);
    const submit = {
      op: "submit",
      key: "k1",
      wait: true,
      submission: {
        module: loaded.module,
        export: loaded.export,
        at: [],
        shape: shape(loaded.gear),
        input: { name: "Cy" },
        origin: { machine: "m", user: "u" },
        authority: { allow: [], depth: 1, budget: null },
      },
    };
    const r = gear(
      ["serve", "--stdio", "--state", join(scratch, "stdio"), "--name", "s"],
      {},
      `{oops\n${JSON.stringify(submit)}\n`,
    );
    const lines = r.out.split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines.find((l) => l.ok === false)?.error.code).toBe(
      "malformed_line",
    );
    expect(lines.find((l) => l.ok === true)).toMatchObject({
      ticket: "s-1",
      result: { state: "done", value: { shout: "CY" } },
    });
  });
});

describe("resident service", () => {
  it("takes submissions from the CLI over its socket", async () => {
    const state = join(scratch, "resident");
    await mkdir(state, { recursive: true });
    const p = spawn("node", [cli, "serve", "--state", state, "--name", "res"], {
      stdio: "ignore",
    });
    residents.push(p);
    for (let i = 0; i < 100 && !(await ping(state)); i++)
      await new Promise((r) => setTimeout(r, 50));
    expect(await ping(state)).toBe(true);

    const ran = gear(["run", fixture("greet.ts"), '{"name":"Di"}'], {
      GEAR_STATE: state,
    });
    expect(ran.code).toBe(0);
    expect(JSON.parse(ran.out)).toMatchObject({
      ok: true,
      ticket: "res-1",
      result: { state: "done", value: { shout: "DI" } },
    });

    const submitted = gear(["submit", fixture("nightly.ts"), '{"n":1}'], {
      GEAR_STATE: state,
    });
    expect(JSON.parse(submitted.out)).toMatchObject({
      ok: true,
      ticket: "res-2",
    });

    const status = await request(state, { op: "status" });
    expect(status).toMatchObject({
      ok: true,
      tickets: [
        { ticket: "res-1", state: "done" },
        { ticket: "res-2", state: "running" },
      ],
    });
    const bad = await request(state, { op: "nope" });
    expect(bad).toMatchObject({
      ok: false,
      error: { code: "malformed_request" },
    });
    const waited = gear(["run", fixture("nightly.ts"), '{"n":2}'], {
      GEAR_STATE: state,
    });
    expect(waited.code).toBe(0);
    expect(JSON.parse(waited.out)).toEqual({
      ok: true,
      ticket: "res-3",
      scheduled: true,
    });
    p.kill("SIGTERM");
  });
});

describe("service record", () => {
  it("dedupes by key, carries the ticket space, and resumes unfinished work after a rebuild", async () => {
    const dir = join(scratch, "svc");
    const loaded = await loadProgram(fixture("greet.ts"), root, "t");
    if (!("gear" in loaded)) throw new Error(loaded.code);
    const submission = {
      module: loaded.module,
      export: loaded.export,
      at: [],
      shape: shape(loaded.gear),
      input: { name: "Ed" },
      origin: { machine: "m", user: "u" },
      authority: { allow: [], depth: 1, budget: null },
    };
    const quiet = () => undefined;
    const first = service({
      dir,
      self: "x",
      allow: null,
      transient: true,
      log: quiet,
    });
    await first.start();
    const a = JSON.parse(
      await first.handle(
        JSON.stringify({ op: "submit", key: "K", submission, wait: true }),
      ),
    );
    const b = JSON.parse(
      await first.handle(
        JSON.stringify({ op: "submit", key: "K", submission, wait: true }),
      ),
    );
    expect(a.ticket).toBe("x-1");
    expect(b).toEqual(a);
    await first.idle();

    // an intake whose run never finished, as if the machine died mid-run
    const before = readFileSync(join(dir, "machine.jsonl"), "utf8");
    writeFileSync(
      join(dir, "machine.jsonl"),
      before +
        JSON.stringify({
          t: "intake",
          ticket: "x-2",
          seq: 2,
          key: "K2",
          submission: { ...submission, input: { name: "Flo" } },
          parent: null,
          ts: new Date().toISOString(),
        }) +
        "\n",
    );
    const second = service({
      dir,
      self: "x",
      allow: null,
      transient: true,
      log: quiet,
    });
    await second.start();
    await second.idle();
    const status = JSON.parse(await second.handle('{"op":"status"}'));
    expect(status.tickets).toEqual([
      { ticket: "x-1", parent: null, state: "done" },
      { ticket: "x-2", parent: null, state: "done" },
    ]);
    const c = JSON.parse(
      await second.handle(
        JSON.stringify({ op: "submit", key: "K3", submission, wait: true }),
      ),
    );
    expect(c.ticket).toBe("x-3");
    await second.idle();
    const record = readFileSync(join(dir, "machine.jsonl"), "utf8");
    expect(record.startsWith(before)).toBe(true);
  });

  it("refuses outside input to a cron tree whose entry has no parse", async () => {
    const dir = join(scratch, "svc-cron");
    const loaded = await loadProgram(fixture("cronplain.ts"), root, "t");
    if (!("gear" in loaded)) throw new Error(loaded.code);
    const svc = service({ dir, self: "c", allow: null, log: () => undefined });
    await svc.start();
    const submission = {
      module: loaded.module,
      export: loaded.export,
      at: [],
      shape: shape(loaded.gear),
      origin: { machine: "m", user: "u" },
      authority: { allow: [], depth: 1, budget: null },
    };
    const withInput = JSON.parse(
      await svc.handle(
        JSON.stringify({
          op: "submit",
          key: "A",
          wait: true,
          submission: { ...submission, input: { x: 1 } },
        }),
      ),
    );
    expect(withInput.scheduled).toBeUndefined();
    expect(withInput.result).toMatchObject({
      state: "denied",
      reason: { code: "no_parse" },
    });
    const without = JSON.parse(
      await svc.handle(
        JSON.stringify({ op: "submit", key: "B", wait: true, submission }),
      ),
    );
    expect(without).toEqual({ ok: true, ticket: "c-2", scheduled: true });
    svc.stop();
    await svc.idle();
    // the CLI refuses before handing anything to the service
    const cli = gear(["submit", fixture("cronplain.ts"), '{"x":1}']);
    expect(cli.code).toBe(2);
    expect(JSON.parse(cli.out)).toMatchObject({ reason: { code: "no_parse" } });
  });

  it("does not import a module whose hash differs from the submitted one", async () => {
    const dir = join(scratch, "svc-marker");
    const marker = join(scratch, "marker-ran");
    process.env.GEAR_TEST_MARKER = marker;
    const svc = service({
      dir,
      self: "h",
      allow: null,
      transient: true,
      log: () => undefined,
    });
    await svc.start();
    const r = JSON.parse(
      await svc.handle(
        JSON.stringify({
          op: "submit",
          key: "K",
          wait: true,
          submission: {
            module: {
              path: realpathSync(fixture("marker.ts")),
              hash: "0".repeat(64),
            },
            export: "g",
            at: [],
            shape: { gear: "machine" },
            input: "x",
            origin: { machine: "m", user: "u" },
            authority: { allow: [], depth: 1, budget: null },
          },
        }),
      ),
    );
    delete process.env.GEAR_TEST_MARKER;
    await svc.idle();
    expect(r.result).toMatchObject({
      state: "denied",
      reason: { code: "module_hash_mismatch" },
    });
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a module whose content changed since submission", async () => {
    const dir = join(scratch, "svc-hash");
    const loaded = await loadProgram(fixture("greet.ts"), root, "t");
    if (!("gear" in loaded)) throw new Error(loaded.code);
    const svc = service({
      dir,
      self: "y",
      allow: null,
      transient: true,
      log: () => undefined,
    });
    await svc.start();
    const r = JSON.parse(
      await svc.handle(
        JSON.stringify({
          op: "submit",
          key: "K",
          wait: true,
          submission: {
            module: { ...loaded.module, hash: "0".repeat(64) },
            export: loaded.export,
            at: [],
            shape: shape(loaded.gear),
            input: { name: "G" },
            origin: { machine: "m", user: "u" },
            authority: { allow: [], depth: 1, budget: null },
          },
        }),
      ),
    );
    expect(r.result).toMatchObject({
      state: "denied",
      reason: { code: "module_hash_mismatch" },
    });
    await svc.idle();
  });
});
