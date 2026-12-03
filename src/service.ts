import { mkdir, unlink } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { builtins, effect, now } from "./effects.ts";
import { admitInput, at, shape } from "./gear.ts";
import { fileJournal, isResult, readJournal, view } from "./journal.ts";
import { loadProgram } from "./module.ts";
import { DEFAULT_DEPTH, close, localOrigin, open, run, stepIo } from "./run.ts";
import { scheduler, type CronEntry, type Launch } from "./scheduler.ts";
import type {
  AnyEffect,
  Json,
  Node,
  Policy,
  Result,
  Sites,
  Submission,
} from "./types.ts";
import { asJson, canonical, envelope, isRecord, ulid } from "./util.ts";

export type ServiceOptions = {
  readonly dir: string;
  readonly self: string;
  /** Effect names this machine allows at most. null: every effect it knows. */
  readonly allow: readonly string[] | null;
  readonly policy?: Policy;
  readonly sites?: Sites;
  readonly maxDepth?: number;
  /** Refuse cron roots (a process that exits at end of input cannot keep a schedule). */
  readonly transient?: boolean;
  readonly log?: (line: string) => void;
};

type Intake = {
  readonly t: "intake";
  readonly ticket: string;
  readonly seq: number;
  readonly key: string;
  readonly submission: Submission;
  readonly parent: string | null;
  readonly ts: string;
};
type Finished = {
  readonly t: "finished";
  readonly ticket: string;
  readonly result: Json;
  readonly run: string | null;
  readonly receipt: string | null;
  readonly ts: string;
};
type MachineRecord = Intake | Finished;

type Reply = { readonly [key: string]: unknown };

export type Service = {
  /** Handle one request line and return one response line. A bad line gets its own error response. */
  readonly handle: (line: string) => Promise<string>;
  /** Read the record, resume unfinished work, start the scheduler. */
  readonly start: () => Promise<void>;
  /** Stop the scheduler timer. Unfinished runs resume on the next start. */
  readonly stop: () => void;
  /** Wait until every picked-up run has finished. */
  readonly idle: () => Promise<void>;
};

export function socketPath(dir: string): string {
  return join(dir, "gear.sock");
}

function isSubmission(v: unknown): v is Submission {
  if (!isRecord(v)) return false;
  const m = v.module;
  const o = v.origin;
  const a = v.authority;
  return (
    isRecord(m) &&
    typeof m.path === "string" &&
    typeof m.hash === "string" &&
    typeof v.export === "string" &&
    Array.isArray(v.at) &&
    v.at.every((i) => Number.isInteger(i) && i >= 0) &&
    isRecord(v.shape) &&
    isRecord(o) &&
    typeof o.machine === "string" &&
    typeof o.user === "string" &&
    isRecord(a) &&
    Array.isArray(a.allow) &&
    a.allow.every((n) => typeof n === "string") &&
    Number.isInteger(a.depth) &&
    (a.budget === null || Number.isInteger(a.budget))
  );
}

function readRecord(line: string): MachineRecord | undefined {
  try {
    const v: unknown = JSON.parse(line);
    if (
      !isRecord(v) ||
      typeof v.ticket !== "string" ||
      typeof v.ts !== "string"
    )
      return undefined;
    if (
      v.t === "intake" &&
      Number.isInteger(v.seq) &&
      typeof v.key === "string" &&
      isSubmission(v.submission) &&
      (v.parent === null || typeof v.parent === "string")
    )
      return v as Intake;
    if (v.t === "finished" && isResult(v.result)) return v as Finished;
    return undefined;
  } catch {
    return undefined;
  }
}

