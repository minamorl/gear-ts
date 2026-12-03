import { op, pure, runAsync, type Effect as Flow } from "@minamorl/darkcore";
import { hostname, userInfo } from "node:os";
import { remote } from "./effects.ts";
import { isEntry, portable, shape } from "./gear.ts";
import {
  FORMAT,
  isResult,
  memoryJournal,
  readJournal,
  type JournalRecord,
  type Outcome,
  type ReceiptRecord,
  type RunRecord,
} from "./journal.ts";
import type {
  AdmissionRequest,
  AnyEffect,
  Decision,
  Effect,
  ErrorEnvelope,
  Gear,
  Io,
  Journal,
  Json,
  MachineNode,
  Node,
  OnNode,
  Origin,
  Policy,
  Program,
  RemoteReply,
  Result,
  RunOptions,
  Sites,
  Submission,
} from "./types.ts";
import {
  asJson,
  canonical,
  envelope,
  isRecord,
  toEnvelope,
  ulid,
} from "./util.ts";

export const DEFAULT_DEPTH = 8;

type Address = readonly number[] | null;

export type Context = {
  readonly run: string;
  readonly seed: string;
  readonly origin: Origin;
  readonly allow: ReadonlyMap<string, AnyEffect>;
  readonly policy: Policy | undefined;
  readonly program: Program | undefined;
  readonly sites: Sites | undefined;
  readonly depth: number;
  readonly maxTicks: number | null;
  readonly ticks: ReadonlySet<string>;
  readonly replay: ReadonlyMap<string, ReceiptRecord>;
  readonly used: Set<string>;
  readonly end: Result<unknown> | null;
  budget: number | null;
  live: number;
  clock: number;
  prev: string | null;
  halt: Result<never> | null;
  queue: Promise<void>;
  writeError: ErrorEnvelope | null;
  readonly journal: Journal;
};

const now = () => new Date().toISOString();

export function localOrigin(): Origin {
  return { machine: hostname(), user: userInfo().username };
}

function failed(
  code: string,
  message: string,
  trace: string,
  details: { readonly [key: string]: unknown } = {},
): Result<never> {
  return {
    state: "failed",
    error: envelope(code, message, trace, details),
  };
}

function denied(
  code: string,
  message: string,
  trace: string,
  details: { readonly [key: string]: unknown } = {},
): Result<never> {
  return {
    state: "denied",
    reason: envelope(code, message, trace, details),
  };
}

function write(ctx: Context, record: JournalRecord): void {
  const line = JSON.stringify(record);
  ctx.queue = ctx.queue
    .then(() => ctx.journal.append([line]))
    .catch((error: unknown) => {
      ctx.writeError ??= toEnvelope(error, ctx.run, "journal_write_failed");
    });
}

/**
 * Open a run over a journal: start a new one, or pick up the recorded one.
 * The journal is the only source of truth; a recorded run is replayed, never trusted from memory.
 */
