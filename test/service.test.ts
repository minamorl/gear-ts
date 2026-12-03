import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  moduleRef,
  serve,
  submission,
  submitTo,
  type Service,
} from "../src/index.ts";
import { all } from "../src/effects.ts";

const fixture = (name: string) =>
  fileURLToPath(new URL(`./fixtures/${name}.ts`, import.meta.url));
const origin = { machine: "tau", submitter: "minamorl" };
const open: Service[] = [];

async function start(dir = mkdtempSync(join(tmpdir(), "gear-svc-"))) {
  const service = await serve({
    socket: join(dir, "s.sock"),
    state: dir,
    allow: all,
    log: () => {},
  });
  open.push(service);
  return { service, dir };
}

afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

function lines(
  socket: string,
  text: string,
  count: number,
): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const c = createConnection(socket);
    let buffer = "";
    c.on("error", reject);
    c.on("connect", () => c.write(text));
    c.setEncoding("utf8").on("data", (d: string) => {
      buffer += d;
      const got = buffer.split("\n").filter((l) => l !== "");
      if (got.length >= count) {
        c.destroy();
        resolve(got.map((l) => JSON.parse(l) as unknown));
      }
    });
  });
}

describe("service", () => {
  it("takes a submission over the socket and answers with the run's result", async () => {
    const { service, dir } = await start();
    const sub = submission(
      moduleRef(fixture("greet")),
      { name: "Ada" },
      { origin, allow: all },
    );
    const reply = await submitTo(service.socket, sub, true);
    expect(reply).toMatchObject({
      ok: true,
      ticket: 1,
      outcome: {
        result: { state: "done", value: { greeting: "Hello, Ada!" } },
      },
    });
    const kinds = service.record().entries.map((e) => e.kind);
    expect(kinds).toEqual(["intake", "pickup", "finished"]);
    expect(
      readFileSync(join(dir, "machine.jsonl"), "utf8").trim().split("\n"),
    ).toHaveLength(3);
    expect(readFileSync(join(dir, "runs", "1.jsonl"), "utf8")).toContain(
      '"state":"done"',
    );
  });

  it("isolates a malformed line and keeps reading the next one", async () => {
    const { service } = await start();
    const replies = await lines(service.socket, 'not json\n{"op":"view"}\n', 2);
    expect(replies[0]).toMatchObject({
      ok: false,
      line: 1,
      error: { code: "line_malformed" },
    });
    expect(replies[1]).toMatchObject({ ok: true, line: 2 });
  });

  it("a cron node reached in the service arms a schedule, kept across a restart", async () => {
    const { service, dir } = await start();
    const sub = submission(
      moduleRef(fixture("nightly")),
      { n: 1 },
      { origin, allow: all },
    );
    const reply = await submitTo(service.socket, sub, true);
    expect(reply).toMatchObject({
      ok: true,
      outcome: { result: { state: "done", value: { n: 1 } } },
    });
    const armed = service.record().entries.filter((e) => e.kind === "armed");
    expect(armed).toHaveLength(1);
    expect(armed[0]).toMatchObject({
      spec: { at: "0 3 * * *", tz: "Asia/Tokyo" },
      submission: { tree: { at: [0] } },
    });
    await service.close();
    open.splice(open.indexOf(service), 1);
    const again = await start(dir);
    const view = await lines(again.service.socket, '{"op":"view"}\n', 1);
    expect(view[0]).toMatchObject({
      schedules: [(armed[0] as { key: string }).key],
    });
  });

  it("resumes a ticket that was picked up but not finished before a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gear-svc-"));
    const sub = submission(
      moduleRef(fixture("greet")),
      { name: "Bo" },
      { origin, allow: all },
    );
    writeFileSync(
      join(dir, "machine.jsonl"),
      `${JSON.stringify({ kind: "intake", ticket: 7, ts: "2026-12-03T00:00:00.000Z", submission: sub })}\n` +
        `${JSON.stringify({ kind: "pickup", ticket: 7, ts: "2026-12-03T00:00:01.000Z" })}\n`,
    );
    const { service } = await start(dir);
    await vi.waitFor(() =>
      expect(service.record().entries.at(-1)).toMatchObject({
        kind: "finished",
        ticket: 7,
      }),
    );
    const next = service.accept(sub);
    expect(next.ok && next.ticket).toBe(8);
  });

  it("the client reports no service when nothing listens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gear-svc-"));
    const sub = submission(
      moduleRef(fixture("greet")),
      { name: "x" },
      { origin, allow: all },
    );
    expect(await submitTo(join(dir, "none.sock"), sub, true)).toBeNull();
  });
});
