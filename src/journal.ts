// The journal: append-only, line-delimited JSON, the source of truth for state.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Entry, JournalSink, RunState } from "./types.ts";

export type Line<T> =
  | { readonly ok: true; readonly line: number; readonly value: T }
  | { readonly ok: false; readonly line: number; readonly error: string };

/** Parse line-delimited JSON. A malformed line is reported on its own, never dropped. */
export function readLines(text: string): readonly Line<unknown>[] {
  const out: Line<unknown>[] = [];
  text.split("\n").forEach((raw, i) => {
    if (raw.trim() === "") return;
    try {
      out.push({ ok: true, line: i + 1, value: JSON.parse(raw) as unknown });
    } catch (e) {
      out.push({ ok: false, line: i + 1, error: (e as Error).message });
    }
  });
  return out;
}

const STATES = new Set<RunState>([
  "submitted",
  "admitted",
  "denied",
  "running",
  "suspended",
  "done",
  "failed",
]);
const OUTCOMES = new Set(["ok", "error", "denied", "suspended"]);

/** Check a record read back from a journal. Older formats are not read. */
export function checkEntry(value: unknown): string | null {
  if (value === null || typeof value !== "object") return "not an object";
  const e = value as Record<string, unknown>;
  if (e.v !== 1) return "not a gear v1 journal entry";
  if (
    typeof e.run !== "string" ||
    typeof e.tick !== "number" ||
    typeof e.ts !== "string"
  ) {
    return "missing run, tick or ts";
  }
  switch (e.kind) {
    case "state":
      return STATES.has(e.state as RunState) ? null : "unknown run state";
    case "request":
      return typeof e.call === "number" && typeof e.tag === "string"
        ? null
        : "request needs call and tag";
    case "receipt":
      return typeof e.id === "string" &&
        (e.prev === null || typeof e.prev === "string") &&
        typeof e.call === "number" &&
        typeof e.tag === "string" &&
        OUTCOMES.has(e.outcome as string) &&
        typeof e.grounds === "object"
        ? null
        : "receipt needs id, prev, call, tag, outcome and grounds";
    default:
      return "unknown entry kind";
  }
}

export type Read =
  | { readonly ok: true; readonly entries: readonly Entry[] }
  | { readonly ok: false; readonly line: number; readonly error: string };

/** Read journal text. Any unreadable line makes the whole read unreadable. */
export function readJournal(text: string): Read {
  const entries: Entry[] = [];
  for (const l of readLines(text)) {
    if (!l.ok) return { ok: false, line: l.line, error: l.error };
    const problem = checkEntry(l.value);
    if (problem) return { ok: false, line: l.line, error: problem };
    entries.push(l.value as Entry);
  }
  return { ok: true, entries };
}

/** A journal kept in memory. */
export function memoryJournal(entries: readonly Entry[] = []): JournalSink & {
  readonly entries: readonly Entry[];
} {
  const list: Entry[] = [...entries];
  return { entries: list, append: (entry) => void list.push(entry) };
}

/**
 * A journal in a file, one entry per line. Appends are synchronous so the
 * bookkeeping of one effect is not interleaved with another.
 */
export function fileJournal(
  path: string,
): Read & { readonly sink?: JournalSink } {
  const read = existsSync(path)
    ? readJournal(readFileSync(path, "utf8"))
    : ({ ok: true, entries: [] } as const);
  if (!read.ok) return read;
  mkdirSync(dirname(path), { recursive: true });
  return {
    ...read,
    sink: {
      entries: read.entries,
      append: (entry) => appendFileSync(path, `${JSON.stringify(entry)}\n`),
    },
  };
}

export interface RunView {
  readonly run: string;
  readonly state: RunState;
  readonly effects: number;
  readonly tick: number;
  readonly ts: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

/** State is a fold of the journal: each run's latest state and effect count. */
export function fold(entries: readonly Entry[]): ReadonlyMap<string, RunView> {
  const runs = new Map<string, RunView>();
  for (const e of entries) {
    const prev = runs.get(e.run);
    if (e.kind === "state") {
      runs.set(e.run, {
        run: e.run,
        state: e.state,
        effects: prev?.effects ?? 0,
        tick: e.tick,
        ts: e.ts,
        ...(e.data === undefined ? {} : { data: e.data }),
      });
    } else if (e.kind === "receipt" && prev) {
      runs.set(e.run, { ...prev, effects: prev.effects + 1, tick: e.tick });
    }
  }
  return runs;
}