export async function open(
  input: unknown,
  options: RunOptions,
): Promise<Context | Result<never>> {
  const trace = ulid();
  const journal = options.journal ?? memoryJournal();
  const allow = new Map<string, AnyEffect>();
  for (const effect of options.allow) {
    const seen = allow.get(effect.effect);
    if (seen !== undefined && seen !== effect)
      return failed(
        "duplicate_effect",
        `two different effects are named "${effect.effect}"`,
        trace,
        { effect: effect.effect },
      );
    allow.set(effect.effect, effect);
  }
  let lines: readonly string[];
  try {
    lines = await journal.read();
  } catch (error) {
    return {
      state: "failed",
      error: toEnvelope(error, trace, "journal_read_failed"),
    };
  }
  const read = readJournal(lines);
  if (!read.ok)
    return failed(
      read.code,
      read.code === "legacy_journal"
        ? "the journal was not written by gear/1 and is not read back"
        : "a journal record could not be read",
      trace,
      { line: read.line },
    );
  const header = read.records[0] as RunRecord | undefined;
  const writer = options.program?.module ?? null;
  const inputJson = input === undefined ? undefined : asJson(portable(input));
  if (header !== undefined) {
    if ((header.writer?.hash ?? null) !== (writer?.hash ?? null))
      return failed(
        "replay_refused",
        "the journal was written by a different module",
        header.run,
        { recorded: header.writer, current: writer },
      );
    if (
      header.input !== undefined &&
      canonical(header.input) !== canonical(inputJson)
    )
      return failed(
        "replay_mismatch",
        "the input differs from the recorded input",
        header.run,
      );
  }
  const ticks = new Set<string>();
  const replay = new Map<string, ReceiptRecord>();
  let prev: string | null = null;
  let end: Result<unknown> | null = null;
  for (const r of read.records) {
    if (r.t === "tick") ticks.add(`${r.at}:${r.n}`);
    else if (r.t === "receipt") {
      replay.set(r.call, r);
      prev = r.id;
    } else if (r.t === "end") end = r.result as Result<unknown>;
  }
  const ctx: Context = {
    run: header?.run ?? trace,
    seed: header?.seed ?? options.seed ?? ulid(),
    origin: header?.origin ?? options.origin ?? localOrigin(),
    allow,
    policy: options.policy,
    program: options.program,
    sites: options.sites,
    depth: options.depth ?? DEFAULT_DEPTH,
    maxTicks: options.maxTicks ?? null,
    ticks,
    replay,
    used: new Set(),
    end,
    budget: options.budget ?? null,
    live: 0,
    clock: 0,
    prev,
    halt: null,
    queue: Promise.resolve(),
    writeError: null,
    journal,
  };
  if (header === undefined) {
    const record: RunRecord = {
      t: "run",
      format: FORMAT,
      run: ctx.run,
      ts: now(),
      seed: ctx.seed,
      writer,
      origin: ctx.origin,
      ...(inputJson === undefined ? {} : { input: inputJson }),
    };
    write(ctx, record);
  }
  return ctx;
}

const keyOf = (address: Address) =>
  address === null ? "~" : "/" + address.join("/");
const childOf = (address: Address, index: number): readonly number[] =>
  address === null ? [] : [...address, index];

function grounds(
  ctx: Context,
  decision: Decision,
  budget: number | null,
): Json {
  return {
    admission: decision as Json,
    policy: ctx.policy === undefined ? "none" : "custom",
    authority: {
      allow: [...ctx.allow.keys()],
      budget,
      depth: ctx.depth,
    },
    origin: ctx.origin,
  };
}

function denial(ctx: Context, decision: Decision, request: AdmissionRequest) {
  const reason =
    decision.admit === false
      ? envelope(
          decision.reason,
          `effect "${request.effect}" was not admitted`,
          ctx.run,
          { effect: request.effect, call: request.call, ...decision.details },
        )
      : envelope("denied", "denied", ctx.run);
  return { kind: "denied", reason } as const;
}

