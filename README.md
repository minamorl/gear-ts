# @minamorl/gear

A gear is a state machine. One-step functions, long-running loops, schedules,
and "run this part on that machine" are all the same kind of value, and they
compose into a single tree that is itself a gear.

Every effect goes through admission before it runs and leaves a receipt in an
append-only journal. The journal is the state: a run that stops can be picked
up again by replaying it, and a recorded run can be turned back into a routine.

## Install

```sh
npm install @minamorl/gear zod
```

The examples below use [zod](https://zod.dev) for `parse`. gear does not
depend on it: any function that takes an unknown value and returns the parsed
value, or throws, works as `parse`. Install only `@minamorl/gear` if you do not
use zod.

Requires Node.js 20 or later. Program files written in TypeScript are loaded
directly by the CLI, which needs a Node.js version that strips types (22.18+
or 23.6+); such files must use erasable syntax only.

## The shape

```ts
import { gear, machine, run, seq, par, cron, on } from "@minamorl/gear";
import { shell } from "@minamorl/gear/effects";
import { z } from "zod";
```

A one-step gear. The input type comes from `parse`, the output type from the
return value. Nothing is written twice.

```ts
export const greet = gear({
  parse: z.object({ name: z.string() }).parse,
  run: ({ name }) => ({ shout: name.toUpperCase() }),
});
```

Effects are values. `io(effect, input)` returns the type the effect declares;
there are no string tags.

```ts
export const status = gear({
  run: async ({ repo }: { repo: string }, io) => {
    const { stdout } = await io(shell, {
      argv: ["git", "-C", repo, "status", "--short"],
    });
    return { dirty: stdout !== "" };
  },
});
```

A state machine is the smallest unit; `gear({ run })` is the machine with a
single step. `step` returns `{ done }` or `{ next }`.

```ts
export const counter = machine({
  init: ({ limit }: { limit: number }) => ({ n: 0, limit }),
  step: (s, _event: { tick: number }) =>
    s.n + 1 >= s.limit ? { done: s.n + 1 } : { next: { ...s, n: s.n + 1 } },
});
```

Composition is a gear too.

```ts
export const report = gear({
  run: ({ dirty }: { dirty: boolean }) => (dirty ? "dirty" : "clean"),
});

export const nightly = cron(
  { at: "0 3 * * *", tz: "Asia/Tokyo", overlap: "skip" },
  on("vultr", seq(status, report)),
);
```

Run once. Allowed effects are passed by value. The result is one state.

```ts
const r = await run(greet, { name: "Ada" }, { allow: [] });
// r: { state: 'done', value } | { state: 'denied', reason }
//  | { state: 'failed', error } | { state: 'suspended' }
```

## Composition

| combinator                                          | meaning                                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------------- |
| `seq(a, b, ...)`                                    | run in order; each output is the next input                               |
| `par(a, b, ...)`                                    | run side by side on the same input; every branch is awaited; tuple output |
| `cron(spec, g)`                                     | fire `g` on a schedule (inside a service); running it directly fires once |
| `on(site, g)`                                       | run `g` on the named machine; the innermost `on` wins                     |
| `noop`                                              | does nothing; the unit of `seq`                                           |
| `machine({ init, step })` / `gear({ parse?, run })` | the leaves                                                                |

Nested `seq` flattens into one `seq`, so `seq(seq(a, b), c)` and
`seq(a, seq(b, c))` are the same tree, and `seq(noop, a)` is `a`. Composing
gears never produces a gear of gears.

`cron` options: `overlap` is `skip` (default), `queue_once` or `parallel`;
`missed` is `discard` (default) or `run_once_on_wake`; `tz` defaults to UTC.
The expression has five fields: minute, hour, day of month, month, day of week.

## Effects and authority

`@minamorl/gear/effects` provides `shell`, `now`, `random` and `remote`. Define
your own with `effect(name, handler)`; the name labels journal records, the
value is what you allow and call.

```ts
import { effect, run } from "@minamorl/gear";

const fetchUser = effect("app.user", async ({ id }: { id: number }) => {
  const res = await fetch(`https://example.com/users/${id}`);
  const body: unknown = await res.json();
  // values coming back from the world are checked here, inside the handler
  if (typeof body !== "object" || body === null) throw new Error("bad body");
  return body as { name: string };
});
```

Before an effect runs:

1. it must be in `allow` (the ceiling, by value);
2. the optional `budget` must not be used up (counted when the effect starts);
3. the optional `policy.judge(request)` decides; `request.origin` says which
   machine and user handed the gear over.

A refusal ends the run as `{ state: 'denied' }`. A failing effect is recorded
and rejects inside the gear, which may handle it. Randomness is seeded per run
(`random`), and the clock is read through an effect (`now`), so both are in the
journal.

## Journal and replay

Pass `journal: fileJournal(path)` (line-delimited JSON) or `memoryJournal()`.
Running again with the same journal replays it: recorded effects are not
performed again, and a call that differs from the record fails the run with
`replay_mismatch`. With `maxTicks`, a run stops as `suspended` after that many
new steps and continues from the journal next time. A journal written by a
different module (by content hash) is refused, and journals not written in the
`gear/1` form are not read back.

`view(records)` folds a journal into a read-only summary. `routine(lines,
effects)` turns a recorded run into a gear that issues the same calls through
the same admission.

## Programs are modules

A program is a module file; its identity is the SHA-256 of the file. There is
no registry: the CLI and the service import the file by path. A module may
export several gears; pick one with `file.ts#name`.

Outside input (CLI argument, service submission, another machine) is checked by
the entry gear's `parse`. A gear without `parse` refuses outside input and is
not run. Values passed between gears inside one process are not re-checked.

## CLI

```sh
gear run programs/greet.ts '{"name":"Ada"}'
gear run --on vultr programs/status.ts '{"repo":"/srv/x"}'
gear serve
gear submit programs/nightly.ts
```

- `gear run` hands the gear to the local service when one listens, and runs it
  in place otherwise (`--inline` forces in place; `--journal FILE` keeps the
  journal; `--max-ticks N` suspends).
- `gear serve` is the resident service for this machine. It records every
  intake in `machine.jsonl`, runs one journal per pickup under `runs/`, resumes
  unfinished runs when restarted, and keeps cron schedules. `gear serve --stdio`
  speaks the same line protocol on standard streams, for use as a transport
  endpoint.
- `gear submit` hands a gear to the service and returns its ticket. With no
  service on the machine it runs the gear in place, like `gear run`.
- `--allow a,b` sets the effect ceiling by name (default: every effect the
  program can name). `--state DIR` (or `GEAR_STATE`) picks the service
  directory.
- Exit codes: 0 done, 1 failed, 2 denied, 3 suspended.

Since the status gear above has no `parse`, `gear run --on vultr` refuses its
JSON argument; give a gear a `parse` to accept outside input.

### Machines

The machine list and the transport live outside the library. Point
`--sites FILE` (or `GEAR_SITES`) at a file like this:

```json
{
  "self": "tau",
  "machines": [
    {
      "name": "vultr",
      "command": ["ssh", "vultr", "gear", "serve", "--stdio"]
    }
  ]
}
```

`on("vultr", g)` then sends the module pointer (path and content hash), the
input, the tree address and its shape. No code and no closures travel; the
other machine imports the same file and refuses it if the content differs. The
remote subtree runs there as its own run with its own journal; the local run
records it as one effect holding the result and the remote receipt, and replays
that record. A site that names no machine or more than one is refused.

See [docs/design.md](docs/design.md) for the record formats and the protocol.

## License

MIT
