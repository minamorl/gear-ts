import { createHash, getRandomValues } from "node:crypto";
import type { ErrorEnvelope, Json } from "./types.ts";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A ULID: 48-bit UTC millisecond time followed by 80 random bits. */
export function ulid(time: number = Date.now()): string {
  let head = "";
  let t = time;
  for (let i = 0; i < 10; i++) {
    head = CROCKFORD[t % 32] + head;
    t = Math.floor(t / 32);
  }
  const bytes = getRandomValues(new Uint8Array(16));
  let tail = "";
  for (const byte of bytes) tail += CROCKFORD[byte % 32];
  return head + tail;
}

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deterministic JSON text with sorted keys. Returns undefined for values that are not JSON. */
export function canonical(value: unknown): string | undefined {
  try {
    return JSON.stringify(toJson(value, new Set()));
  } catch {
    return undefined;
  }
}

function toJson(value: unknown, seen: Set<object>): Json {
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("non-finite number");
    return value;
  }
  if (typeof value !== "object") throw new TypeError(typeof value);
  if (seen.has(value)) throw new TypeError("cycle");
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => toJson(item, seen));
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null)
      throw new TypeError("not plain data");
    const out: Record<string, Json> = {};
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) out[key] = toJson(item, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Parse canonical text back to JSON data. */
export function asJson(value: unknown): Json | undefined {
  const text = canonical(value);
  return text === undefined ? undefined : (JSON.parse(text) as Json);
}

export function envelope(
  code: string,
  message: string,
  trace_id: string,
  details: { readonly [key: string]: unknown } = {},
): ErrorEnvelope {
  return { code, message, details, trace_id };
}

export function isEnvelope(value: unknown): value is ErrorEnvelope {
  return (
    isRecord(value) &&
    typeof value.code === "string" &&
    typeof value.message === "string" &&
    isRecord(value.details) &&
    typeof value.trace_id === "string"
  );
}

/** Turn anything thrown into an envelope. Stacks are never copied. */
export function toEnvelope(
  thrown: unknown,
  trace_id: string,
  code = "gear_error",
): ErrorEnvelope {
  if (isEnvelope(thrown))
    return thrown.trace_id === "" ? { ...thrown, trace_id } : thrown;
  if (thrown instanceof Error) {
    return envelope(code, thrown.message, trace_id, { name: thrown.name });
  }
  return envelope(code, String(thrown), trace_id);
}
