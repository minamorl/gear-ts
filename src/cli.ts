#!/usr/bin/env node
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { builtins } from "./effects.ts";
import { admitInput, on, shape } from "./gear.ts";
import { fileJournal } from "./journal.ts";
import { loadProgram, type Loaded } from "./module.ts";
import { DEFAULT_DEPTH, run } from "./run.ts";
import { listen, ping, request, service } from "./service.ts";
import { readSites, sitesFrom } from "./sites.ts";
import type {
  AnyEffect,
  ErrorEnvelope,
  Node,
  Origin,
  Result,
  Sites,
  Submission,
} from "./types.ts";
import { asJson, envelope, toEnvelope, ulid } from "./util.ts";
import { VERSION } from "./version.ts";

const USAGE = `gear ${VERSION}

usage:
  gear run [--on SITE] [--allow NAMES] [--journal FILE] [--max-ticks N] [--seed S] [--inline] PROGRAM[#EXPORT] [JSON]
  gear submit [--allow NAMES] PROGRAM[#EXPORT] [JSON]
  gear serve [--stdio] [--allow NAMES] [--name NAME]

common options:
  --state DIR    service state directory (default $GEAR_STATE or ~/.local/state/gear)
  --sites FILE   machine list and transport (default $GEAR_SITES)
  --allow NAMES  comma-separated effect names (default: every effect the program can name)
`;

const EXIT: Record<Result<unknown>["state"], number> = {
  done: 0,
  failed: 1,
  denied: 2,
  suspended: 3,
};

function log(level: string, msg: string, trace_id: string, extra = {}): void {
  process.stderr.write(
    JSON.stringify({
      ts: new Date().toISOString(),
      level,
      trace_id,
      msg,
      ...extra,
    }) + "\n",
  );
}

function print(value: unknown): void {
  process.stdout.write(JSON.stringify(value) + "\n");
}

type Flags = {
  on?: string;
  allow?: string;
  journal?: string;
  "max-ticks"?: string;
  seed?: string;
  inline?: boolean;
  state?: string;
  sites?: string;
  stdio?: boolean;
  name?: string;
  help?: boolean;
};

async function context(flags: Flags) {
  const dir =
    flags.state ??
    process.env.GEAR_STATE ??
    join(homedir(), ".local", "state", "gear");
  const sitesPath = flags.sites ?? process.env.GEAR_SITES;
  const file = sitesPath === undefined ? undefined : await readSites(sitesPath);
  const self = flags.name ?? file?.self ?? hostname();
  const sites: Sites | undefined =
    file === undefined ? undefined : sitesFrom(file, self);
  const origin: Origin = { machine: self, user: userInfo().username };
  return { dir, sites, self, origin };
}

function allowed(flags: Flags, loaded: Loaded): AnyEffect[] {
  const known = new Map<string, AnyEffect>();
  for (const e of [...builtins, ...loaded.effects]) known.set(e.effect, e);
  if (flags.allow === undefined) return [...known.values()];
  return flags.allow
    .split(",")
    .map((n) => n.trim())
    .filter((n) => n !== "")
    .map((n) => {
      const e = known.get(n) ?? known.get(`gear.${n}`);
      if (e === undefined)
        throw envelope("unknown_effect", `no effect named ${n}`, "");
      return e;
    });
}

function parseInput(text: string | undefined, trace: string): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw envelope("bad_input", "the input argument is not JSON", trace);
  }
}

function submission(
  loaded: Loaded,
  input: unknown,
  origin: Origin,
  allow: readonly AnyEffect[],
): Submission {
  const json = input === undefined ? undefined : asJson(input);
  return {
    module: loaded.module,
    export: loaded.export,
    at: [],
    shape: shape(loaded.gear),
    ...(json === undefined ? {} : { input: json }),
    origin,
    authority: {
      allow: allow.map((e) => e.effect),
      depth: DEFAULT_DEPTH,
      budget: null,
    },
  };
}

function refused(
  admission: { code: string; message: string },
  trace: string,
): Result<never> {
  return {
    state: "denied",
    reason: envelope(admission.code, admission.message, trace),
  };
}

async function runInline(
  flags: Flags,
  loaded: Loaded,
  raw: unknown,
  ctx: Awaited<ReturnType<typeof context>>,
  allow: AnyEffect[],
  trace: string,
): Promise<Result<unknown>> {
  let input: unknown;
  if (raw !== undefined) {
    const admitted = admitInput(loaded.gear, raw);
    if (!admitted.ok) return refused(admitted, trace);
    input = admitted.value;
  }
  // --on wraps the export in on(); when the export already is an on node the inner one wins,
  // the export runs as it is and its addresses stay rooted at the export.
  const wrapped = flags.on !== undefined && loaded.gear.gear !== "on";
  const target: Node = wrapped
    ? on(flags.on as string, loaded.gear)
    : loaded.gear;
  const maxTicks =
    flags["max-ticks"] === undefined ? undefined : Number(flags["max-ticks"]);
  return run(target, input, {
    allow,
    origin: ctx.origin,
    program: {
      module: loaded.module,
      export: loaded.export,
      at: wrapped ? null : [],
    },
    ...(flags.journal === undefined
      ? {}
      : { journal: fileJournal(flags.journal) }),
    ...(maxTicks === undefined ? {} : { maxTicks }),
    ...(flags.seed === undefined ? {} : { seed: flags.seed }),
    ...(ctx.sites === undefined ? {} : { sites: ctx.sites }),
  });
}

