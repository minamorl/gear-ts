import { execFile } from "node:child_process";
import type { Effect, RemoteReply, Submission } from "./types.ts";
import { envelope, isRecord, sha256 } from "./util.ts";

/** Define an effect: a name for the journal and the handler that touches the world. */
export function effect<I, O>(
  name: string,
  handle: Effect<I, O>["handle"],
): Effect<I, O> {
  if (typeof name !== "string" || name === "")
    throw new TypeError("an effect needs a non-empty name");
  return Object.freeze({ effect: name, handle });
}

export type ShellInput = {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly stdin?: string;
};
export type ShellOutput = {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
};

/** Run a program without a shell. A non-zero exit is a value; failing to start is an error. */
export const shell: Effect<ShellInput, ShellOutput> = effect(
  "gear.shell",
  (input, context) =>
    new Promise<ShellOutput>((resolve, reject) => {
      const argv: unknown = input.argv;
      if (
        !Array.isArray(argv) ||
        argv.length === 0 ||
        !argv.every((a) => typeof a === "string")
      ) {
        reject(
          envelope(
            "bad_input",
            "argv must be a non-empty string array",
            context.run,
          ),
        );
        return;
      }
      const child = execFile(
        argv[0] as string,
        argv.slice(1) as string[],
        {
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          maxBuffer: 64 * 1024 * 1024,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          const code = (error as { code?: unknown } | null)?.code;
          if (error !== null && typeof code !== "number") {
            reject(
              envelope("spawn_failed", error.message, context.run, {
                argv0: argv[0],
              }),
            );
            return;
          }
          resolve({
            stdout: String(stdout),
            stderr: String(stderr),
            code: typeof code === "number" ? code : 0,
          });
        },
      );
      child.stdin?.end(input.stdin ?? "");
    }),
);

/** Read the wall clock: UTC milliseconds since the epoch. The reading is journaled. */
export const now: Effect<void, number> = effect("gear.now", () => Date.now());

/** A number in [0, 1) derived from the run seed and the call. Deterministic per run. */
export const random: Effect<void, number> = effect(
  "gear.random",
  (_input, context) =>
    parseInt(sha256(`${context.seed}:${context.call}`).slice(0, 12), 16) /
    2 ** 48,
);

export type RemoteInput = {
  readonly machine: string;
  readonly submission: Submission;
};

/** Hand a subtree to another machine through the transport supplied from outside. */
export const remote: Effect<RemoteInput, RemoteReply> = effect(
  "gear.remote",
  async (input, context) => {
    if (context.sites === undefined)
      throw envelope(
        "no_transport",
        "no site transport was supplied",
        context.run,
      );
    const reply: unknown = await context.sites.send(
      input.machine,
      input.submission,
    );
    if (!isRecord(reply))
      throw envelope("bad_reply", "the remote reply is malformed", context.run);
    return reply as RemoteReply;
  },
);

/** Every effect this package defines. */
export const builtins = [shell, now, random, remote] as const;
