# gear design

gear is the container that runs berylx tasks. berylx owns the content and its
composition (sequence, parallel, branch, rescue). gear owns the container side:
running, admission, the journal, receipts, suspension and replay, the service
and CLI, cron, execution sites, flattening gears into one gear, and importing
program modules.

## Values

- `gear(node, { parse })` is the only way to make a gear. A gear given a gear
  returns one gear; `merge(g1, g2, ...)` returns one gear whose nodes run under
  berylx `par`.
- `cron(spec, node)` and `on(site, node)` return berylx `AsyncTask` nodes. They
  perform internal control effects that the run's handlers interpret.
- There are no classes in gear, no program registry and no string tags for
  effects. Effects are berylx typed effect values.

## One run

```
submitted → admitted | denied → running → suspended ⇄ running → done | failed
```

`denied`, `done` and `failed` end a run. `denied` is decided at submission
(the policy, a placement conflict); an effect refused while running fails the
run, and its receipt records the denial. The journal holds one entry per
transition, one `request` entry per admitted effect, and one `receipt` per
effect outcome (`ok`, `error`, `denied`, `suspended`). Replay matches recorded
receipts to effect calls one by one, by effect and payload.

Bookkeeping for an effect (call number, tick, budget, authority, policy,
request entry) is synchronous and so indivisible; the port runs after it,
outside any lock. Parallel branches are joined by berylx's async interpreter,
which waits for every branch to settle.

## Checks at runtime

Only values from outside are checked: input from the service, the CLI or other
machines (`parse`), records read back from the journal (entry shape, the
writer module's hash, the effect decoder on recorded answers), and answers from
the outside world (the effect decoder inside the handler). Values passed
between nodes in one process are not checked again.

## Service

The service is a machine (intake, then one run per pickup) with a record of
plain data that only grows, a set of cron schedules armed by cron nodes, and a
line-delimited JSON socket. A malformed line gets its own error reply. After a
restart, unfinished tickets resume from their journals and schedules are armed
again from the record; missed times follow the schedule's `missed` policy.
