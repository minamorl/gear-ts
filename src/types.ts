declare const types: unique symbol;

/** JSON data: the only values that cross a journal, a socket, or a machine. */
export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | { readonly [key: string]: Json };

/** The error envelope shared by every refusal and failure. */
export type ErrorEnvelope = {
  readonly code: string;
  readonly message: string;
  readonly details: { readonly [key: string]: unknown };
  readonly trace_id: string;
};

/** The single state a run ends in. */
export type Result<O> =
  | { readonly state: "done"; readonly value: O }
  | { readonly state: "denied"; readonly reason: ErrorEnvelope }
  | { readonly state: "failed"; readonly error: ErrorEnvelope }
  | { readonly state: "suspended" };

/** Who handed a gear over: the submitting machine and the submitter. */
export type Origin = { readonly machine: string; readonly user: string };

/** Content-addressed pointer to a program module. */
export type ModuleRef = { readonly path: string; readonly hash: string };

/** What an effect handler may read about the call it serves. */
export type EffectContext = {
  readonly run: string;
  readonly call: string;
  readonly seed: string;
  readonly sites: Sites | undefined;
};

/** An effect is a value: a journal name plus the handler that touches the world. */
export type Effect<I, O> = {
  readonly effect: string;
  readonly handle: (input: I, context: EffectContext) => O | PromiseLike<O>;
};

export type AnyEffect = Effect<never, unknown>;

/** Perform an effect. The result type is inferred from the effect value. */
export type Io = <I, O>(
  effect: Effect<I, O>,
  ...input: [I] extends [void] ? [input?: I] : [input: I]
) => Promise<O>;

/** What a step returns: the final value, or the next state. */
export type Step<S, O> = { readonly done: O } | { readonly next: S };

/** The event a machine receives on each step. */
export type Tick = { readonly tick: number };

export type CronOverlap = "skip" | "queue_once" | "parallel";
export type CronMissed = "run_once_on_wake" | "discard";

export type CronSpec = {
  readonly at: string;
  readonly tz?: string;
  readonly overlap?: CronOverlap;
  readonly missed?: CronMissed;
};

export type CronSchedule = {
  readonly at: string;
  readonly tz: string;
  readonly overlap: CronOverlap;
  readonly missed: CronMissed;
};

export type MachineNode = {
  readonly gear: "machine";
  readonly parse: ((raw: unknown) => unknown) | undefined;
  readonly init: (input: never) => unknown;
  readonly step: (state: never, event: Tick, io: Io) => unknown;
};
export type SeqNode = { readonly gear: "seq"; readonly parts: readonly Node[] };
export type ParNode = { readonly gear: "par"; readonly parts: readonly Node[] };
export type CronNode = {
  readonly gear: "cron";
  readonly schedule: CronSchedule;
  readonly body: Node;
};
export type OnNode = {
  readonly gear: "on";
  readonly site: string;
  readonly body: Node;
};
export type NoopNode = { readonly gear: "noop" };

/** The composition tree. Every node is a gear. */
export type Node =
  | MachineNode
  | SeqNode
  | ParNode
  | CronNode
  | OnNode
  | NoopNode;

type Phantom<I, O> = {
  readonly [types]?: {
    readonly input: (input: I) => void;
    readonly output: O;
  };
};

/** A gear taking I and producing O. The type parameters exist only at compile time. */
export type Gear<I, O> = Node & Phantom<I, O>;

export type AnyGear = Gear<never, unknown>;

export type InputOf<G> = G extends {
  readonly [types]?: { readonly input: (input: infer I) => void };
}
  ? I
  : never;

export type OutputOf<G> = G extends {
  readonly [types]?: { readonly output: infer O };
}
  ? O
  : never;

/** Plain-data outline of a composition tree, without code. */
export type Shape =
  | { readonly gear: "machine" | "noop" }
  | { readonly gear: "seq" | "par"; readonly parts: readonly Shape[] }
  | {
      readonly gear: "cron";
      readonly schedule: CronSchedule;
      readonly body: Shape;
    }
  | { readonly gear: "on"; readonly site: string; readonly body: Shape };

/** Authority as plain data. It only narrows as it travels. */
export type AuthorityData = {
  readonly allow: readonly string[];
  readonly depth: number;
  readonly budget: number | null;
};

/** The value handed to a service: a module pointer, an input and a tree. No closures. */
export type Submission = {
  readonly module: ModuleRef;
  readonly export: string;
  readonly at: readonly number[];
  readonly shape: Shape;
  readonly input?: Json;
  readonly origin: Origin;
  readonly authority: AuthorityData;
};

export type RemoteReply = {
  readonly result: Result<unknown>;
  readonly run: string;
  readonly receipt: string | null;
};

/** Machine list and transport, supplied from outside the library. */
export type Sites = {
  readonly self: string | undefined;
  readonly resolve: (site: string) => readonly string[];
  readonly send: (
    machine: string,
    submission: Submission,
  ) => Promise<RemoteReply>;
};

/** What admission sees for one effect call. */
export type AdmissionRequest = {
  readonly effect: string;
  readonly input: unknown;
  readonly origin: Origin;
  readonly run: string;
  readonly call: string;
};

export type Decision =
  | { readonly admit: true }
  | {
      readonly admit: false;
      readonly reason: string;
      readonly details?: { readonly [key: string]: unknown };
    };

/** Admission policy: a plain object with a judge. */
export type Policy = {
  readonly judge: (
    request: AdmissionRequest,
  ) => Decision | PromiseLike<Decision>;
};

/** Append-only line store. */
export type Journal = {
  readonly read: () => Promise<readonly string[]>;
  readonly append: (lines: readonly string[]) => Promise<void>;
};

/** Where the gear passed to run() sits inside its module. at = null: the gear wraps the export. */
export type Program = {
  readonly module: ModuleRef;
  readonly export: string;
  readonly at: readonly number[] | null;
};

export type RunOptions = {
  readonly allow: readonly AnyEffect[];
  readonly policy?: Policy;
  readonly journal?: Journal;
  readonly seed?: string;
  readonly origin?: Origin;
  readonly maxTicks?: number;
  readonly budget?: number;
  readonly depth?: number;
  readonly program?: Program;
  readonly sites?: Sites;
};
