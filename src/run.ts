// The container side: one run's life (submitted → admitted | denied → running →
// suspended ⇄ running → done | failed), admission before every effect, receipts
// in the journal, and replay from the journal.
import {
  ControlSignal,
  EffectTree,
  Err,
  Focus,
  ResultOps,
  type BerylxNode,
  type Darkcore,
  type EffectRef,
  type Result,
} from "@minamorl/berylx";
import {
  canonical,
  coded,
  envelope,
  envelopeOf,
  newSeed,
  randomAt,
  utc,
  uuidv7,
} from "./clock.ts";
import { remote } from "./effects.ts";
import {
  CRON,
  ON,
  indexTree,
  metaOf,
  placementConflict,
  type ControlPayload,
} from "./gear.ts";
import { checkEntry } from "./journal.ts";
import { defaultPorts } from "./ports.ts";
import type {
  AuthorityData,
  CronArm,
  Entry,
  Envelope,
  Gear,
  JournalSink,
  ModuleRef,
  Origin,
  Outcome,
  Policy,
  Port,
  PortContext,
  Question,
  RunResult,
  RunState,
  Submission,
  Suspend,
  Transport,
  Verdict,
} from "./types.ts";

export interface RunOptions {
  /** The effects this run may perform: the authority ceiling. Nothing else is allowed. */
  readonly allow?: readonly EffectRef<any, any>[];
  /** Admission policy; admits everything inside the ceiling when omitted. */
  readonly policy?: Policy;
  /** Extra or replacing ports, in an explicit list. */
  readonly ports?: readonly Port[];
  /** Transports to named sites, supplied from outside the library. */
  readonly sites?: Readonly<Record<string, Transport>>;
  readonly journal?: JournalSink;
  readonly seed?: number;
  readonly origin?: Origin;
  /** This machine's name, used as the origin of submissions to other sites. */
  readonly machine?: string;
  /** How many times the run may descend to another site (default 4). */
  readonly depth?: number;
  /** How many effects the run may start; unlimited when omitted. */
  readonly budget?: number | null;
  /** The module the gear came from; needed for on() and checked on replay. */
  readonly module?: { readonly ref: ModuleRef; readonly root: BerylxNode<any> };
  /** Set by a service: cron nodes arm schedules instead of running once. */
  readonly arm?: (arm: CronArm) => void;
  /** Aborting suspends the run at its next effect. */
  readonly signal?: AbortSignal;
  readonly trace_id?: string;
}

/** Admits everything inside the authority ceiling. */
export const admitAll: Policy = Object.freeze({
  judge: (): Verdict => ({ admit: true }),
});

type ReceiptEntry = Extract<Entry, { kind: "receipt" }>;
type Signal = {
  readonly kind: "suspend" | "deny" | "fail";
  readonly envelope: Envelope;
};

const signals = new WeakMap<object, Signal>();

function raise(kind: Signal["kind"], env: Envelope): never {
  const s = new ControlSignal(env.message);
  signals.set(s, { kind, envelope: env });
  throw s;
}

function isSuspend(raw: unknown): raw is Suspend {
  return (
    raw !== null &&
    typeof raw === "object" &&
    typeof (raw as { suspend?: unknown }).suspend === "string" &&
    Object.keys(raw).length === 1
  );
}

function judge(policy: Policy, q: Question): Verdict {
  try {
    return policy.judge(q);
  } catch (e) {
    return { admit: false, code: "policy_error", message: String(e) };
  }
}

/** Run a gear once. Input passed in process is not checked again. */
export async function run<I, O>(
  g: Gear<I, O>,
  input: I,
  options: RunOptions = {},
): Promise<RunResult<O>> {
  return (await execute(g, input, options)).result as RunResult<O>;
}

/** Continue a run from its journal: recorded effects are read back, not redone. */
export async function resume<I, O>(
  g: Gear<I, O>,
  entries: readonly Entry[],
  options: RunOptions = {},
): Promise<RunResult<O>> {
  return (await resumeOutcome(g, entries, options)).result as RunResult<O>;
}

