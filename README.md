# gear

**A container that runs [berylx](https://github.com/minamorl/berylx-ts) tasks.**

berylx describes what a workflow does: tasks over a focused state, composed with
`then`, `par`, `When` and `Catch`. gear is the container around it. It decides
whether a run may start and whether each effect may happen, writes everything to
an append-only journal, issues a receipt for every effect, suspends and resumes
runs by replaying the journal, schedules work with cron, places subtrees on other
machines, and serves all of this from a resident service and a CLI.

gear does not compose tasks itself. Composition is berylx's.

## Install

```bash
npm install @minamorl/gear @minamorl/berylx
```

## Write a gear

```ts
import { berylx, type Focus } from "@minamorl/berylx";
import { cron, gear, on, run } from "@minamorl/gear";
import { shell } from "@minamorl/gear/effects";
import { z } from "zod";

// The content is a berylx task. Its input type is the lay type S; its output
// type is inferred from what the task returns.
type Repo = { repo: string };
const b = berylx<Repo>();

// put on a key Repo does not have widens the state: status reads Repo and
// yields Repo & { dirty: boolean }.
const status = b.asyncTask("status", async (focus, io) => {
  const { stdout } = await io.perform(shell, {
    argv: ["git", "-C", focus.at("repo").get(), "status", "--short"],
  });
  return focus.put("dirty", stdout !== "");
});

// report reads what status yields.
const report = berylx<Repo & { dirty: boolean }>().task("report", (focus) =>
  focus.put("line", focus.at("dirty").get() ? "dirty" : "clean"),
);

// gear(node, { parse }) wraps a berylx node. parse reads values that come from
// outside (the service, the CLI, other machines); a gear without parse refuses them.
const statusGear = gear(status, {
  parse: z.object({ repo: z.string() }).parse,
});
export default statusGear;

// cron and on are berylx nodes, so they sit anywhere in a berylx tree.
export const nightly = gear(
  cron(
    { at: "0 3 * * *", tz: "Asia/Tokyo", overlap: "skip" },
    on("vultr", status.then(report)),
  ),
);

// Run once. The effects the run may perform are passed as values.
const r = await run(statusGear, { repo: "/srv/x" }, { allow: [shell] });
// r: { state: "done", run, value }
//  | { state: "denied", run, reason }
//  | { state: "failed", run, error }
//  | { state: "suspended", run, reason }
```

`reason` and `error` are envelopes: `{ code, message, details, trace_id }`.
`denied` is decided before a run starts (the policy, a placement conflict, or
outside input the gear refuses). An effect refused while the run is going fails
the run; its receipt records the denial.

A field enters the state type at the step that fills it: `put` on a new key
widens the state, and `then` makes the previous node's output type the next
node's input type. `status.then(report)` reads `Repo` and yields
`Repo & { dirty: boolean; line: string }`, and the gear around it carries both
types. A node written for another state does not compose; give it the previous
node's output type, as `report` does.

## The CLI

```bash
gear run programs/greet.ts '{"name":"Ada"}'                # here, once
gear run --on vultr programs/status.ts '{"repo":"/srv/x"}' # on another machine
gear serve                                                 # this machine's service
gear submit programs/nightly.ts                            # hand a gear to the service
```

A program file default-exports a gear. The CLI hands it to the service on this
machine (`GEAR_SOCKET`). When no service listens, it runs the gear in place.
Exit codes: `0` done, `1` failed, `2` usage, `3` denied, `4` suspended.

Machines, transports and policy come from outside the library: point
`GEAR_CONFIG` at a module that exports any of `sites`, `policy`, `ports`,
`allow` and `machine`.

## What gear holds

| Part      | What it does                                                                                    |
| --------- | ----------------------------------------------------------------------------------------------- |
| Clock     | Discrete ticks in a total order; randomness seeded per run (`random` effect).                   |
| Admission | `policy.judge(question)` before a run and before every effect; the allow list is a ceiling.     |
| Executor  | Runs the berylx tree through berylx's own interpreter with gear's handlers.                     |
| Journal   | Append-only, line-delimited JSON. Run state is a fold of it.                                    |
| Receipt   | One per effect, success or failure, with structured grounds and a link to the previous receipt. |
| Ports     | The handlers of effects, in an explicit list. Answers from outside pass the effect's decoder.   |
| Service   | A machine that takes submissions in and picks them up one run each, plus cron schedules.        |

A run's life: `submitted → admitted | denied → running → suspended ⇄ running → done | failed`.

### Effects

`@minamorl/gear/effects` exports `shell`, `now`, `random` and `remote` as berylx
typed effect values. Under gear, effects are performed asynchronously:
`await io.perform(effect, payload)`. Your own effects need a decoder that awaits
the handler's answer:

```ts
import { defineEffect } from "@minamorl/berylx";

const lookup = defineEffect<Promise<User>, { id: number }>(
  "lookup_user",
  async (raw) => decodeUser(await raw),
);
await run(g, input, {
  allow: [lookup],
  ports: [{ effect: lookup, handle: ({ id }) => db.user(id) }],
});
```

A port can return `ctx.suspend(reason)` to suspend the run; `resume(g, entries)`
continues it later, reading recorded effects back from the journal instead of
performing them again. A recorded call whose effect or payload differs fails
the run with `replay_mismatch`. A journal written by another version of the
module is refused.

### Placement

`on(site, node)` runs the subtree on a named site as a separate run with its own
journal. The parent run records it as one `remote` effect holding the result and
the remote run's last receipt. The submission is plain data: the module's path
and content hash, the input, and the path of the subtree in the tree. The
innermost `on` wins. Siblings that place the same node on two sites are refused.

### Cron

`cron(spec, node)` takes five fields (minute hour day-of-month month
day-of-week) and an IANA `tz`. Run directly, it runs its child once. In a
service, reaching it arms a schedule. `overlap` is `skip` (default),
`queue_once` or `parallel`; `missed` is `discard` (default) or
`run_once_on_wake`.

## Development

```bash
npm ci
npm run format:check
npm run check
```

## License

[MIT](./LICENSE)
