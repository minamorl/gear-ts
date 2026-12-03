// Plain data shared by every part of gear. No classes: values and functions only.
import type { BerylxNode, EffectRef } from "@minamorl/berylx";

/** The house error envelope. Every refusal and failure is reported in this shape. */
export interface Envelope {
  readonly code: string;
  readonly message: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly trace_id: string;
}

/**
 * A gear: a berylx node in a container. `I` is the input type (the lay type S of
 * the node, or what `parse` returns); `O` is the output type R of the node.
 */
export interface Gear<I, O> {
  readonly kind: "gear";
  readonly node: BerylxNode<any>;
  /** Reads values that come from outside (service, CLI, other machines). */
  readonly parse?: (raw: unknown) => I;
  /** Type-only marker; never set at runtime. */
  readonly __types?: (input: I) => O;
}

export type GearInput<G> = G extends Gear<infer I, any> ? I : never;
export type GearOutput<G> = G extends Gear<any, infer O> ? O : never;

/** The one value a run ends in. */
export type RunResult<O> =
  | { readonly state: "done"; readonly run: string; readonly value: O }
  | {
      readonly state: "denied";
      readonly run: string;
      readonly reason: Envelope;
    }
  | { readonly state: "failed"; readonly run: string; readonly error: Envelope }
  | {
      readonly state: "suspended";
      readonly run: string;
      readonly reason: Envelope;
    };

export type RunState =
  | "submitted"
  | "admitted"
  | "denied"
  | "running"
  | "suspended"
  | "done"
  | "failed";

/** Who handed a gear over: the submitting machine and the submitter. */
export interface Origin {
  readonly machine: string;
  readonly submitter: string;
}

/** Authority as plain declaration data. It is a ceiling: it only narrows. */
export interface AuthorityData {
  readonly allow: readonly string[];
  /** How many more times a run may descend to another site. */
  readonly depth: number;
  /** How many effects a run may start; null is unlimited. */
  readonly budget: number | null;
}

export interface ModuleRef {
  readonly path: string;
  readonly hash: string;
}

/** Where in the module's composition tree to start, and an optional site. */
export interface TreeRef {
  readonly at: readonly number[];
  readonly on?: string;
}

/** What is handed to a service or another machine. Plain data; no closures. */
export interface Submission {
  readonly v: 1;
  readonly module: ModuleRef;
  readonly input: unknown;
  readonly tree: TreeRef;
  readonly origin: Origin;
  readonly authority: AuthorityData;
  readonly trace_id: string;
}

/** What a site answers for a submission: the result and the remote run's receipt. */
export interface Outcome {
  readonly result: RunResult<unknown>;
  readonly run: string;
  readonly receipt: string | null;
}

/** A question put to the admission policy. */
export type Question =
  | {
      readonly kind: "run";
      readonly run: string;
      readonly origin: Origin;
      readonly module: ModuleRef | null;
      readonly input: unknown;
    }
  | {
      readonly kind: "effect";
      readonly run: string;
      readonly origin: Origin;
      readonly tag: string;
      readonly payload: unknown;
      readonly call: number;
      readonly tick: number;
    };

export type Verdict =
  | { readonly admit: true }
  | { readonly admit: false; readonly code?: string; readonly message: string };

/** The admission policy: a plain object with a synchronous judge. */
export interface Policy {
  readonly judge: (question: Question) => Verdict;
}

/** Marker a port returns to suspend the run at this effect. */
export interface Suspend {
  readonly suspend: string;
}

export interface PortContext {
  readonly run: string;
  readonly call: number;
  readonly seed: number;
  readonly trace_id: string;
  readonly sites: Readonly<Record<string, Transport>>;
  readonly signal?: AbortSignal;
  /** A value in [0, 1) fixed by the run's seed and this call. */
  readonly random: () => number;
  readonly suspend: (reason: string) => Suspend;
}

/** A port: the handler of one effect. The registry of ports is an explicit list. */
export interface Port {
  readonly effect: EffectRef<any, any>;
  readonly handle: (payload: unknown, ctx: PortContext) => unknown;
}

/** Carries a submission to a named site. Supplied from outside the library. */
export type Transport = (submission: Submission) => Promise<Outcome>;

/** A cron node reached in a service: the service arms a schedule. */
export interface CronArm {
  readonly spec: CronSpec;
  /** Path of the cron node's child in the module's composition tree. */
  readonly at: readonly number[];
  readonly input: unknown;
}

export type Overlap = "skip" | "queue_once" | "parallel";
export type Missed = "run_once_on_wake" | "discard";

export interface CronSpec {
  /** Five fields: minute hour day-of-month month day-of-week. */
  readonly at: string;
  /** IANA time zone; UTC when omitted. */
  readonly tz?: string;
  readonly overlap?: Overlap;
  readonly missed?: Missed;
}

/** One line of a run journal. */
export type Entry =
  | {
      readonly v: 1;
      readonly kind: "state";
      readonly run: string;
      readonly tick: number;
      readonly ts: string;
      readonly state: RunState;
      readonly data?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly v: 1;
      readonly kind: "request";
      readonly run: string;
      readonly tick: number;
      readonly ts: string;
      readonly call: number;
      readonly tag: string;
      readonly payload: unknown;
    }
  | {
      readonly v: 1;
      readonly kind: "receipt";
      readonly run: string;
      readonly tick: number;
      readonly ts: string;
      readonly id: string;
      readonly prev: string | null;
      readonly call: number;
      readonly tag: string;
      readonly payload: unknown;
      readonly outcome: "ok" | "error" | "denied" | "suspended";
      readonly raw?: unknown;
      readonly error?: Envelope;
      readonly grounds: Readonly<Record<string, unknown>>;
    };

/** Where a run's journal goes, and what was written before (for resume). */
export interface JournalSink {
  readonly entries?: readonly Entry[];
  readonly append?: (entry: Entry) => void;
}