export async function resumeOutcome(
  g: Gear<unknown, unknown> | Gear<any, any>,
  entries: readonly Entry[],
  options: RunOptions,
): Promise<Outcome> {
  const trace_id = options.trace_id ?? uuidv7();
  const refuse = (code: string, message: string, run = "") => ({
    result: {
      state: "failed",
      run,
      error: envelope(code, message, trace_id),
    } as const,
    run,
    receipt: null,
  });
  const bad = entries.findIndex((e) => checkEntry(e) !== null);
  if (bad >= 0) {
    return refuse(
      "journal_unreadable",
      `entry ${bad + 1}: ${checkEntry(entries[bad])}`,
    );
  }
  const submitted = [...entries]
    .reverse()
    .find((e) => e.kind === "state" && e.state === "submitted");
  if (submitted?.kind !== "state" || submitted.data === undefined) {
    return refuse("journal_unreadable", "no submitted run in the journal");
  }
  const runId = submitted.run;
  const own = entries.filter((e) => e.run === runId);
  const data = submitted.data as {
    input?: unknown;
    seed?: unknown;
    writer?: unknown;
    origin?: Origin;
    trace_id?: unknown;
  };
  const last = [...own].reverse().find((e) => e.kind === "state");
  const lastReceipt = [...own].reverse().find((e) => e.kind === "receipt");
  const receiptId = lastReceipt?.kind === "receipt" ? lastReceipt.id : null;
  if (
    last?.kind === "state" &&
    (last.state === "done" ||
      last.state === "failed" ||
      last.state === "denied")
  ) {
    return {
      result: recorded(runId, last.state, last.data, trace_id),
      run: runId,
      receipt: receiptId,
    };
  }
  const writer = options.module?.ref.hash ?? null;
  if (data.writer !== writer) {
    return refuse(
      "replay_refused",
      `journal was written by module ${String(data.writer)}, current module is ${String(writer)}`,
      runId,
    );
  }
  let input: unknown = data.input;
  if (g.parse) {
    try {
      input = g.parse(data.input);
    } catch (e) {
      return refuse(
        "journal_unreadable",
        `recorded input: ${String(e)}`,
        runId,
      );
    }
  }
  return execute(
    g,
    input,
    {
      ...options,
      ...(typeof data.seed === "number" ? { seed: data.seed } : {}),
      ...(data.origin ? { origin: data.origin } : {}),
      trace_id: typeof data.trace_id === "string" ? data.trace_id : trace_id,
    },
    { run: runId, entries: own },
  );
}

function recorded(
  run: string,
  state: RunState,
  data: Readonly<Record<string, unknown>> | undefined,
  trace_id: string,
): RunResult<unknown> {
  const env = (key: string) =>
    (data?.[key] as Envelope | undefined) ?? envelope(state, state, trace_id);
  switch (state) {
    case "done":
      return { state, run, value: data?.value };
    case "denied":
      return { state, run, reason: env("reason") };
    default:
      return { state: "failed", run, error: env("error") };
  }
}

