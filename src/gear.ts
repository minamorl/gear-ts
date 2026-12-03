// The gear value and the two nodes gear puts in a berylx tree: cron and on.
// Composition (then, par, When, Catch, rescue) is berylx's own.
import {
  AsyncTask,
  Branch,
  Catch,
  Parallel,
  Rescue,
  Sequence,
  defineEffect,
  type AsyncTaskInput,
  type AsyncTaskOutput,
  type BerylxNode,
  type Focus,
  type Result,
  type Task,
  type TaskInput,
  type TaskOutput,
} from "@minamorl/berylx";
import { parseCron } from "./cron.ts";
import type { CronSpec, Gear } from "./types.ts";

/** The input type of a node: the lay type S. */
export type NodeInput<N> =
  N extends Task<any, any>
    ? TaskInput<N>
    : N extends AsyncTask<any, any>
      ? AsyncTaskInput<N>
      : N extends BerylxNode<infer S, any>
        ? S
        : never;

/** The output type of a node: R, inferred from the task's return or the composition. */
export type NodeOutput<N> =
  N extends Task<any, any>
    ? TaskOutput<N>
    : N extends AsyncTask<any, any>
      ? AsyncTaskOutput<N>
      : N extends BerylxNode<any, infer R>
        ? R
        : never;

export function isGear(value: unknown): value is Gear<unknown, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { kind?: unknown }).kind === "gear" &&
    isNode((value as { node?: unknown }).node)
  );
}

export function isNode(value: unknown): value is BerylxNode<any> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { call?: unknown }).call === "function" &&
    typeof (value as { nodes?: unknown }).nodes === "function"
  );
}

/**
 * Put a berylx node in a container. `parse` reads values that come from outside;
 * without it the gear refuses outside input. A gear given a gear flattens to one gear.
 */
export function gear<I, O>(
  inner: Gear<I, O>,
  options?: { readonly parse?: (raw: unknown) => I },
): Gear<I, O>;
export function gear<N extends BerylxNode<any>, P extends NodeInput<N>>(
  node: N,
  options: { readonly parse: (raw: unknown) => P },
): Gear<P, NodeOutput<N>>;
export function gear<N extends BerylxNode<any>>(
  node: N,
): Gear<NodeInput<N>, NodeOutput<N>>;
export function gear(
  value: BerylxNode<any> | Gear<unknown, unknown>,
  options: { readonly parse?: (raw: unknown) => unknown } = {},
): Gear<unknown, unknown> {
  const node = isGear(value) ? value.node : value;
  const parse = options.parse ?? (isGear(value) ? value.parse : undefined);
  if (!isNode(node)) {
    throw new TypeError("gear() needs a berylx node or a gear");
  }
  return Object.freeze(
    parse === undefined
      ? { kind: "gear" as const, node }
      : { kind: "gear" as const, node, parse },
  );
}

/**
 * Merge gears into one gear (not a gear of gears): their nodes run in parallel
 * through berylx's par. The merged gear keeps a parse only when every gear that
 * has one shares the same function.
 */
export function merge<I, O>(
  first: Gear<I, O>,
  ...rest: readonly Gear<I, O>[]
): Gear<I, O> {
  const gears = [first, ...rest];
  const node =
    gears.length === 1
      ? first.node
      : gears
          .slice(1)
          .reduce<BerylxNode<any>>((acc, g) => acc.par(g.node), first.node);
  const parses = [...new Set(gears.flatMap((g) => (g.parse ? [g.parse] : [])))];
  return parses.length === 1
    ? (gear(node as BerylxNode<I>, { parse: parses[0]! }) as unknown as Gear<
        I,
        O
      >)
    : (gear(node as BerylxNode<I>) as unknown as Gear<I, O>);
}

// --- cron and on ----------------------------------------------------------

export type GearNodeMeta =
  | {
      readonly kind: "cron";
      readonly spec: CronSpec;
      readonly child: BerylxNode<any>;
    }
  | {
      readonly kind: "on";
      readonly site: string;
      readonly child: BerylxNode<any>;
    };

const META = Symbol.for("@minamorl/gear/node");

export function metaOf(node: unknown): GearNodeMeta | undefined {
  return node !== null && typeof node === "object"
    ? ((node as Record<symbol, unknown>)[META] as GearNodeMeta | undefined)
    : undefined;
}

