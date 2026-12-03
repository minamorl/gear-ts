import { machine } from "./gear.ts";
import { readJournal } from "./journal.ts";
import type { AnyEffect, ErrorEnvelope, Gear, Io, Json } from "./types.ts";
import { envelope } from "./util.ts";

/**
 * Turn a recorded run back into a routine: a gear that issues the same effect calls,
 * in the order they completed, through the same admission gate as any program.
 * Effect names are resolved against the given effect values; denied calls are left out.
 */
export function routine(
  lines: readonly string[],
  effects: readonly AnyEffect[],
): Gear<void, Json[]> | ErrorEnvelope {
  const read = readJournal(lines);
  if (!read.ok)
    return envelope(read.code, "the journal cannot be read", "", {
      line: read.line,
    });
  const byName = new Map(effects.map((e) => [e.effect, e] as const));
  const calls: { effect: AnyEffect; input: Json }[] = [];
  for (const r of read.records) {
    if (r.t !== "receipt" || r.outcome.kind === "denied") continue;
    const e = byName.get(r.effect);
    if (e === undefined)
      return envelope(
        "unknown_effect",
        `no effect value named ${r.effect}`,
        "",
        {
          effect: r.effect,
        },
      );
    calls.push({ effect: e, input: r.input });
  }
  return machine({
    init: (_input: void) => ({ i: 0, out: [] as Json[] }),
    step: async (s, _event, io: Io) => {
      const call = calls[s.i];
      if (call === undefined) return { done: s.out };
      const value = (await io(
        call.effect as never,
        call.input as never,
      )) as Json;
      return { next: { i: s.i + 1, out: [...s.out, value] } };
    },
  });
}