/** The resident service: intake, then pickup, one run per pickup, everything recorded. */
export function service(options: ServiceOptions): Service {
  const recordPath = join(options.dir, "machine.jsonl");
  const record = fileJournal(recordPath);
  const intakes = new Map<string, Intake>();
  const finished = new Map<string, Finished>();
  const keys = new Map<string, string>();
  const waiters = new Map<string, ((f: Finished | "scheduled") => void)[]>();
  const scheduled = new Set<string>();
  const running = new Set<Promise<void>>();
  let nextSeq = 1;
  let lastSeen: number | null = null;
  let writes = Promise.resolve();
  const maxDepth = options.maxDepth ?? DEFAULT_DEPTH;

  const log = (level: string, msg: string, trace_id: string, extra = {}) =>
    (options.log ?? ((l) => process.stderr.write(l + "\n")))(
      JSON.stringify({
        ts: new Date().toISOString(),
        level,
        trace_id,
        msg,
        ...extra,
      }),
    );

  const append = (r: MachineRecord): Promise<void> => {
    writes = writes.then(() => record.append([JSON.stringify(r)]));
    return writes;
  };

  // scheduler wiring
  const pendingAdd: CronEntry[] = [];
  const pendingFinished: string[] = [];
  let schedState: unknown = null;
  let schedTick = 0;
  let stepping = false;
  let again = false;
  let timer: NodeJS.Timeout | undefined;
  let schedCtx: Awaited<ReturnType<typeof open>> | null = null;

  const launch = effect<Launch, string>("gear.launch", async (input) => {
    const parent = intakes.get(input.ticket);
    if (parent === undefined)
      throw envelope("unknown_ticket", "no such cron ticket", "", {
        ticket: input.ticket,
      });
    const sub = parent.submission;
    const child = await intake(
      {
        ...sub,
        at: [...sub.at, 0],
        shape: (sub.shape as { body: Submission["shape"] }).body,
      },
      ulid(),
      parent.ticket,
    );
    pickup(child);
    return child.ticket;
  });
  const sched = scheduler({ launch });

  async function wake(): Promise<void> {
    if (schedCtx === null || !("run" in schedCtx)) return;
    if (stepping) {
      again = true;
      return;
    }
    stepping = true;
    try {
      const event = {
        tick: schedTick,
        add: pendingAdd.splice(0),
        finished: pendingFinished.splice(0),
      };
      const node = sched as unknown as {
        step: (
          s: unknown,
          e: unknown,
          io: unknown,
        ) => Promise<{ next: unknown }>;
      };
      const r = await node.step(
        schedState,
        event,
        stepIo(schedCtx, `/scheduler:${schedTick}`),
      );
      schedTick += 1;
      schedState = r.next;
    } catch (error) {
      log("error", "scheduler step failed", schedCtx.run, {
        error: (error as { message?: unknown }).message,
      });
    } finally {
      stepping = false;
    }
    if (again) {
      again = false;
      await wake();
    }
  }

  function arm(): void {
    const t = Date.now();
    const delay = 60_000 - (t % 60_000) + 1_000;
    timer = setTimeout(() => {
      void wake().then(arm);
    }, delay);
    timer.unref?.();
  }

  async function intake(
    submission: Submission,
    key: string,
    parent: string | null,
  ): Promise<Intake> {
    const seq = nextSeq++;
    const entry: Intake = {
      t: "intake",
      ticket: `${options.self}-${seq}`,
      seq,
      key,
      submission,
      parent,
      ts: new Date().toISOString(),
    };
    intakes.set(entry.ticket, entry);
    keys.set(key, entry.ticket);
    await append(entry);
    return entry;
  }

  async function finish(
    ticket: string,
    result: Result<unknown>,
    runId: string | null,
    receipt: string | null,
  ): Promise<void> {
    const entry: Finished = {
      t: "finished",
      ticket,
      result: (asJson(result) ?? {
        state: "failed",
        error: envelope(
          "unserializable_result",
          "the result is not JSON",
          ticket,
        ),
      }) as Json,
      run: runId,
      receipt,
      ts: new Date().toISOString(),
    };
    finished.set(ticket, entry);
    await append(entry);
    for (const w of waiters.get(ticket) ?? []) w(entry);
    waiters.delete(ticket);
    const parent = intakes.get(ticket)?.parent;
    if (parent !== null && parent !== undefined) {
      pendingFinished.push(parent);
      void wake();
    }
  }

  function known(effects: readonly AnyEffect[]): Map<string, AnyEffect> {
    const map = new Map<string, AnyEffect>();
    for (const e of [...builtins, ...effects]) map.set(e.effect, e);
    return map;
  }

  async function work(entry: Intake): Promise<void> {
    const sub = entry.submission;
    const trace = entry.ticket;
    const refuse = (code: string, message: string, details = {}) =>
      finish(
        entry.ticket,
        { state: "denied", reason: envelope(code, message, trace, details) },
        null,
        null,
      );
    const loaded = await loadProgram(
      `${sub.module.path}#${sub.export}`,
      "/",
      trace,
      sub.module.hash,
    );
    if (!("gear" in loaded))
      return refuse(loaded.code, loaded.message, loaded.details);
    const node: Node | undefined = at(loaded.gear, sub.at);
    if (node === undefined)
      return refuse(
        "address_not_found",
        "the tree address does not exist here",
      );
    if (canonical(shape(node)) !== canonical(sub.shape))
      return refuse("shape_mismatch", "the composition tree differs here");
    // outside input is checked before anything is accepted, schedules included;
    // each firing checks the recorded input again when it reads it back
    let input: unknown;
    if ("input" in sub) {
      const admitted = admitInput(node, sub.input);
      if (!admitted.ok) return refuse(admitted.code, admitted.message);
      input = admitted.value;
    }
    if (node.gear === "cron" && entry.parent === null) {
      if (options.transient === true)
        return refuse(
          "needs_resident_service",
          "cron needs a resident service",
        );
      scheduled.add(entry.ticket);
      for (const w of waiters.get(entry.ticket) ?? []) w("scheduled");
      waiters.delete(entry.ticket);
      const unfinishedChildren = [...intakes.values()].filter(
        (i) => i.parent === entry.ticket && !finished.has(i.ticket),
      ).length;
      pendingAdd.push({
        ticket: entry.ticket,
        schedule: node.schedule,
        since: lastSeen,
        running: unfinishedChildren,
      });
      void wake();
      return;
    }
    const effects = known(loaded.effects);
    const ceiling = options.allow === null ? null : new Set(options.allow);
    const allow = sub.authority.allow
      .filter((n) => ceiling === null || ceiling.has(n))
      .map((n) => effects.get(n))
      .filter((e): e is AnyEffect => e !== undefined);
    const journal = fileJournal(
      join(options.dir, "runs", `${entry.ticket}.jsonl`),
    );
    const result = await run(node, input, {
      allow,
      journal,
      origin: sub.origin,
      program: { module: loaded.module, export: loaded.export, at: sub.at },
      depth: Math.min(sub.authority.depth, maxDepth),
      ...(sub.authority.budget === null
        ? {}
        : { budget: sub.authority.budget }),
      ...(options.policy === undefined ? {} : { policy: options.policy }),
      ...(options.sites === undefined ? {} : { sites: options.sites }),
    });
    const read = readJournal(await journal.read());
    const v = read.ok ? view(read.records) : null;
    await finish(entry.ticket, result, v?.run ?? null, v?.last ?? null);
  }

  function pickup(entry: Intake): void {
    const p = work(entry).catch((error: unknown) =>
      finish(
        entry.ticket,
        {
          state: "failed",
          error: envelope(
            "pickup_failed",
            (error as Error).message,
            entry.ticket,
          ),
        },
        null,
        null,
      ),
    );
    const tracked = p.finally(() => running.delete(tracked));
    running.add(tracked);
  }

  function wait(ticket: string): Promise<Finished | "scheduled"> {
    const done = finished.get(ticket);
    if (done !== undefined) return Promise.resolve(done);
    if (scheduled.has(ticket)) return Promise.resolve("scheduled");
    return new Promise((resolve) => {
      const list = waiters.get(ticket) ?? [];
      list.push(resolve);
      waiters.set(ticket, list);
    });
  }

  function reply(f: Finished | "scheduled", ticket: string): Reply {
    if (f === "scheduled") return { ok: true, ticket, scheduled: true };
    return {
      ok: true,
      ticket: f.ticket,
      result: f.result,
      run: f.run,
      receipt: f.receipt,
    };
  }

  async function handleRequest(
    req: Record<string, unknown>,
    trace: string,
  ): Promise<Reply> {
    if (req.op === "status") {
      return {
        ok: true,
        tickets: [...intakes.values()].map((i) => ({
          ticket: i.ticket,
          parent: i.parent,
          state:
            (finished.get(i.ticket)?.result as { state?: string } | undefined)
              ?.state ?? "running",
        })),
      };
    }
    if (req.op === "view" && typeof req.ticket === "string") {
      const read = readJournal(
        await fileJournal(
          join(options.dir, "runs", `${req.ticket}.jsonl`),
        ).read(),
      );
      if (!read.ok)
        return {
          ok: false,
          error: envelope(read.code, "unreadable journal", trace),
        };
      return { ok: true, view: view(read.records) };
    }
    if (
      req.op === "submit" &&
      typeof req.key === "string" &&
      isSubmission(req.submission)
    ) {
      const sub = req.submission;
      let ticket = keys.get(req.key);
      if (ticket === undefined) {
        if (sub.authority.depth < 0)
          return {
            ok: false,
            error: envelope("depth_exhausted", "depth ran out", trace),
          };
        const entry = await intake(sub, req.key, null);
        ticket = entry.ticket;
        pickup(entry);
      }
      if (req.wait === true) return reply(await wait(ticket), ticket);
      return { ok: true, ticket };
    }
    return {
      ok: false,
      error: envelope(
        "malformed_request",
        "unknown or incomplete request",
        trace,
      ),
    };
  }

  return {
    handle: async (line) => {
      const trace = ulid();
      let req: unknown;
      try {
        req = JSON.parse(line);
      } catch {
        return JSON.stringify({
          ok: false,
          error: envelope("malformed_line", "the line is not JSON", trace),
        });
      }
      if (!isRecord(req))
        return JSON.stringify({
          ok: false,
          error: envelope(
            "malformed_request",
            "a request is a JSON object",
            trace,
          ),
        });
      const out = await handleRequest(req, trace);
      return JSON.stringify("id" in req ? { id: req.id, ...out } : out);
    },
    start: async () => {
      await mkdir(options.dir, { recursive: true });
      const lines = await record.read();
      for (const [i, line] of lines.entries()) {
        const r = readRecord(line);
        if (r === undefined) {
          log("error", "unreadable machine record line", "", { line: i + 1 });
          continue;
        }
        lastSeen = Math.max(lastSeen ?? 0, Date.parse(r.ts));
        if (r.t === "intake") {
          intakes.set(r.ticket, r);
          keys.set(r.key, r.ticket);
          nextSeq = Math.max(nextSeq, r.seq + 1);
        } else finished.set(r.ticket, r);
      }
      schedCtx = await open(undefined, {
        allow: [now, launch],
        journal: fileJournal(join(options.dir, "scheduler", `${ulid()}.jsonl`)),
        origin: { machine: options.self, user: localOrigin().user },
      });
      if (!("run" in schedCtx)) {
        log("error", "scheduler could not open its journal", "");
      } else {
        schedState = (
          sched as unknown as { init: (i: unknown) => unknown }
        ).init({
          entries: [],
        });
      }
      for (const entry of intakes.values())
        if (!finished.has(entry.ticket)) pickup(entry);
      if (!options.transient) arm();
    },
    stop: () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
    idle: async () => {
      while (running.size > 0) await Promise.all([...running]);
      await writes;
      if (schedCtx !== null && "run" in schedCtx)
        await close(schedCtx, { state: "suspended" });
    },
  };
}

