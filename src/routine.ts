// A routine: a berylx task made from a run's journal. It performs the recorded
// effect requests again, in order, through the same gate as any program.
import { AsyncTask, type EffectRef, type Focus } from "@minamorl/berylx";
import { coded } from "./clock.ts";
import { gear } from "./gear.ts";
import type { Entry, Gear } from "./types.ts";

/**
 * Turn the completed effects of one run into a gear. `effects` maps the recorded
 * tags back to effect values. The routine's state passes through unchanged.
 */
export function routine<S = unknown>(
  entries: readonly Entry[],
  effects: readonly EffectRef<any, any>[],
  name = "routine",
): Gear<S, S> {
  const byTag = new Map(effects.map((e) => [e.tag, e]));
  const steps = entries
    .filter((e) => e.kind === "receipt" && e.outcome === "ok")
    .map((e) => e as Extract<Entry, { kind: "receipt" }>)
    .sort((a, b) => a.call - b.call)
    .map((e) => ({ tag: e.tag, payload: e.payload }));
  const task = AsyncTask.of<S, S>(name, async (focus: Focus<S, []>, io) => {
    for (const step of steps) {
      const effect = byTag.get(step.tag);
      if (!effect)
        throw coded(
          "routine_unknown_effect",
          `no effect value for ${step.tag}`,
        );
      await io.perform(effect, step.payload);
    }
    return focus;
  });
  return gear(task) as unknown as Gear<S, S>;
}