/** Perform one effect: admission, execution, receipt. Interpreted by darkcore; replay swaps the handlers. */
export async function perform<I, O>(
  ctx: Context,
  effect: Effect<I, O>,
  input: I,
  call: string,
): Promise<O> {
  if (ctx.halt !== null) throw haltReason(ctx.halt);
  const json = input === undefined ? null : asJson(input);
  if (json === undefined) {
    ctx.halt = failed(
      "unserializable_input",
      `the input of "${effect.effect}" is not JSON data`,
      ctx.run,
      { call },
    );
    throw haltReason(ctx.halt);
  }
  const request: AdmissionRequest = {
    effect: effect.effect,
    input: json,
    origin: ctx.origin,
    run: ctx.run,
    call,
  };
  const recorded = ctx.replay.get(call);
  if (
    recorded !== undefined &&
    (recorded.effect !== effect.effect ||
      canonical(recorded.input) !== canonical(json))
  ) {
    ctx.halt = failed(
      "replay_mismatch",
      "the call differs from the recorded call",
      ctx.run,
      {
        call,
        recorded: { effect: recorded.effect, input: recorded.input },
        current: { effect: effect.effect, input: json },
      },
    );
    throw haltReason(ctx.halt);
  }
  const flow: Flow<Outcome> = op("admit", request, (decision: Decision) =>
    decision.admit
      ? op("execute", request, (outcome: Outcome) =>
          op("record", { decision, outcome }, () => pure(outcome)),
        )
      : op(
          "record",
          { decision, outcome: denial(ctx, decision, request) },
          () => pure<Outcome>(denial(ctx, decision, request)),
        ),
  );
  const outcome = await runAsync(
    flow,
    recorded === undefined
      ? live(ctx, effect as AnyEffect, input, request)
      : replayed(ctx, recorded),
  );
  if (outcome.kind === "value") return outcome.value as O;
  if (outcome.kind === "error") throw outcome.error;
  ctx.halt ??= { state: "denied", reason: outcome.reason };
  throw outcome.reason;
}

function haltReason(halt: Result<never>): ErrorEnvelope {
  if (halt.state === "denied") return halt.reason;
  if (halt.state === "failed") return halt.error;
  return envelope("halted", "the run is halting", "");
}

function live(
  ctx: Context,
  effect: AnyEffect,
  input: unknown,
  request: AdmissionRequest,
) {
  // the budget left right after this call was counted at its start
  let budgetAtStart: number | null = ctx.budget;
  return {
    admit: async (): Promise<Decision> => {
      if (ctx.allow.get(effect.effect) !== effect)
        return { admit: false, reason: "not_allowed" };
      if (ctx.budget !== null && ctx.budget <= 0)
        return { admit: false, reason: "budget_exhausted" };
      if (ctx.policy === undefined) return { admit: true };
      try {
        return await ctx.policy.judge(request);
      } catch (error) {
        return {
          admit: false,
          reason: "policy_error",
          details: { message: toEnvelope(error, ctx.run).message },
        };
      }
    },
    execute: async (): Promise<Outcome> => {
      if (ctx.budget !== null) {
        // another branch spent the budget while this call waited for the policy
        if (ctx.budget <= 0)
          return denial(
            ctx,
            { admit: false, reason: "budget_exhausted" },
            request,
          );
        ctx.budget -= 1;
      }
      budgetAtStart = ctx.budget;
      try {
        const value = await effect.handle(input as never, {
          run: ctx.run,
          call: request.call,
          seed: ctx.seed,
          sites: ctx.sites,
        });
        const json = value === undefined ? null : asJson(value);
        if (json === undefined)
          return {
            kind: "error",
            error: envelope(
              "unserializable_value",
              `effect "${effect.effect}" returned a value that is not JSON data`,
              ctx.run,
            ),
          };
        return { kind: "value", value: json };
      } catch (error) {
        return {
          kind: "error",
          error: toEnvelope(error, ctx.run, "effect_error"),
        };
      }
    },
    record: ({
      decision,
      outcome,
    }: {
      decision: Decision;
      outcome: Outcome;
    }) => {
      const id = ulid();
      write(ctx, {
        t: "receipt",
        id,
        run: ctx.run,
        prev: ctx.prev,
        call: request.call,
        effect: request.effect,
        input: request.input as Json,
        outcome,
        grounds: grounds(ctx, decision, budgetAtStart),
        clock: ctx.clock,
        ts: now(),
      });
      ctx.prev = id;
      return null;
    },
  };
}

