import { schedule } from "./cron.ts";
import type {
  AnyGear,
  CronSpec,
  Gear,
  InputOf,
  Io,
  Node,
  OutputOf,
  Shape,
  Step,
  Tick,
} from "./types.ts";

const KINDS = new Set(["machine", "seq", "par", "cron", "on", "noop"]);

/** Whether a value is a gear (a composition-tree node). */
export function isGear(value: unknown): value is AnyGear {
  return (
    typeof value === "object" &&
    value !== null &&
    KINDS.has((value as { gear?: unknown }).gear as string)
  );
}

/** The gear that does nothing: the unit of seq. */
export const noop: Gear<any, any> = Object.freeze({ gear: "noop" });

/** A state machine: the smallest unit. step returns { done } or { next }. */
export function machine<I, S, O>(def: {
  readonly parse?: (raw: unknown) => I;
  readonly init: (input: I) => S;
  readonly step: (
    state: S,
    event: Tick,
    io: Io,
  ) => Step<S, O> | PromiseLike<Step<S, O>>;
}): Gear<I, O> {
  return Object.freeze({
    gear: "machine",
    parse: def.parse,
    init: def.init as (input: never) => unknown,
    step: def.step as (state: never, event: Tick, io: Io) => unknown,
  });
}

/** A one-step gear: a state machine whose only step returns run's value. */
export function gear<I, O>(def: {
  readonly parse: (raw: unknown) => I;
  readonly run: (input: I, io: Io) => O | PromiseLike<O>;
}): Gear<I, Awaited<O>>;
export function gear<I, O>(def: {
  readonly run: (input: I, io: Io) => O | PromiseLike<O>;
}): Gear<I, Awaited<O>>;
export function gear<I, O>(def: {
  readonly parse?: (raw: unknown) => I;
  readonly run: (input: I, io: Io) => O | PromiseLike<O>;
}): Gear<I, Awaited<O>> {
  const body = {
    init: (input: I) => input,
    step: async (input: I, _event: Tick, io: Io) => ({
      done: await def.run(input, io),
    }),
  };
  return def.parse === undefined
    ? machine(body)
    : machine({ ...body, parse: def.parse });
}

function flatten(kind: "seq", parts: readonly Node[]): Node[] {
  const out: Node[] = [];
  for (const part of parts) {
    if (part.gear === kind) out.push(...part.parts);
    else if (part.gear !== "noop") out.push(part);
  }
  return out;
}

/** Run gears one after another; each output feeds the next input. Nested seq flattens; noop vanishes. */
export function seq(): Gear<any, any>;
export function seq<A, B>(a: Gear<A, B>): Gear<A, B>;
export function seq<A, B, C>(a: Gear<A, B>, b: Gear<B, C>): Gear<A, C>;
export function seq<A, B, C, D>(
  a: Gear<A, B>,
  b: Gear<B, C>,
  c: Gear<C, D>,
): Gear<A, D>;
export function seq<A, B, C, D, E>(
  a: Gear<A, B>,
  b: Gear<B, C>,
  c: Gear<C, D>,
  d: Gear<D, E>,
): Gear<A, E>;
export function seq<A, B, C, D, E, F>(
  a: Gear<A, B>,
  b: Gear<B, C>,
  c: Gear<C, D>,
  d: Gear<D, E>,
  e: Gear<E, F>,
): Gear<A, F>;
export function seq<A, B, C, D, E, F, G>(
  a: Gear<A, B>,
  b: Gear<B, C>,
  c: Gear<C, D>,
  d: Gear<D, E>,
  e: Gear<E, F>,
  f: Gear<F, G>,
): Gear<A, G>;
export function seq(...parts: readonly Node[]): Node {
  const flat = flatten("seq", parts);
  if (flat.length === 0) return noop;
  if (flat.length === 1) return flat[0] as Node;
  return Object.freeze({ gear: "seq", parts: Object.freeze(flat) });
}

type Intersect<U> = (U extends unknown ? (u: U) => void : never) extends (
  i: infer I,
) => void
  ? I
  : never;

