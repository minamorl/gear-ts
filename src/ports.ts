// The handlers gear holds for its own effects. Each is an adapter to the outside.
import { spawn } from "node:child_process";
import { coded, randomAt, utc } from "./clock.ts";
import {
  now,
  random,
  remote,
  shell,
  type RemotePayload,
  type ShellPayload,
} from "./effects.ts";
import type { Port } from "./types.ts";

function runShell(payload: ShellPayload, signal?: AbortSignal) {
  return new Promise<{ stdout: string; stderr: string; code: number }>(
    (resolve, reject) => {
      const [cmd, ...args] = payload.argv;
      if (cmd === undefined) {
        reject(coded("shell_argv_empty", "gear.shell needs a non-empty argv"));
        return;
      }
      const child = spawn(cmd, args, {
        ...(payload.cwd === undefined ? {} : { cwd: payload.cwd }),
        ...(signal === undefined ? {} : { signal }),
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
      child.on("error", (e) => reject(coded("shell_spawn_failed", e.message)));
      child.on("close", (code) =>
        resolve({ stdout, stderr, code: code ?? -1 }),
      );
      child.stdin.end(payload.stdin ?? "");
    },
  );
}

function shellPayload(payload: unknown): ShellPayload {
  const p = payload as Partial<ShellPayload> | null;
  if (
    p === null ||
    typeof p !== "object" ||
    !Array.isArray(p.argv) ||
    !p.argv.every((a) => typeof a === "string")
  ) {
    throw coded("shell_payload_invalid", "gear.shell needs { argv: string[] }");
  }
  return p as ShellPayload;
}

/** The ports for shell, now, random and remote. */
export const defaultPorts: readonly Port[] = [
  {
    effect: shell,
    handle: (payload, ctx) => runShell(shellPayload(payload), ctx.signal),
  },
  { effect: now, handle: () => utc() },
  { effect: random, handle: (_payload, ctx) => randomAt(ctx.seed, ctx.call) },
  {
    effect: remote,
    handle: (payload, ctx) => {
      const { site, submission } = payload as RemotePayload;
      const transport = ctx.sites[site];
      if (transport === undefined) {
        throw coded("unknown_site", `no transport for site "${site}"`);
      }
      return transport(submission);
    },
  },
];