function replayed(ctx: Context, recorded: ReceiptRecord) {
  ctx.used.add(recorded.call);
  return {
    admit: (): Decision =>
      recorded.outcome.kind === "denied"
        ? { admit: false, reason: recorded.outcome.reason.code }
        : { admit: true },
    execute: (): Outcome => {
      if (ctx.budget !== null) ctx.budget -= 1;
      return recorded.outcome;
    },
    record: () => null,
  };
}

function ioFor(ctx: Context, stepKey: string): Io {
  let k = 0;
  return (effect, ...input) =>
    perform(ctx, effect, input[0] as never, `${stepKey}.${k++}`);
}

/** Drive one step of a machine against a context (used by services that advance machines explicitly). */
export function stepIo(ctx: Context, key: string): Io {
  return ioFor(ctx, key);
}

async function execMachine(
  ctx: Context,
  node: MachineNode,
  input: unknown,
  address: Address,
): Promise<Result<unknown>> {
  const key = keyOf(address);
  let state: unknown;
  try {
    state = await (node.init as (input: unknown) => unknown)(input);
  } catch (error) {
    return { state: "failed", error: toEnvelope(error, ctx.run) };
  }
  const step = node.step as (
    s: unknown,
    e: { tick: number },
    io: Io,
  ) => unknown;
  for (let n = 0; ; n++) {
    if (ctx.halt !== null) return ctx.halt;
    const tickKey = `${key}:${n}`;
    if (!ctx.ticks.has(tickKey)) {
      if (ctx.maxTicks !== null && ctx.live >= ctx.maxTicks)
        return { state: "suspended" };
      ctx.live += 1;
      write(ctx, {
        t: "tick",
        run: ctx.run,
        at: key,
        n,
        clock: ctx.clock,
        ts: now(),
      });
    }
    ctx.clock += 1;
    let r: unknown;
    try {
      r = await step(state, { tick: n }, ioFor(ctx, tickKey));
    } catch (error) {
      if (ctx.halt !== null) return ctx.halt;
      return { state: "failed", error: toEnvelope(error, ctx.run) };
    }
    if (ctx.halt !== null) return ctx.halt;
    if (isRecord(r) && "done" in r) return { state: "done", value: r.done };
    if (isRecord(r) && "next" in r) {
      state = r.next;
      continue;
    }
    return failed(
      "bad_step",
      "step must return { done } or { next }",
      ctx.run,
      {
        at: key,
      },
    );
  }
}

function isReply(v: unknown): v is RemoteReply {
  return (
    isRecord(v) &&
    isResult(v.result) &&
    typeof v.run === "string" &&
    (v.receipt === null || typeof v.receipt === "string")
  );
}

async function execOn(
  ctx: Context,
  node: OnNode,
  input: unknown,
  address: Address,
): Promise<Result<unknown>> {
  const body = childOf(address, 0);
  const sites = ctx.sites;
  const found = sites === undefined ? [] : sites.resolve(node.site);
  if (sites === undefined || found.length !== 1)
    return denied(
      found.length === 0 ? "site_unresolved" : "site_ambiguous",
      `site "${node.site}" does not name exactly one machine`,
      ctx.run,
      { site: node.site, candidates: found },
    );
  const target = found[0] as string;
  if (target === sites.self) return exec(ctx, node.body, input, body);
  if (ctx.program === undefined)
    return failed(
      "no_module_ref",
      "running on another machine needs the program module",
      ctx.run,
    );
  if (ctx.depth <= 0)
    return denied("depth_exhausted", "the submission depth ran out", ctx.run);
  // the other machine checks the input with its own entry parse
  const json = input === undefined ? undefined : asJson(portable(input));
  if (input !== undefined && json === undefined)
    return failed(
      "unserializable_input",
      "the input sent to another machine must be JSON data",
      ctx.run,
    );
  const submission: Submission = {
    module: ctx.program.module,
    export: ctx.program.export,
    at: body,
    shape: shape(node.body),
    ...(json === undefined ? {} : { input: json }),
    origin: ctx.origin,
    authority: {
      allow: [...ctx.allow.keys()],
      depth: ctx.depth - 1,
      budget: ctx.budget,
    },
  };
  let reply: unknown;
  try {
    reply = await perform(
      ctx,
      remote,
      { machine: target, submission },
      `${keyOf(address)}:on`,
    );
  } catch (error) {
    if (ctx.halt !== null) return ctx.halt;
    return { state: "failed", error: toEnvelope(error, ctx.run) };
  }
  if (!isReply(reply))
    return failed("bad_reply", "the remote reply is malformed", ctx.run);
  return reply.result;
}