/** Run gears side by side on the same input; every branch is awaited. The output is the tuple of outputs. */
export function par<const G extends readonly AnyGear[]>(
  ...parts: G
): Gear<
  Intersect<InputOf<G[number]>>,
  { -readonly [K in keyof G]: OutputOf<G[K]> }
> {
  return Object.freeze({
    gear: "par",
    parts: Object.freeze([...parts]),
  }) as Node as Gear<
    Intersect<InputOf<G[number]>>,
    { -readonly [K in keyof G]: OutputOf<G[K]> }
  >;
}

/** A schedule node. A service fires the body on the schedule; running it directly fires it once. */
export function cron<I, O>(spec: CronSpec, body: Gear<I, O>): Gear<I, O> {
  return Object.freeze({ gear: "cron", schedule: schedule(spec), body });
}

/** Name the machine a subtree runs on. The innermost on wins. */
export function on<I, O>(site: string, body: Gear<I, O>): Gear<I, O> {
  if (typeof site !== "string" || site === "")
    throw new TypeError("site must be a non-empty string");
  if (body.gear === "on") return body;
  return Object.freeze({ gear: "on", site, body });
}

/** The code-free outline of a tree. */
export function shape(node: Node): Shape {
  switch (node.gear) {
    case "machine":
    case "noop":
      return { gear: node.gear };
    case "seq":
    case "par":
      return { gear: node.gear, parts: node.parts.map(shape) };
    case "cron":
      return {
        gear: "cron",
        schedule: node.schedule,
        body: shape(node.body),
      };
    case "on":
      return { gear: "on", site: node.site, body: shape(node.body) };
  }
}

/** Children in address order. cron and on have their body at index 0. */
export function children(node: Node): readonly Node[] {
  switch (node.gear) {
    case "seq":
    case "par":
      return node.parts;
    case "cron":
    case "on":
      return [node.body];
    default:
      return [];
  }
}

/** Follow an address from a root. */
export function at(root: Node, address: readonly number[]): Node | undefined {
  let node: Node | undefined = root;
  for (const index of address) {
    if (node === undefined) return undefined;
    node = children(node)[index];
  }
  return node;
}

const ENTRY: unique symbol = Symbol("gear.entry");

/**
 * Outside input admitted at a par entry: each branch parsed the raw value itself,
 * so each branch receives its own parsed value. `raw` is what crosses a journal or a machine.
 */
export type Entry = {
  readonly [ENTRY]: true;
  readonly raw: unknown;
  readonly values: readonly unknown[];
};

function entry(raw: unknown, values: readonly unknown[]): Entry {
  return Object.freeze({ [ENTRY]: true as const, raw, values });
}

export function isEntry(value: unknown): value is Entry {
  return typeof value === "object" && value !== null && ENTRY in value;
}

/** The value that leaves the process for an input: the raw outside value for an entry. */
export function portable(value: unknown): unknown {
  return isEntry(value) ? value.raw : value;
}

/**
 * Check a value entering from outside (service, CLI, another machine) with the entry gear's parse.
 * A tree whose entry has no parse refuses outside input. At a par entry every branch parses
 * the value, and every branch later receives its own parsed value.
 */
export function admitInput(
  node: Node,
  raw: unknown,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  switch (node.gear) {
    case "machine":
      if (node.parse === undefined)
        return {
          ok: false,
          code: "no_parse",
          message: "this gear has no parse and accepts no outside input",
        };
      try {
        return { ok: true, value: node.parse(raw) };
      } catch (error) {
        return {
          ok: false,
          code: "input_rejected",
          message: error instanceof Error ? error.message : String(error),
        };
      }
    case "seq":
      return admitInput(node.parts[0] ?? noop, raw);
    case "par": {
      const values: unknown[] = [];
      for (const part of node.parts) {
        const r = admitInput(part, raw);
        if (!r.ok) return r;
        values.push(r.value);
      }
      return { ok: true, value: entry(raw, values) };
    }
    case "cron":
    case "on":
      return admitInput(node.body, raw);
    case "noop":
      return {
        ok: false,
        code: "no_parse",
        message: "noop accepts no outside input",
      };
  }
}
