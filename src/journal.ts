import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  ErrorEnvelope,
  Journal,
  Json,
  ModuleRef,
  Origin,
  Result,
} from "./types.ts";
import { isEnvelope, isRecord } from "./util.ts";

export const FORMAT = "gear/1";

export type RunRecord = {
  readonly t: "run";
  readonly format: typeof FORMAT;
  readonly run: string;
  readonly ts: string;
  readonly seed: string;
  readonly writer: ModuleRef | null;
  readonly origin: Origin;
  readonly input?: Json;
};

export type TickRecord = {
  readonly t: "tick";
  readonly run: string;
  readonly at: string;
  readonly n: number;
  readonly clock: number;
  readonly ts: string;
};

export type Outcome =
  | { readonly kind: "value"; readonly value: Json }
  | { readonly kind: "error"; readonly error: ErrorEnvelope }
  | { readonly kind: "denied"; readonly reason: ErrorEnvelope };

export type ReceiptRecord = {
  readonly t: "receipt";
  readonly id: string;
  readonly run: string;
  readonly prev: string | null;
  readonly call: string;
  readonly effect: string;
  readonly input: Json;
  readonly outcome: Outcome;
  readonly grounds: Json;
  readonly clock: number;
  readonly ts: string;
};

export type EndRecord = {
  readonly t: "end";
  readonly run: string;
  readonly result: Json;
  readonly ts: string;
};

export type JournalRecord = RunRecord | TickRecord | ReceiptRecord | EndRecord;

/** A journal held in memory. Pass `lines` to start from an existing record. */
export function memoryJournal(lines: readonly string[] = []): Journal & {
  readonly lines: readonly string[];
} {
  const store = [...lines];
  return {
    lines: store,
    read: async () => [...store],
    append: async (more) => {
      store.push(...more);
    },
  };
}

/** A journal stored as line-delimited JSON in one file. */
export function fileJournal(path: string): Journal {
  return {
    read: async () => {
      try {
        const text = await readFile(path, "utf8");
        return text.split("\n").filter((line) => line !== "");
      } catch (error) {
        if ((error as { code?: unknown }).code === "ENOENT") return [];
        throw error;
      }
    },
    append: async (lines) => {
      if (lines.length === 0) return;
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, lines.map((line) => line + "\n").join(""), "utf8");
    },
  };
}

const str = (v: unknown): v is string => typeof v === "string";
const int = (v: unknown): v is number => Number.isInteger(v);

function isModuleRef(v: unknown): v is ModuleRef {
  return isRecord(v) && str(v.path) && str(v.hash);
}

function isOrigin(v: unknown): v is Origin {
  return isRecord(v) && str(v.machine) && str(v.user);
}

function isOutcome(v: unknown): v is Outcome {
  if (!isRecord(v)) return false;
  if (v.kind === "value") return "value" in v;
  if (v.kind === "error") return isEnvelope(v.error);
  if (v.kind === "denied") return isEnvelope(v.reason);
  return false;
}

/** Check one record read back from a journal. */
export function readRecord(line: string): JournalRecord | undefined {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(v) || !str(v.run) || !str(v.ts)) return undefined;
  switch (v.t) {
    case "run":
      return v.format === FORMAT &&
        str(v.seed) &&
        (v.writer === null || isModuleRef(v.writer)) &&
        isOrigin(v.origin)
        ? (v as RunRecord)
        : undefined;
    case "tick":
      return str(v.at) && int(v.n) && int(v.clock)
        ? (v as TickRecord)
        : undefined;
    case "receipt":
      return str(v.id) &&
        (v.prev === null || str(v.prev)) &&
        str(v.call) &&
        str(v.effect) &&
        "input" in v &&
        isOutcome(v.outcome) &&
        "grounds" in v &&
        int(v.clock)
        ? (v as ReceiptRecord)
        : undefined;
    case "end":
      return isResult(v.result) ? (v as EndRecord) : undefined;
    default:
      return undefined;
  }
}

export function isResult(v: unknown): v is Result<unknown> {
  if (!isRecord(v)) return false;
  switch (v.state) {
    case "done":
      return "value" in v;
    case "denied":
      return isEnvelope(v.reason);
    case "failed":
      return isEnvelope(v.error);
    case "suspended":
      return true;
    default:
      return false;
  }
}

export type ReadOutcome =
  | { readonly ok: true; readonly records: readonly JournalRecord[] }
  | {
      readonly ok: false;
      readonly code: "legacy_journal" | "journal_unreadable";
      readonly line: number;
    };

/**
 * Read a whole journal. The first record must be a gear/1 run header;
 * journals written in an older form are not read back.
 */
export function readJournal(lines: readonly string[]): ReadOutcome {
  const records: JournalRecord[] = [];
  for (const [i, line] of lines.entries()) {
    const record = readRecord(line);
    if (record === undefined || (i === 0) !== (record.t === "run"))
      return {
        ok: false,
        code: i === 0 ? "legacy_journal" : "journal_unreadable",
        line: i + 1,
      };
    records.push(record);
  }
  return { ok: true, records };
}

export type View = {
  readonly run: string | null;
  readonly state: "empty" | "running" | Result<unknown>["state"];
  readonly ticks: number;
  readonly receipts: number;
  readonly last: string | null;
  readonly result: Result<unknown> | null;
};

/** A read-only projection of a journal. It owns no state of its own. */
export function view(records: readonly JournalRecord[]): View {
  let out: View = {
    run: null,
    state: "empty",
    ticks: 0,
    receipts: 0,
    last: null,
    result: null,
  };
  for (const r of records) {
    if (r.t === "run") out = { ...out, run: r.run, state: "running" };
    else if (r.t === "tick") out = { ...out, ticks: out.ticks + 1 };
    else if (r.t === "receipt")
      out = { ...out, receipts: out.receipts + 1, last: r.id };
    else {
      const result = r.result as Result<unknown>;
      out = { ...out, state: result.state, result };
    }
  }
  return out;
}
