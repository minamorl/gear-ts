# Design notes

## Core

The core has five parts: the clock (ticks), admission, the executor, the
journal, and receipts.

- **Ticks.** Each machine step is one tick. A machine's `step` receives
  `{ tick }`, its own step index, which is the same on every replay. The run
  also keeps a total order of steps (`clock` in records).
- **Admission.** Every effect call passes admission before it executes: the
  ceiling (`allow`, by value), the budget, then the policy object's `judge`.
  The decision is a value; a refusal ends the run as `denied`.
- **Executor.** Effect calls are interpreted by
  [`@minamorl/darkcore`](https://www.npmjs.com/package/@minamorl/darkcore):
  each call is the program `admit → execute → record` built from `op`, and
  live running and replay differ only in the handler map passed to
  `runAsync`. There is no second effect mechanism.
- **Journal.** An append-only list of JSON records, the only source of truth
  for a run. On disk it is line-delimited JSON.
- **Receipts.** Every admitted, denied or failed call leaves a receipt in the
  journal with structured grounds and a reference to the previous receipt, in
  completion order.

Each call is bookkept in three steps, and no lock is held while the effect
itself runs, so parallel branches never wait on each other:

1. **Admit.** The ceiling and budget are checked, then the policy is awaited.
   Other branches may run during that wait.
2. **Count.** Just before the effect starts, the budget is checked again and
   spent in one synchronous step. If another branch spent the last unit while
   this call waited for the policy, the call is denied here.
3. **Record.** When the effect finishes, the receipt is written and linked to
   the previous receipt in one synchronous step, so the chain follows
   completion order. Its grounds show the budget left right after this call
   was counted.

## Journal records (`gear/1`)

```text
{ t: "run", format: "gear/1", run, ts, seed, writer, origin, input? }
{ t: "tick", run, at, n, clock, ts }
{ t: "receipt", id, run, prev, call, effect, input, outcome, grounds, clock, ts }
{ t: "end", run, result, ts }
```

- `writer` is the program module `{ path, hash }` (or null for an in-process
  run). A journal is replayed only by the same module content.
- `call` identifies a call by position: the machine's tree address, its step
  index, and the call's index within the step (for example `/1/0:3.0`). Replay
  matches on this identity, the effect name, and the canonical input, so the
  order in which parallel branches complete does not matter.
- `outcome` is `{ kind: "value", value }`, `{ kind: "error", error }` or
  `{ kind: "denied", reason }`.
- The first line must be a `gear/1` run header. Other journals are refused with
  `legacy_journal`; an unreadable record fails the run with
  `journal_unreadable` and its line number.

Ids are ULIDs, times are UTC ISO-8601 strings, errors are envelopes
`{ code, message, details, trace_id }` with the run id as `trace_id` and no
stack traces.

## Results

`run` resolves to exactly one of:

```text
{ state: "done", value }
{ state: "denied", reason }   admission, outside input, placement refusals
{ state: "failed", error }    thrown errors, replay problems, transport errors
{ state: "suspended" }        maxTicks reached; resume with the same journal
```

`par` waits for every branch and then reports, in this order, the first
failed, denied or suspended branch, or the tuple of values.

## Submissions

A service receives a submission, never code:

```text
{
  module: { path, hash },   // the program file and its content hash
  export,                   // the exported gear
  at: [i, ...],             // address of the subtree inside that gear
  shape,                    // the subtree's code-free outline, checked on arrival
  input?,                   // JSON, checked by the subtree's entry parse
  origin: { machine, user },
  authority: { allow: [names], depth, budget }
}
```

Authority only narrows: the receiving service intersects `allow` with its own
ceiling, and `depth` drops by one for each hand-off to another machine. A
submission whose depth is used up is refused.

## Service protocol

One JSON request per line, one JSON response per line, over the unix socket
`<state>/gear.sock` or over standard streams with `gear serve --stdio`.

```text
{ op: "submit", key, submission, wait? }  -> { ok, ticket, result?, run?, receipt? }
{ op: "status" }                          -> { ok, tickets: [{ ticket, parent, state }] }
{ op: "view", ticket }                    -> { ok, view }
```

`key` makes a submission idempotent: the same key returns the same ticket. A
line that is not JSON or not a known request gets its own error response; the
other lines are unaffected.

The service record `<state>/machine.jsonl` holds `intake` and `finished`
entries. Tickets are `<machine>-<n>`; the counter is derived from the record,
so it survives restarts. Each pickup runs with its own journal
`<state>/runs/<ticket>.jsonl`. On start the service resumes every intake that
has no `finished` entry by replaying its journal.

## Cron

A submission whose subtree is a `cron` node is kept as a schedule. The
scheduler is itself a gear: a machine whose step reads the clock through the
`now` effect, starts due firings through a `launch` effect, and returns the
next state. The service decides when to step it (each minute, and whenever a
firing finishes); the machine holds no timer.

- A firing is due when a matching minute falls in the window since the last
  step. A firing older than the grace period (90 s) counts as missed.
- `overlap`: `skip` drops a firing while the previous one runs; `queue_once`
  keeps at most one waiting firing; `parallel` starts it anyway.
- `missed`: `discard` drops missed firings; `run_once_on_wake` starts one
  firing for all of them.

Each firing is a child ticket that runs the cron body with the submitted input.

## Placement

`on(site, g)` names a machine by value. The machine list and the transport come
from outside the library (`Sites`: `self`, `resolve`, `send`). If `site`
resolves to this machine, the subtree runs in place and shares the run's clock
and journal. Otherwise the subtree runs on that machine as a separate run with
its own journal; the local run records the hand-off as one `gear.remote` effect
whose value is `{ result, run, receipt }` and replays that record. A site that
resolves to no machine or to several machines is refused rather than run on
both.