/** Run a gear and also report the run id and its last receipt. */
export async function execute(
  g: Gear<any, any>,
  input: unknown,
  o: RunOptions,
  prior?: { readonly run: string; readonly entries: readonly Entry[] },
): Promise<Outcome> {
  const runId = prior?.run ?? uuidv7();
  const trace_id = o.trace_id ?? uuidv7();
  const seed = o.seed ?? newSeed();
  const origin: Origin = o.origin ?? {
    machine: o.machine ?? "local",
    submitter: "local",
  };
  const append = o.journal?.append ?? (() => {});
  const priorEntries = prior?.entries ?? [];
  let tick = priorEntries.reduce((m, e) => Math.max(m, e.tick), 0);
  let lastReceipt: string | null = null;
  const replays = new Map<number, ReceiptEntry>();
  for (const e of priorEntries) {
    if (e.kind !== "receipt") continue;
    lastReceipt = e.id;
    if (e.outcome === "ok" || e.outcome === "error") replays.set(e.call, e);
  }
  let nextCall = 0;
  let used = 0;
  const allowTags = new Set((o.allow ?? []).map((e) => e.tag));
  const authority: AuthorityData = {
    allow: [...allowTags],
    depth: o.depth ?? 4,
    budget: o.budget ?? null,
  };
  const policy = o.policy ?? admitAll;
  const ports = new Map<string, Port>();
  for (const p of [...defaultPorts, ...(o.ports ?? [])])
    ports.set(p.effect.tag, p);
  let index: ReadonlyMap<BerylxNode<any>, readonly number[]> | undefined;
  const pathOf = (node: BerylxNode<any>) =>
    o.module ? (index ??= indexTree(o.module.root)).get(node) : undefined;

  const stamp = () => ({ v: 1 as const, run: runId, tick: ++tick, ts: utc() });
  const state = (s: RunState, data?: Record<string, unknown>) =>
    append({ ...stamp(), kind: "state", state: s, ...(data ? { data } : {}) });
  const receipt = (
    call: number,
    tag: string,
    payload: unknown,
    outcome: ReceiptEntry["outcome"],
    grounds: Record<string, unknown>,
    extra: { raw?: unknown; error?: Envelope },
  ) => {
    const id = uuidv7();
    append({
      ...stamp(),
      kind: "receipt",
      id,
      prev: lastReceipt,
      call,
      tag,
      payload,
      outcome,
      grounds,
      ...extra,
    });
    lastReceipt = id;
  };
  const end = (result: RunResult<unknown>): Outcome => {
    const { state: s, run: _run, ...data } = result;
    state(s, data);
    return { result, run: runId, receipt: lastReceipt };
  };

  if (!prior) {
    state("submitted", {
      input,
      origin,
      seed,
      trace_id,
      writer: o.module?.ref.hash ?? null,
      module: o.module?.ref ?? null,
      authority,
    });
    const conflict = placementConflict(g.node);
    if (conflict) {
      return end({
        state: "denied",
        run: runId,
        reason: envelope(
          "placement_conflict",
          `siblings place the same node on ${conflict.sites.join(" and ")}`,
          trace_id,
          { ...conflict },
        ),
      });
    }
    const verdict = judge(policy, {
      kind: "run",
      run: runId,
      origin,
      module: o.module?.ref ?? null,
      input,
    });
    if (!verdict.admit) {
      return end({
        state: "denied",
        run: runId,
        reason: envelope(
          verdict.code ?? "denied_by_policy",
          verdict.message,
          trace_id,
        ),
      });
    }
    state("admitted");
  }
  state("running");

  const ctx = (call: number): PortContext => ({
    run: runId,
    call,
    seed,
    trace_id,
    sites: o.sites ?? {},
    ...(o.signal ? { signal: o.signal } : {}),
    random: () => randomAt(seed, call),
    suspend: (reason) => ({ suspend: reason }),
  });

  async function gate(
    effect: EffectRef<any, any>,
    given: unknown,
  ): Promise<unknown> {
    // Bookkeeping: synchronous, so it is indivisible. Execution happens after it.
    const payload = given ?? null;
    const call = nextCall++;
    const tag = effect.tag;
    used++;
    const replay = replays.get(call);
    if (replay) {
      if (
        replay.tag !== tag ||
        canonical(replay.payload) !== canonical(payload)
      ) {
        raise(
          "fail",
          envelope(
            "replay_mismatch",
            `call ${call} does not match the journal`,
            trace_id,
            {
              call,
              recorded: { tag: replay.tag, payload: replay.payload },
              requested: { tag, payload },
            },
          ),
        );
      }
      if (replay.outcome === "error") {
        throw coded(
          replay.error?.code ?? "effect_failed",
          replay.error?.message ?? "",
        );
      }
      try {
        return await effect.decode(replay.raw);
      } catch (e) {
        raise(
          "fail",
          envelope(
            "replay_unreadable",
            `call ${call}: ${String(e)}`,
            trace_id,
            { call },
          ),
        );
      }
    }
    // Every effect call is journaled as a request, then as a receipt for its result.
    append({ ...stamp(), kind: "request", call, tag, payload });
    const grounds: Record<string, unknown> = {
      authority: { ...authority, used },
      origin,
      request_tick: tick,
    };
    const deny = (code: string, message: string): never => {
      const env = envelope(code, message, trace_id, {
        tag,
        call,
        admission: "denied",
      });
      receipt(
        call,
        tag,
        payload,
        "denied",
        { ...grounds, verdict: { admit: false, code, message } },
        { error: env },
      );
      raise("deny", env);
    };
    if (o.signal?.aborted) {
      receipt(call, tag, payload, "suspended", grounds, {});
      raise(
        "suspend",
        envelope("interrupted", "the run was interrupted", trace_id, { call }),
      );
    }
    if (!allowTags.has(tag))
      deny("outside_authority", `${tag} is not in the run's allow list`);
    if (authority.budget !== null && used > authority.budget) {
      deny("budget_exhausted", `the run may start ${authority.budget} effects`);
    }
    if (tag === remote.tag && authority.depth < 1) {
      deny("depth_exhausted", "the run may not descend to another site");
    }
    const verdict = judge(policy, {
      kind: "effect",
      run: runId,
      origin,
      tag,
      payload,
      call,
      tick,
    });
    if (!verdict.admit)
      deny(verdict.code ?? "denied_by_policy", verdict.message);
    grounds.verdict = verdict;
    const port = ports.get(tag)!;
    let raw: unknown;
    try {
      raw = await port.handle(payload, ctx(call));
    } catch (e) {
      const env = envelopeOf(e, trace_id, "effect_failed");
      receipt(call, tag, payload, "error", grounds, { error: env });
      throw coded(env.code, env.message);
    }
    if (isSuspend(raw)) {
      receipt(call, tag, payload, "suspended", grounds, {});
      raise(
        "suspend",
        envelope("suspended", raw.suspend, trace_id, { call, tag }),
      );
    }
    let value: unknown;
    try {
      value = await effect.decode(raw);
    } catch (e) {
      const env = envelopeOf(e, trace_id, "effect_answer_invalid");
      receipt(call, tag, payload, "error", grounds, { raw, error: env });
      throw coded(env.code, env.message);
    }
    receipt(call, tag, payload, "ok", grounds, { raw });
    return value;
  }

  let handlers: Darkcore.AsyncHandlerMap = {};
  const cronControl = async ({
    node,
    focus,
  }: ControlPayload): Promise<Result> => {
    const meta = metaOf(node);
    if (meta?.kind !== "cron")
      throw coded("not_a_cron_node", "cron control on another node");
    const at = pathOf(meta.child);
    if (o.arm && at !== undefined) {
      o.arm({ spec: meta.spec, at, input: focus.toObject() });
      return ResultOps.ok(focus);
    }
    return EffectTree.runSubtreeAsync(meta.child, focus, handlers);
  };
  const onControl = async ({
    node,
    focus,
  }: ControlPayload): Promise<Result> => {
    const meta = metaOf(node);
    if (meta?.kind !== "on")
      throw coded("not_an_on_node", "on control on another node");
    const at = pathOf(meta.child);
    if (!o.module || at === undefined) {
      throw coded(
        "remote_needs_module",
        "on() runs only gears loaded from a module",
      );
    }
    const submission: Submission = {
      v: 1,
      module: o.module.ref,
      input: focus.toObject(),
      tree: { at },
      origin: {
        machine: o.machine ?? origin.machine,
        submitter: origin.submitter,
      },
      authority: {
        allow: authority.allow,
        depth: authority.depth - 1,
        budget:
          authority.budget === null
            ? null
            : Math.max(0, authority.budget - used - 1),
      },
      trace_id,
    };
    const outcome = (await gated(remote, {
      site: meta.site,
      submission,
    })) as Outcome;
    const r = outcome.result;
    if (r.state === "done") return ResultOps.ok(Focus.of(r.value));
    const env = r.state === "failed" ? r.error : r.reason;
    throw coded(
      `remote_${r.state}`,
      `${meta.site}: ${env.code}: ${env.message}`,
    );
  };
  // The first denial, suspension or failure decides the run even if a decoder
  // never awaited the answer that carried it.
  let raised: Signal | undefined;
  const gated = (
    effect: EffectRef<any, any>,
    payload: unknown,
  ): Promise<unknown> => {
    const p = gate(effect, payload);
    p.catch((e: unknown) => {
      const s =
        e !== null && typeof e === "object" ? signals.get(e) : undefined;
      if (s && !raised) raised = s;
    });
    return p;
  };
  handlers = EffectTree.asyncRealHandlers({
    ...Object.fromEntries(
      [...ports.values()].map((p) => [
        p.effect.tag,
        (payload: unknown) => gated(p.effect, payload),
      ]),
    ),
    [CRON.tag]: (payload) => cronControl(payload as ControlPayload),
    [ON.tag]: (payload) => onControl(payload as ControlPayload),
  });

  // A running run ends only as suspended, done or failed: an effect denied while
  // running fails the run (its receipt says denied). "denied" is decided at submission.
  const signalled = (s: Signal): Outcome =>
    s.kind === "suspend"
      ? end({ state: "suspended", run: runId, reason: s.envelope })
      : end({ state: "failed", run: runId, error: s.envelope });
  try {
    const result = await EffectTree.runAsync(g.node, input, handlers);
    if (raised) return signalled(raised);
    if (!(result instanceof Err)) {
      return end({ state: "done", run: runId, value: result.focus.toObject() });
    }
    return end({
      state: "failed",
      run: runId,
      error: envelope(result.code, result.message, trace_id, {
        failedNode: result.failedNode,
        trace: result.trace,
      }),
    });
  } catch (e) {
    const s =
      raised ??
      (e !== null && typeof e === "object" ? signals.get(e) : undefined);
    if (s) return signalled(s);
    return end({
      state: "failed",
      run: runId,
      error: envelopeOf(e, trace_id, "run_failed"),
    });
  }
}
