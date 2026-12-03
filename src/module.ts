// A program is a module that default-exports a gear. There is no registry:
// modules are imported from a path, and identified by the hash of the file.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { BerylxNode, EffectRef } from "@minamorl/berylx";
import { envelope, uuidv7 } from "./clock.ts";
import { gear, isGear, nodeAt, on } from "./gear.ts";
import { execute, resumeOutcome, type RunOptions } from "./run.ts";
import type {
  Entry,
  Envelope,
  Gear,
  ModuleRef,
  Outcome,
  Submission,
} from "./types.ts";

/** Canonical path and content hash of a module file. */
export function moduleRef(path: string): ModuleRef {
  const real = realpathSync(resolve(path));
  const hash = createHash("sha256").update(readFileSync(real)).digest("hex");
  return { path: real, hash: `sha256:${hash}` };
}

export type Loaded =
  | {
      readonly ok: true;
      readonly ref: ModuleRef;
      readonly gear: Gear<unknown, unknown>;
    }
  | { readonly ok: false; readonly error: Envelope };

/** Import a module from its path; the import is keyed by the content hash. */
export async function loadGear(
  path: string,
  trace_id: string = uuidv7(),
): Promise<Loaded> {
  let ref: ModuleRef;
  try {
    ref = moduleRef(path);
  } catch (e) {
    return {
      ok: false,
      error: envelope("module_not_found", String(e), trace_id, { path }),
    };
  }
  let mod: { default?: unknown };
  try {
    const url = pathToFileURL(ref.path);
    url.searchParams.set("gear", ref.hash.slice("sha256:".length));
    mod = (await import(url.href)) as { default?: unknown };
  } catch (e) {
    return {
      ok: false,
      error: envelope("module_import_failed", String(e), trace_id, {
        path: ref.path,
      }),
    };
  }
  if (!isGear(mod.default)) {
    return {
      ok: false,
      error: envelope(
        "not_a_gear",
        "the module must default-export a gear",
        trace_id,
        { path: ref.path },
      ),
    };
  }
  return { ok: true, ref, gear: mod.default };
}

/** Check a submission that came from outside (a service client or another machine). */
export function checkSubmission(value: unknown): string | null {
  if (value === null || typeof value !== "object") return "not an object";
  const s = value as Record<string, unknown>;
  const m = s.module as Record<string, unknown> | undefined;
  const t = s.tree as Record<string, unknown> | undefined;
  const o = s.origin as Record<string, unknown> | undefined;
  const a = s.authority as Record<string, unknown> | undefined;
  if (s.v !== 1) return "not a gear v1 submission";
  if (typeof m?.path !== "string" || typeof m.hash !== "string")
    return "module needs path and hash";
  if (
    !Array.isArray(t?.at) ||
    !t.at.every((i) => Number.isInteger(i) && i >= 0)
  ) {
    return "tree.at must be a list of indexes";
  }
  if (t.on !== undefined && typeof t.on !== "string")
    return "tree.on must be a site name";
  if (typeof o?.machine !== "string" || typeof o.submitter !== "string") {
    return "origin needs machine and submitter";
  }
  if (
    !Array.isArray(a?.allow) ||
    !a.allow.every((x) => typeof x === "string") ||
    typeof a.depth !== "number" ||
    !(a.budget === null || typeof a.budget === "number")
  ) {
    return "authority needs allow, depth and budget";
  }
  if (typeof s.trace_id !== "string") return "trace_id is missing";
  return null;
}

/** Build a submission for a module file, input and site. */
export function submission(
  ref: ModuleRef,
  input: unknown,
  options: {
    readonly origin: Submission["origin"];
    readonly allow: readonly EffectRef<any, any>[];
    readonly on?: string;
    readonly depth?: number;
    readonly budget?: number | null;
    readonly trace_id?: string;
  },
): Submission {
  return {
    v: 1,
    module: ref,
    input,
    tree: options.on === undefined ? { at: [] } : { at: [], on: options.on },
    origin: options.origin,
    authority: {
      allow: options.allow.map((e) => e.tag),
      depth: options.depth ?? 4,
      budget: options.budget ?? null,
    },
    trace_id: options.trace_id ?? uuidv7(),
  };
}

export interface SubmissionOptions
  extends Omit<RunOptions, "module" | "origin" | "trace_id"> {
  /** Journal already written for this submission: the run resumes from it. */
  readonly resumeFrom?: readonly Entry[];
}

/**
 * Run a submission from outside. The module's hash must match, the gear must have
 * a parse (without one, outside input is refused without running), and authority
 * is the narrower of this side's ceiling and the submission's.
 */
export async function runSubmission(
  sub: Submission,
  options: SubmissionOptions = {},
): Promise<Outcome> {
  const trace_id = typeof sub.trace_id === "string" ? sub.trace_id : uuidv7();
  const refuse = (
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ): Outcome => {
    const run = uuidv7();
    return {
      result: {
        state: "denied",
        run,
        reason: envelope(code, message, trace_id, details),
      },
      run,
      receipt: null,
    };
  };
  const problem = checkSubmission(sub);
  if (problem) return refuse("submission_invalid", problem);
  const loaded = await loadGear(sub.module.path, trace_id);
  if (!loaded.ok)
    return refuse(
      loaded.error.code,
      loaded.error.message,
      loaded.error.details,
    );
  if (loaded.ref.hash !== sub.module.hash) {
    return refuse(
      "module_hash_mismatch",
      "the module on this machine is not the submitted one",
      {
        submitted: sub.module.hash,
        found: loaded.ref.hash,
      },
    );
  }
  const g = loaded.gear;
  if (!g.parse)
    return refuse(
      "no_parse",
      "a gear without parse does not take outside input",
    );
  let input: unknown;
  try {
    input = g.parse(sub.input);
  } catch (e) {
    return refuse("input_invalid", String(e));
  }
  const found = nodeAt(g.node, sub.tree.at);
  if (!found)
    return refuse(
      "tree_path_invalid",
      `no node at ${JSON.stringify(sub.tree.at)}`,
    );
  const node: BerylxNode<any> =
    sub.tree.on === undefined ? found : on(sub.tree.on, found);
  const allow = (options.allow ?? []).filter((e) =>
    sub.authority.allow.includes(e.tag),
  );
  const budgets = [options.budget ?? null, sub.authority.budget].filter(
    (b): b is number => b !== null,
  );
  const run: RunOptions = {
    ...options,
    allow,
    depth: Math.min(options.depth ?? 4, sub.authority.depth),
    budget: budgets.length === 0 ? null : Math.min(...budgets),
    origin: sub.origin,
    module: { ref: loaded.ref, root: g.node },
    trace_id,
  };
  const target = gear(node, { parse: g.parse });
  return options.resumeFrom && options.resumeFrom.length > 0
    ? resumeOutcome(target, options.resumeFrom, run)
    : execute(target, input, run);
}