/** Listen on the state directory's socket, one request per line. */
export async function listen(svc: Service, dir: string): Promise<Server> {
  const path = socketPath(dir);
  const server = createServer((conn) => {
    const lines = createInterface({ input: conn });
    lines.on("error", () => conn.destroy());
    lines.on("line", (line) => {
      if (line.trim() === "") return;
      void svc.handle(line).then((out) => {
        if (!conn.destroyed) conn.write(out + "\n");
      });
    });
    conn.on("error", () => undefined);
  });
  const attempt = () =>
    new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    });
  try {
    await attempt();
  } catch (error) {
    if ((error as { code?: unknown }).code !== "EADDRINUSE") throw error;
    if (await ping(dir))
      throw envelope("already_running", "a service already listens here", "");
    await unlink(path);
    await attempt();
  }
  return server;
}

/** Send one request to the service in `dir`. Resolves undefined when no service listens. */
export function request(dir: string, req: Reply): Promise<Reply | undefined> {
  return new Promise((resolve) => {
    const conn = connect(socketPath(dir));
    let settled = false;
    const done = (v: Reply | undefined) => {
      if (settled) return;
      settled = true;
      conn.destroy();
      resolve(v);
    };
    conn.on("error", () => done(undefined));
    conn.on("connect", () => conn.write(JSON.stringify(req) + "\n"));
    const lines = createInterface({ input: conn });
    lines.on("error", () => done(undefined));
    lines.on("line", (line) => {
      try {
        const v: unknown = JSON.parse(line);
        done(isRecord(v) ? v : undefined);
      } catch {
        done(undefined);
      }
    });
    conn.on("close", () => done(undefined));
  });
}

export async function ping(dir: string): Promise<boolean> {
  return (await request(dir, { op: "status" })) !== undefined;
}
