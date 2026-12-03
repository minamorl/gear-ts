// Clock: discrete ticks, seeded randomness, ids, UTC timestamps, envelopes and logs.
import type { Envelope } from "./types.ts";

/** A uuidv7: 48 bits of Unix milliseconds, then random bits. */
export function uuidv7(now: number = Date.now()): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let ms = now;
  for (let i = 5; i >= 0; i--) {
    b[i] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Timestamps are stored in UTC. */
export function utc(now: number = Date.now()): string {
  return new Date(now).toISOString();
}

export function newSeed(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0]!;
}

/** mulberry32: the per-run generator. Never the process-wide Math.random. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The random value for one effect call: fixed by the seed and the call number. */
export function randomAt(seed: number, call: number): number {
  return seeded((seed ^ Math.imul(call + 1, 0x9e3779b1)) >>> 0)();
}

/** JSON with object keys sorted, so equal values have equal text. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : v,
  );
}

export function envelope(
  code: string,
  message: string,
  trace_id: string,
  details: Record<string, unknown> = {},
): Envelope {
  return { code, message, details, trace_id };
}

/** An envelope for any thrown value. Stacks are never exposed. */
export function envelopeOf(
  e: unknown,
  trace_id: string,
  fallback = "error",
): Envelope {
  if (e !== null && typeof e === "object") {
    const o = e as { name?: unknown; code?: unknown; message?: unknown };
    const code =
      typeof o.code === "string"
        ? o.code
        : typeof o.name === "string" && o.name !== "Error"
          ? o.name
          : fallback;
    return envelope(
      code,
      typeof o.message === "string" ? o.message : String(e),
      trace_id,
    );
  }
  return envelope(fallback, String(e), trace_id);
}

/** An Error whose name is a code, so berylx reports the code on Err. */
export function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { name: code });
}

export type Level = "debug" | "info" | "warn" | "error";

/** One JSON log line with ts, level, trace_id and msg. Never pass secrets. */
export function log(
  level: Level,
  msg: string,
  trace_id: string,
  extra: Record<string, unknown> = {},
  write: (line: string) => void = (line) => process.stderr.write(line),
): void {
  write(`${JSON.stringify({ ts: utc(), level, trace_id, msg, ...extra })}\n`);
}
