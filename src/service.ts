// The resident service: a machine, the cron schedules armed by cron nodes, and a
// line-delimited JSON socket where clients (the CLI, other machines, views) hand
// in submissions. Wall-clock waiting lives here, not in the machine.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import {
  createConnection,
  createServer,
  type Server,
  type Socket,
} from "node:net";
import { join } from "node:path";
import { canonical, envelope, log, utc, uuidv7 } from "./clock.ts";
import { due, nextFire, overlapDecision } from "./cron.ts";
import { fileJournal, readLines } from "./journal.ts";
import {
  finish,
  intake,
  machine,
  note,
  pending,
  pickup,
  schedules,
  submissionOf,
  unfinished,
  type MachineEntry,
  type MachineRecord,
} from "./machine.ts";
import {
  checkSubmission,
  runSubmission,
  type SubmissionOptions,
} from "./module.ts";
import type { CronArm, Envelope, Outcome, Submission } from "./types.ts";

export interface ServeOptions
  extends Omit<SubmissionOptions, "journal" | "arm" | "resumeFrom"> {
  readonly socket: string;
  /** Directory for the machine record and run journals. */
  readonly state: string;
  readonly maxDepth?: number;
  /** Clock seam for the schedules; Date.now when omitted. */
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export type Accepted =
  | {
      readonly ok: true;
      readonly ticket: number;
      readonly done: Promise<Outcome>;
    }
  | { readonly ok: false; readonly error: Envelope };

export interface Service {
  readonly socket: string;
  readonly accept: (submission: Submission) => Accepted;
  readonly record: () => MachineRecord;
  readonly close: () => Promise<void>;
}

const MAX_TIMER = 2 ** 31 - 1;

function readRecord(path: string, maxDepth: number): MachineRecord | string {
  if (!existsSync(path)) return machine(maxDepth);
  const entries: MachineEntry[] = [];
  for (const l of readLines(readFileSync(path, "utf8"))) {
    if (!l.ok) return `machine record line ${l.line}: ${l.error}`;
    entries.push(l.value as MachineEntry);
  }
  return machine(maxDepth, entries);
}

export async function serve(options: ServeOptions): Promise<Service> {
  const trace_id = uuidv7();
  const write = options.log ?? ((line: string) => process.stderr.write(line));
  const say = (
    level: "info" | "warn" | "error",
    msg: string,
    extra: Record<string, unknown> = {},
  ) => log(level, msg, trace_id, extra, write);
  const clock = options.now ?? Date.now;
  mkdirSync(join(options.state, "runs"), { recursive: true });
  const recordPath = join(options.state, "machine.jsonl");
  const loaded = readRecord(recordPath, options.maxDepth ?? 4);
  if (typeof loaded === "string") throw new Error(loaded);
  let rec = loaded;
  const keep = (entry: MachineEntry, next: MachineRecord) => {
    appendFileSync(recordPath, `${JSON.stringify(entry)}\n`);
    rec = next;
  };
  const waiters = new Map<number, (o: Outcome) => void>();
  const finished = new Map<number, Promise<Outcome>>();
  const timers = new Map<string, NodeJS.Timeout>();
  const inFlight = new Map<string, number>();
  const queued = new Set<string>();
  let closing = false;

  const {
    socket: _s,
    state: _st,
    maxDepth: _m,
    now: _n,
    log: _l,
    ...runOptions
  } = options;

  const process_ = async (ticket: number): Promise<Outcome> => {
    const sub = submissionOf(rec, ticket)!;
    const j = fileJournal(join(options.state, "runs", `${ticket}.jsonl`));
    const outcome: Outcome = !j.ok
      ? (() => {
          const run = uuidv7();
          return {
            result: {
              state: "failed",
              run,
              error: envelope(
                "journal_unreadable",
                `line ${j.line}: ${j.error}`,
                sub.trace_id,
              ),
            },
            run,
            receipt: null,
          } as const;
        })()
      : await runSubmission(sub, {
          ...runOptions,
          ...(j.sink ? { journal: j.sink } : {}),
          resumeFrom: j.entries,
          arm: (a) => arm(a, sub),
        }).catch((e: unknown) => {
          const run = uuidv7();
          return {
            result: {
              state: "failed",
              run,
              error: envelope("run_crashed", String(e), sub.trace_id),
            },
            run,
            receipt: null,
          } as const;
        });
    const f = finish(rec, ticket, outcome.result);
    keep(f.entry, f.record);
    say("info", "run finished", {
      ticket,
      run: outcome.run,
      state: outcome.result.state,
    });
    waiters.get(ticket)?.(outcome);
    waiters.delete(ticket);
    return outcome;
  };

  const start = (ticket: number) => {
    const done = new Promise<Outcome>((resolve) =>
      waiters.set(ticket, resolve),
    );
    finished.set(ticket, done);
    void process_(ticket);
    return done;
  };

  /** Explicit steps: pick up every pending ticket. */
  const drain = () => {
    for (let p = pickup(rec); p !== null && !closing; p = pickup(rec)) {
      keep(p.entry, p.record);
      start(p.ticket);
    }
  };

  const accept = (submission: Submission): Accepted => {
    const problem = checkSubmission(submission);
    if (problem)
      return {
        ok: false,
        error: envelope("submission_invalid", problem, uuidv7()),
      };
    const r = intake(rec, submission);
    if (!r.ok)
      return {
        ok: false,
        error: envelope(r.reason.code, r.reason.message, submission.trace_id),
      };
    keep(r.entry, r.record);
    drain();
    const done = finished.get(r.ticket);
    if (!done)
      return {
        ok: false,
        error: envelope(
          "service_closing",
          "the service is closing",
          submission.trace_id,
        ),
      };
    return { ok: true, ticket: r.ticket, done };
  };

  // --- schedules ---------------------------------------------------------
  const fire = (key: string) => {
    const s = schedules(rec).get(key);
    if (!s || closing) return;
    const decision = overlapDecision(
      s.spec.overlap,
      inFlight.get(key) ?? 0,
      queued.has(key),
    );
    if (decision === "skip") return say("info", "cron firing skipped", { key });
    if (decision === "queue") return void queued.add(key);
    const a = accept({ ...s.submission, trace_id: uuidv7() });
    if (!a.ok)
      return say("warn", "cron firing refused", { key, error: a.error });
    inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
    void a.done.then(() => {
      inFlight.set(key, (inFlight.get(key) ?? 1) - 1);
      if (queued.delete(key)) fire(key);
    });
  };

  const wake = (key: string) => {
    const s = schedules(rec).get(key);
    if (!s || closing) return;
    const now = clock();
    const d = due(s.spec, Date.parse(s.seen), now);
    if (d.fire || d.missed > 0)
      keep(
        { kind: "seen", key, ts: utc(now) },
        note(rec, { kind: "seen", key, ts: utc(now) }),
      );
    if (d.missed > 0)
      say("info", "cron missed times", {
        key,
        missed: d.missed,
        policy: s.spec.missed ?? "discard",
      });
    if (d.fire) fire(key);
    clearTimeout(timers.get(key));
    timers.set(
      key,
      setTimeout(
        () => wake(key),
        Math.min(Math.max(0, d.next - clock()), MAX_TIMER),
      ),
    );
  };

  const arm = (a: CronArm, from: Submission) => {
    const key = `${from.module.hash}:${a.at.join(".")}`;
    const submission: Submission = {
      ...from,
      tree: { at: a.at },
      input: a.input,
    };
    const current = schedules(rec).get(key);
    const same =
      current &&
      canonical({
        spec: current.spec,
        s: { ...current.submission, trace_id: "" },
      }) === canonical({ spec: a.spec, s: { ...submission, trace_id: "" } });
    if (!same) {
      const entry: MachineEntry = {
        kind: "armed",
        key,
        ts: utc(clock()),
        spec: a.spec,
        submission,
      };
      keep(entry, note(rec, entry));
      say("info", "cron armed", { key, at: a.spec.at, tz: a.spec.tz ?? "UTC" });
    }
    clearTimeout(timers.get(key));
    const next = nextFire(a.spec, clock());
    timers.set(
      key,
      setTimeout(
        () => wake(key),
        Math.min(Math.max(0, next - clock()), MAX_TIMER),
      ),
    );
  };

  // --- resume after a rebuild ---------------------------------------------
  for (const ticket of unfinished(rec)) start(ticket);
  if (pending(rec).length > 0) drain();
  for (const key of schedules(rec).keys()) wake(key);

  // --- socket -------------------------------------------------------------
  if (existsSync(options.socket)) {
    if (await reachable(options.socket))
      throw new Error(`a service already listens on ${options.socket}`);
    unlinkSync(options.socket);
  }
  const conns = new Set<Socket>();
  const server: Server = createServer((conn) => {
    conns.add(conn);
    conn.on("close", () => conns.delete(conn));
    conn.on("error", () => conns.delete(conn));
    let buffer = "";
    let lineNo = 0;
    const reply = (value: unknown) => {
      if (!conn.destroyed) conn.write(`${JSON.stringify(value)}\n`);
    };
    conn.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        lineNo++;
        if (line.trim() === "") continue;
        handleLine(line, lineNo, reply);
      }
    });
  });
  const handleLine = (line: string, n: number, reply: (v: unknown) => void) => {
    const [parsed] = readLines(line);
    if (!parsed?.ok) {
      return reply({
        ok: false,
        line: n,
        error: envelope("line_malformed", parsed?.error ?? "empty", uuidv7()),
      });
    }
    const msg = parsed.value as {
      op?: unknown;
      submission?: unknown;
      wait?: unknown;
    };
    if (msg.op === "view") {
      return reply({
        ok: true,
        line: n,
        pending: pending(rec),
        unfinished: unfinished(rec),
        schedules: [...schedules(rec).keys()],
      });
    }
    if (msg.op !== "submit") {
      return reply({
        ok: false,
        line: n,
        error: envelope("op_unknown", `unknown op ${String(msg.op)}`, uuidv7()),
      });
    }
    const a = accept(msg.submission as Submission);
    if (!a.ok) return reply({ ok: false, line: n, error: a.error });
    reply({ ok: true, line: n, ticket: a.ticket });
    if (msg.wait === true)
      void a.done.then((o) => reply({ line: n, ticket: a.ticket, ...o }));
  };
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socket, () => resolve());
  });
  say("info", "service listening", { socket: options.socket });

  return {
    socket: options.socket,
    accept,
    record: () => rec,
    close: async () => {
      closing = true;
      for (const t of timers.values()) clearTimeout(t);
      for (const c of conns) c.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all(finished.values());
    },
  };
}

