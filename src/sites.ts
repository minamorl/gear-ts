import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isResult } from "./journal.ts";
import type { RemoteReply, Sites, Submission } from "./types.ts";
import { envelope, isEnvelope, isRecord, ulid } from "./util.ts";

/**
 * Machine list read from a JSON file kept outside the library:
 * { "self": "tau", "machines": [{ "name": "vultr", "aliases": [], "command": ["ssh", "vultr", "gear", "serve", "--stdio"] }] }
 * Each command must speak the line protocol of `gear serve --stdio` on its standard streams.
 */
export type SitesFile = {
  readonly self?: string;
  readonly machines: readonly {
    readonly name: string;
    readonly aliases?: readonly string[];
    readonly command: readonly string[];
  }[];
};

export function parseSites(value: unknown): SitesFile {
  const fail = (why: string): never => {
    throw envelope("bad_sites", `invalid sites file: ${why}`, "");
  };
  if (!isRecord(value)) return fail("not an object");
  if (value.self !== undefined && typeof value.self !== "string")
    return fail("self must be a string");
  if (!Array.isArray(value.machines)) return fail("machines must be an array");
  for (const m of value.machines as unknown[]) {
    if (!isRecord(m) || typeof m.name !== "string" || m.name === "")
      return fail("each machine needs a name");
    if (
      m.aliases !== undefined &&
      !(
        Array.isArray(m.aliases) &&
        m.aliases.every((a) => typeof a === "string")
      )
    )
      return fail(`aliases of ${m.name} must be strings`);
    if (
      !Array.isArray(m.command) ||
      m.command.length === 0 ||
      !m.command.every((c) => typeof c === "string")
    )
      return fail(`command of ${m.name} must be a non-empty string array`);
  }
  return value as SitesFile;
}

export async function readSites(path: string): Promise<SitesFile> {
  return parseSites(JSON.parse(await readFile(path, "utf8")));
}

/** Run a command, write one request line, read one response line. The child is always reaped. */
function exchange(command: readonly string[], line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0] as string, command.slice(1), {
      stdio: ["pipe", "pipe", "inherit"],
    });
    let out = "";
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    child.on("error", (error) =>
      settle(() => reject(envelope("transport_failed", error.message, ""))),
    );
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
    });
    child.on("close", (code) => {
      const first = out.split("\n").find((l) => l.trim() !== "");
      if (first === undefined)
        settle(() =>
          reject(
            envelope("transport_failed", "the site gave no response", "", {
              code,
            }),
          ),
        );
      else settle(() => resolve(first));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(line + "\n");
  });
}

/** Sites backed by a machine list and a command transport. */
export function sitesFrom(file: SitesFile, self: string | undefined): Sites {
  const me = file.self ?? self;
  return {
    self: me,
    resolve: (site) => {
      const names = file.machines
        .filter((m) => m.name === site || (m.aliases ?? []).includes(site))
        .map((m) => m.name);
      if (me !== undefined && site === me && !names.includes(me))
        names.push(me);
      return names;
    },
    send: async (machine, submission: Submission): Promise<RemoteReply> => {
      const entry = file.machines.find((m) => m.name === machine);
      if (entry === undefined)
        throw envelope("site_unresolved", `no machine named ${machine}`, "");
      const line = await exchange(
        entry.command,
        JSON.stringify({ op: "submit", key: ulid(), submission, wait: true }),
      );
      let v: unknown;
      try {
        v = JSON.parse(line);
      } catch {
        throw envelope(
          "bad_reply",
          "the site answered with a non-JSON line",
          "",
        );
      }
      if (!isRecord(v))
        throw envelope("bad_reply", "the site reply is not an object", "");
      if (v.ok !== true)
        throw isEnvelope(v.error)
          ? v.error
          : envelope(
              "bad_reply",
              "the site refused without an error envelope",
              "",
            );
      if (!isResult(v.result))
        throw envelope("bad_reply", "the site reply has no result", "");
      // a submission refused before running has no run or receipt of its own
      return {
        result: v.result,
        run: typeof v.run === "string" ? v.run : "",
        receipt: typeof v.receipt === "string" ? v.receipt : null,
      };
    },
  };
}