async function execNode(
  ctx: Context,
  node: Node,
  input: unknown,
  address: Address,
): Promise<Result<unknown>> {
  switch (node.gear) {
    case "noop":
      return { state: "done", value: input };
    case "machine":
      return execMachine(ctx, node, input, address);
    case "seq": {
      let value = input;
      for (const [i, part] of node.parts.entries()) {
        const r = await exec(ctx, part, value, childOf(address, i));
        if (r.state !== "done") return r;
        value = r.value;
      }
      return { state: "done", value };
    }
    case "par": {
      const results = await Promise.all(
        node.parts.map((part, i) =>
          exec(
            ctx,
            part,
            isEntry(input) ? input.values[i] : input,
            childOf(address, i),
          ),
        ),
      );
      for (const state of ["failed", "denied", "suspended"] as const) {
        const hit = results.find((r) => r.state === state);
        if (hit !== undefined) return hit;
      }
      return {
        state: "done",
        value: results.map((r) => (r as { value: unknown }).value),
      };
    }
    case "cron":
      return exec(ctx, node.body, input, childOf(address, 0));
    case "on":
      return execOn(ctx, node, input, address);
  }
}

async function exec(
  ctx: Context,
  node: Node,
  input: unknown,
  address: Address,
): Promise<Result<unknown>> {
  try {
    return await execNode(ctx, node, input, address);
  } catch (error) {
    return { state: "failed", error: toEnvelope(error, ctx.run) };
  }
}

/** Close a run: check the replay was used up, flush the journal, record the end. */
export async function close(
  ctx: Context,
  result: Result<unknown>,
): Promise<Result<unknown>> {
  let out = result;
  if (
    (out.state === "done" || out.state === "denied") &&
    ctx.used.size < ctx.replay.size
  ) {
    const unused = [...ctx.replay.keys()].filter((c) => !ctx.used.has(c));
    out = failed(
      "replay_mismatch",
      "recorded calls were not made again",
      ctx.run,
      { unused },
    );
  }
  await ctx.queue;
  if (ctx.writeError !== null)
    return { state: "failed", error: ctx.writeError };
  if (out.state !== "suspended") {
    const json = asJson(out);
    if (json !== undefined) {
      write(ctx, { t: "end", run: ctx.run, result: json, ts: now() });
      await ctx.queue;
      if (ctx.writeError !== null)
        return { state: "failed", error: ctx.writeError };
    }
  }
  return out;
}

/**
 * Run a gear once. Effects are allowed by value; the result is one state.
 * Given a journal that already holds this run, the run resumes by replaying it.
 */
export async function run<I, O>(
  g: Gear<I, O>,
  input: I,
  options: RunOptions,
): Promise<Result<O>> {
  const ctx = await open(input, options);
  if (!("run" in ctx)) return ctx;
  if (ctx.end !== null) return ctx.end as Result<O>;
  const start: Address =
    options.program === undefined ? [] : options.program.at;
  // at = null means "an on() wrapped around the export": only an on node can stand there
  if (start === null && g.gear !== "on")
    return (await close(
      ctx,
      failed(
        "bad_program",
        "program.at is null but the gear is not an on() wrapper",
        ctx.run,
      ),
    )) as Result<O>;
  const result = await exec(ctx, g, input, start);
  return (await close(ctx, result)) as Result<O>;
}