/** Internal control effects: the run's handlers interpret them. Never journaled. */
export interface ControlPayload {
  readonly node: BerylxNode<any>;
  readonly focus: Focus<any, []>;
}
const passResult = async (raw: unknown): Promise<Result> =>
  (await raw) as Result;
export const CRON = defineEffect<Promise<Result>, ControlPayload>(
  "gear.control.cron",
  passResult,
);
export const ON = defineEffect<Promise<Result>, ControlPayload>(
  "gear.control.on",
  passResult,
);

function control<S, R>(
  name: string,
  effect: typeof CRON,
  meta: GearNodeMeta,
): AsyncTask<S, R> {
  const node: AsyncTask<S, R> = AsyncTask.of<S, R>(
    name,
    (focus, io): Promise<Result<R>> =>
      io.perform(effect, { node, focus }) as Promise<Result<R>>,
  );
  Object.defineProperty(node, META, { value: meta });
  return node;
}

function unwrap<S, R>(value: BerylxNode<S, R> | Gear<S, R>): BerylxNode<S, R> {
  return isGear(value) ? value.node : (value as BerylxNode<S, R>);
}

/**
 * A cron node in a berylx tree. Run directly, it runs its child once; reached in
 * a service, it arms a schedule that runs the child at each time. It reads and
 * yields what its child reads and yields.
 */
export function cron<S, R = S>(
  spec: CronSpec,
  child: BerylxNode<S, R> | Gear<S, R>,
): AsyncTask<S, R> {
  parseCron(spec.at);
  if (spec.tz !== undefined) {
    new Intl.DateTimeFormat("en-US", { timeZone: spec.tz });
  }
  return control<S, R>(`cron(${spec.at})`, CRON, {
    kind: "cron",
    spec: Object.freeze({ ...spec }),
    child: unwrap(child),
  });
}

/**
 * An on node in a berylx tree: the child runs on the named site as a separate
 * run, recorded in this run as one effect. The innermost site wins.
 */
export function on<S, R = S>(
  site: string,
  child: BerylxNode<S, R> | Gear<S, R>,
): AsyncTask<S, R> {
  const node = unwrap(child);
  if (metaOf(node)?.kind === "on") {
    return node as AsyncTask<S, R>;
  }
  return control<S, R>(`on(${site})`, ON, { kind: "on", site, child: node });
}

// --- the composition tree ------------------------------------------------

/** Children of a node in a fixed order; addresses in the tree are index paths. */
export function children(node: BerylxNode<any>): readonly BerylxNode<any>[] {
  const meta = metaOf(node);
  if (meta) return [meta.child];
  if (node instanceof Sequence) return node.steps;
  if (node instanceof Parallel) return node.branches;
  if (node instanceof Branch) return node.arms.map((arm) => arm.body);
  if (node instanceof Rescue) {
    return isNode(node.handler) ? [node.body, node.handler] : [node.body];
  }
  if (node instanceof Catch) return isNode(node.handler) ? [node.handler] : [];
  return [];
}

/** The first path at which each node appears. */
export function indexTree(
  root: BerylxNode<any>,
): ReadonlyMap<BerylxNode<any>, readonly number[]> {
  const index = new Map<BerylxNode<any>, readonly number[]>();
  const visit = (node: BerylxNode<any>, path: readonly number[]) => {
    if (index.has(node)) return;
    index.set(node, path);
    children(node).forEach((c, i) => visit(c, [...path, i]));
  };
  visit(root, []);
  return index;
}

export function nodeAt(
  root: BerylxNode<any>,
  path: readonly number[],
): BerylxNode<any> | undefined {
  let node: BerylxNode<any> | undefined = root;
  for (const i of path) {
    node = node === undefined ? undefined : children(node)[i];
  }
  return node;
}

/**
 * Siblings of a parallel node that place the same node on different sites.
 * Gear does not run it on both silently; such a tree is refused.
 */
export function placementConflict(
  root: BerylxNode<any>,
): { readonly sites: readonly string[]; readonly node: string } | undefined {
  for (const node of indexTree(root).keys()) {
    if (!(node instanceof Parallel)) continue;
    const seen = new Map<BerylxNode<any>, string>();
    for (const branch of node.branches) {
      const meta = metaOf(branch);
      if (meta?.kind !== "on") continue;
      const other = seen.get(meta.child);
      if (other !== undefined && other !== meta.site) {
        return {
          sites: [other, meta.site],
          node: meta.child
            .nodes()
            .map((n) => n.name)
            .join(","),
        };
      }
      seen.set(meta.child, meta.site);
    }
  }
  return undefined;
}
