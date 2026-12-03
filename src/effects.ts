// The effects gear provides, as berylx typed effect values. Gear holds their
// handlers (ports) behind admission. Under gear every effect is performed
// asynchronously, so each decoder awaits the handler's answer and checks it.
import { defineEffect, type EffectRef } from "@minamorl/berylx";
import type { Outcome, RunResult, Submission } from "./types.ts";

export interface ShellPayload {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly stdin?: string;
}

export interface ShellResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

export interface RemotePayload {
  readonly site: string;
  readonly submission: Submission;
}

function record(raw: unknown, what: string): Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError(`${what} must answer an object`);
  }
  return raw as Record<string, unknown>;
}

function decodeShell(raw: unknown): ShellResult {
  const o = record(raw, "gear.shell");
  if (
    typeof o.stdout !== "string" ||
    typeof o.stderr !== "string" ||
    typeof o.code !== "number"
  ) {
    throw new TypeError("gear.shell must answer { stdout, stderr, code }");
  }
  return { stdout: o.stdout, stderr: o.stderr, code: o.code };
}

function decodeNow(raw: unknown): string {
  if (typeof raw !== "string" || Number.isNaN(Date.parse(raw))) {
    throw new TypeError("gear.now must answer an ISO 8601 UTC string");
  }
  return raw;
}

function decodeRandom(raw: unknown): number {
  if (typeof raw !== "number" || !(raw >= 0 && raw < 1)) {
    throw new TypeError("gear.random must answer a number in [0, 1)");
  }
  return raw;
}

const STATES = new Set(["done", "denied", "failed", "suspended"]);

/** Checks a site's answer: a run result, the remote run id and its receipt. */
export function decodeOutcome(raw: unknown): Outcome {
  const o = record(raw, "gear.remote");
  const result = record(o.result, "gear.remote result");
  if (
    typeof result.state !== "string" ||
    !STATES.has(result.state) ||
    typeof result.run !== "string" ||
    typeof o.run !== "string" ||
    !(o.receipt === null || typeof o.receipt === "string")
  ) {
    throw new TypeError("gear.remote must answer { result, run, receipt }");
  }
  return {
    result: result as unknown as RunResult<unknown>,
    run: o.run,
    receipt: o.receipt,
  };
}

/** Wraps a synchronous check into a decoder that accepts the handler's promise. */
export function awaiting<A>(check: (raw: unknown) => A) {
  return async (raw: unknown): Promise<A> => check(await raw);
}

/** Run a process from argv (no shell interpolation). */
export const shell: EffectRef<
  Promise<ShellResult>,
  ShellPayload
> = defineEffect<Promise<ShellResult>, ShellPayload>(
  "gear.shell",
  awaiting(decodeShell),
);

/** The current time as an ISO 8601 UTC string. Recorded, so replay reads it back. */
export const now: EffectRef<Promise<string>, undefined> = defineEffect<
  Promise<string>,
  undefined
>("gear.now", awaiting(decodeNow));

/** A number in [0, 1) from the run's seed. */
export const random: EffectRef<Promise<number>, undefined> = defineEffect<
  Promise<number>,
  undefined
>("gear.random", awaiting(decodeRandom));

/** Run a submission on a named site. `on(site, node)` performs this effect. */
export const remote: EffectRef<Promise<Outcome>, RemotePayload> = defineEffect<
  Promise<Outcome>,
  RemotePayload
>("gear.remote", awaiting(decodeOutcome));

/** All effects gear provides. */
export const all: readonly EffectRef<any, any>[] = [shell, now, random, remote];
