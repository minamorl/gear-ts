#!/usr/bin/env node
// gear run | submit | serve. The CLI is a client of the service on this machine;
// where no service listens, it runs the gear in place.
import { hostname, homedir, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { EffectRef } from "@minamorl/berylx";
import { envelope, log, uuidv7 } from "./clock.ts";
import * as effects from "./effects.ts";
import { moduleRef, runSubmission, submission } from "./module.ts";
import { serve, submitTo } from "./service.ts";
import type { Envelope, Outcome, Policy, Port, Transport } from "./types.ts";

/** What a GEAR_CONFIG module may export. Machines and transports live outside the library. */
interface Config {
  readonly sites?: Readonly<Record<string, Transport>>;
  readonly policy?: Policy;
  readonly ports?: readonly Port[];
  readonly allow?: readonly EffectRef<any, any>[];
  readonly machine?: string;
}

const USAGE = `usage:
  gear run [--on SITE] [--allow EFFECTS] [--seed N] [--inline] PROGRAM [INPUT_JSON]
  gear submit [--allow EFFECTS] [--inline] PROGRAM [INPUT_JSON]
  gear serve [--socket PATH] [--state DIR]
env: GEAR_SOCKET, GEAR_STATE, GEAR_CONFIG (a module exporting sites, policy, ports, allow, machine)
`;

const EXIT = { done: 0, failed: 1, usage: 2, denied: 3, suspended: 4 } as const;

function parseArgs(argv: readonly string[]) {
  const flags = new Map<string, string | true>();
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--inline") flags.set("inline", true);
    else if (a.startsWith("--")) {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      flags.set(a.slice(2), v);
    } else rest.push(a);
  }
  return { flags, rest };
}

async function loadConfig(): Promise<Config> {
  const path = process.env.GEAR_CONFIG;
  if (!path) return {};
  return (await import(pathToFileURL(resolve(path)).href)) as Config;
}

function allowList(
  flag: string | true | undefined,
  config: Config,
): readonly EffectRef<any, any>[] {
  const known = [...effects.all, ...(config.allow ?? [])];
  if (typeof flag !== "string") return config.allow ?? effects.all;
  return flag
    .split(",")
    .filter((n) => n !== "")
    .map((name) => {
      const e = known.find((k) => k.tag === name || k.tag === `gear.${name}`);
      if (!e) throw new Error(`unknown effect "${name}"`);
      return e;
    });
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function fail(
  code: string,
  message: string,
  exit: number = EXIT.usage,
): number {
  print({
    state: "failed",
    error: envelope(code, message, uuidv7()) satisfies Envelope,
  });
  return exit;
}

const socketPath = () =>
  process.env.GEAR_SOCKET ?? join(tmpdir(), `gear-${userInfo().uid}.sock`);

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...args] = argv;
  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return command === undefined ? EXIT.usage : EXIT.done;
  }
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(args);
  } catch (e) {
    return fail("usage", (e as Error).message);
  }
  const { flags, rest } = parsed;
  const config = await loadConfig();

  if (command === "serve") {
    const service = await serve({
      socket:
        typeof flags.get("socket") === "string"
          ? (flags.get("socket") as string)
          : socketPath(),
      state:
        typeof flags.get("state") === "string"
          ? (flags.get("state") as string)
          : (process.env.GEAR_STATE ??
            join(homedir(), ".local", "state", "gear")),
      allow: config.allow ?? effects.all,
      machine: config.machine ?? hostname(),
      ...(config.policy ? { policy: config.policy } : {}),
      ...(config.ports ? { ports: config.ports } : {}),
      ...(config.sites ? { sites: config.sites } : {}),
    });
    await new Promise<void>((done) => {
      const stop = () => void service.close().then(done);
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    return EXIT.done;
  }

  if (command !== "run" && command !== "submit")
    return fail("usage", USAGE.trim());
  const [program, inputText = "{}"] = rest;
  if (program === undefined) return fail("usage", USAGE.trim());
  let input: unknown;
  let allow: readonly EffectRef<any, any>[];
  try {
    input = JSON.parse(inputText);
    allow = allowList(flags.get("allow"), config);
  } catch (e) {
    return fail("usage", (e as Error).message);
  }
  let ref;
  try {
    ref = moduleRef(program);
  } catch (e) {
    return fail("module_not_found", String(e));
  }
  const site = flags.get("on");
  const trace_id = uuidv7();
  const sub = submission(ref, input, {
    origin: {
      machine: config.machine ?? hostname(),
      submitter: userInfo().username,
    },
    allow,
    ...(typeof site === "string" ? { on: site } : {}),
    trace_id,
  });
  const wait = command === "run";
  const reply = flags.get("inline")
    ? null
    : await submitTo(socketPath(), sub, wait);
  if (reply && !reply.ok) {
    print({ state: "denied", reason: reply.error });
    return EXIT.denied;
  }
  if (reply && !reply.outcome) {
    print({ ticket: reply.ticket });
    return EXIT.done;
  }
  if (!reply) log("info", "no service; running in place", trace_id);
  const seed = flags.get("seed");
  const outcome: Outcome =
    reply?.outcome ??
    (await runSubmission(sub, {
      allow,
      machine: config.machine ?? hostname(),
      ...(typeof seed === "string" ? { seed: Number(seed) } : {}),
      ...(config.policy ? { policy: config.policy } : {}),
      ...(config.ports ? { ports: config.ports } : {}),
      ...(config.sites ? { sites: config.sites } : {}),
    }));
  print(outcome.result);
  return EXIT[outcome.result.state];
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.exitCode = fail("cli_crashed", String(e), EXIT.failed);
  },
);