async function commandRun(
  flags: Flags,
  args: string[],
  submitOnly: boolean,
): Promise<number> {
  const trace = ulid();
  const [spec, inputText] = args;
  if (spec === undefined) {
    process.stderr.write(USAGE);
    return 64;
  }
  const ctx = await context(flags);
  const loaded = await loadProgram(spec, process.cwd(), trace);
  if (!("gear" in loaded)) {
    print({ state: "failed", error: loaded });
    return 1;
  }
  const raw = parseInput(inputText, trace);
  if (raw !== undefined) {
    // outside input is refused here before it goes anywhere; the service checks again on intake
    const admitted = admitInput(loaded.gear, raw);
    if (!admitted.ok) {
      const result = refused(admitted, trace);
      print(result);
      return EXIT[result.state];
    }
  }
  const allow = allowed(flags, loaded);
  const viaService =
    flags.inline !== true &&
    flags.on === undefined &&
    flags.journal === undefined &&
    (await ping(ctx.dir));
  if (viaService) {
    const reply = await request(ctx.dir, {
      op: "submit",
      key: ulid(),
      submission: submission(loaded, raw, ctx.origin, allow),
      wait: !submitOnly,
    });
    if (reply === undefined) {
      print({
        state: "failed",
        error: envelope("service_lost", "the service closed", trace),
      });
      return 1;
    }
    print(reply);
    if (submitOnly || reply.scheduled === true)
      return reply.ok === true ? 0 : 1;
    const state = (
      reply.result as { state?: Result<unknown>["state"] } | undefined
    )?.state;
    return state === undefined ? 1 : EXIT[state];
  }
  const result = await runInline(flags, loaded, raw, ctx, allow, trace);
  print(result);
  return EXIT[result.state];
}

async function commandServe(flags: Flags): Promise<number> {
  const ctx = await context(flags);
  const allow =
    flags.allow === undefined
      ? null
      : flags.allow
          .split(",")
          .map((n) => n.trim())
          .filter((n) => n !== "")
          .map((n) => (n.includes(".") ? n : `gear.${n}`));
  if (flags.stdio === true) {
    // Transport endpoint: forward to the resident service when one listens, otherwise work in-process.
    const resident = await ping(ctx.dir);
    const svc = resident
      ? undefined
      : service({
          dir: ctx.dir,
          self: ctx.self,
          allow,
          transient: true,
          ...(ctx.sites === undefined ? {} : { sites: ctx.sites }),
        });
    await svc?.start();
    const lines = createInterface({ input: process.stdin });
    const pending: Promise<void>[] = [];
    for await (const line of lines) {
      if (line.trim() === "") continue;
      pending.push(
        (async () => {
          let out: string;
          if (svc === undefined) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(line);
            } catch {
              parsed = undefined;
            }
            const reply =
              parsed === undefined ||
              typeof parsed !== "object" ||
              parsed === null
                ? undefined
                : await request(ctx.dir, parsed as Record<string, unknown>);
            out = JSON.stringify(
              reply ?? {
                ok: false,
                error: envelope(
                  "service_lost",
                  "the resident service did not answer",
                  "",
                ),
              },
            );
          } else out = await svc.handle(line);
          process.stdout.write(out + "\n");
        })(),
      );
    }
    await Promise.all(pending);
    await svc?.idle();
    return 0;
  }
  const svc = service({
    dir: ctx.dir,
    self: ctx.self,
    allow,
    ...(ctx.sites === undefined ? {} : { sites: ctx.sites }),
  });
  await svc.start();
  const server = await listen(svc, ctx.dir);
  const trace = ulid();
  log("info", "gear service listening", trace, {
    dir: ctx.dir,
    self: ctx.self,
  });
  await new Promise<void>((resolve) => {
    const stop = () => {
      svc.stop();
      server.close(() => resolve());
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  log("info", "gear service stopped", trace);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        on: { type: "string" },
        allow: { type: "string" },
        journal: { type: "string" },
        "max-ticks": { type: "string" },
        seed: { type: "string" },
        inline: { type: "boolean" },
        state: { type: "string" },
        sites: { type: "string" },
        stdio: { type: "boolean" },
        name: { type: "string" },
        help: { type: "boolean" },
      },
    });
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n${USAGE}`);
    return 64;
  }
  const flags = parsed.values as Flags;
  if (flags.help === true || command === undefined || command === "help") {
    process.stdout.write(USAGE);
    return command === undefined ? 64 : 0;
  }
  try {
    switch (command) {
      case "run":
        return await commandRun(flags, parsed.positionals, false);
      case "submit":
        return await commandRun(flags, parsed.positionals, true);
      case "serve":
        return await commandServe(flags);
      case "version":
        process.stdout.write(VERSION + "\n");
        return 0;
      default:
        process.stderr.write(USAGE);
        return 64;
    }
  } catch (error) {
    const e: ErrorEnvelope = toEnvelope(error, ulid(), "cli_error");
    print({ state: "failed", error: e });
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