export function reachable(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const c = createConnection(socket);
    c.once("connect", () => {
      c.destroy();
      resolve(true);
    });
    c.once("error", () => resolve(false));
  });
}

export type Reply =
  | { readonly ok: true; readonly ticket: number; readonly outcome?: Outcome }
  | { readonly ok: false; readonly error: Envelope };

/**
 * Hand a submission to the service on `socket`. Resolves null when no service
 * listens there (the caller then runs it in place).
 */
export function submitTo(
  socket: string,
  submission: Submission,
  wait: boolean,
): Promise<Reply | null> {
  return new Promise((resolve) => {
    const c = createConnection(socket);
    let buffer = "";
    let ticket: number | undefined;
    let settled = false;
    const settle = (v: Reply | null) => {
      if (settled) return;
      settled = true;
      c.destroy();
      resolve(v);
    };
    c.once("error", () =>
      settle(
        ticket === undefined
          ? null
          : {
              ok: false,
              error: envelope(
                "service_lost",
                "the service went away",
                submission.trace_id,
              ),
            },
      ),
    );
    c.once("connect", () =>
      c.write(`${JSON.stringify({ op: "submit", submission, wait })}\n`),
    );
    c.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      for (const l of readLines(
        buffer.slice(0, buffer.lastIndexOf("\n") + 1),
      )) {
        if (!l.ok) continue;
        const m = l.value as {
          ok?: boolean;
          ticket?: number;
          error?: Envelope;
          result?: unknown;
          run?: string;
          receipt?: string | null;
        };
        if (m.ok === false) return settle({ ok: false, error: m.error! });
        if (m.ok === true && typeof m.ticket === "number") {
          ticket = m.ticket;
          if (!wait) return settle({ ok: true, ticket });
        } else if (m.result !== undefined && ticket !== undefined) {
          return settle({
            ok: true,
            ticket,
            outcome: {
              result: m.result as Outcome["result"],
              run: m.run!,
              receipt: m.receipt ?? null,
            },
          });
        }
      }
      buffer = buffer.slice(buffer.lastIndexOf("\n") + 1);
    });
    c.once("close", () =>
      settle(
        ticket === undefined
          ? null
          : {
              ok: false,
              error: envelope(
                "service_lost",
                "the service closed the connection",
                submission.trace_id,
              ),
            },
      ),
    );
  });
}
