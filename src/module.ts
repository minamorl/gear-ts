import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isGear } from "./gear.ts";
import type { AnyEffect, ErrorEnvelope, ModuleRef, Node } from "./types.ts";
import { envelope, sha256 } from "./util.ts";

export type Loaded = {
  readonly module: ModuleRef;
  readonly export: string;
  readonly gear: Node;
  readonly effects: readonly AnyEffect[];
};

function isEffect(value: unknown): value is AnyEffect {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { effect?: unknown }).effect === "string" &&
    typeof (value as { handle?: unknown }).handle === "function"
  );
}

/** Canonical absolute path of a program file. */
export async function canonicalPath(
  path: string,
  cwd: string,
): Promise<string> {
  return realpath(resolve(cwd, path));
}

/**
 * Load a program module by path and pick one exported gear.
 * `spec` is `file` or `file#export`. Without an export name the default export is used,
 * or the only exported gear. The module's identity is the hash of the file's content.
 * With `expectedHash`, a file whose content hashes differently is refused without being imported.
 */
export async function loadProgram(
  spec: string,
  cwd: string,
  trace: string,
  expectedHash?: string,
): Promise<Loaded | ErrorEnvelope> {
  const hashAt = spec.lastIndexOf("#");
  const file = hashAt === -1 ? spec : spec.slice(0, hashAt);
  const wanted = hashAt === -1 ? undefined : spec.slice(hashAt + 1);
  let path: string;
  let hash: string;
  try {
    path = await canonicalPath(file, cwd);
    hash = sha256(await readFile(path));
  } catch (error) {
    return envelope("module_not_found", `cannot read ${file}`, trace, {
      reason: (error as Error).message,
    });
  }
  // refuse before importing, so a file with other content never runs its top level here
  if (expectedHash !== undefined && hash !== expectedHash)
    return envelope(
      "module_hash_mismatch",
      "the module content differs here",
      trace,
      { sent: expectedHash, here: hash },
    );
  let mod: Record<string, unknown>;
  try {
    mod = (await import(`${pathToFileURL(path).href}?gear=${hash}`)) as Record<
      string,
      unknown
    >;
  } catch (error) {
    return envelope("module_load_failed", `cannot import ${path}`, trace, {
      reason: (error as Error).message,
    });
  }
  const gears = Object.entries(mod).filter(([, v]) => isGear(v));
  const effects = Object.values(mod).filter(isEffect);
  let picked: [string, unknown] | undefined;
  if (wanted !== undefined) picked = gears.find(([k]) => k === wanted);
  else
    picked =
      gears.find(([k]) => k === "default") ??
      (gears.length === 1 ? gears[0] : undefined);
  if (picked === undefined)
    return envelope(
      wanted === undefined && gears.length > 1
        ? "ambiguous_export"
        : "export_not_found",
      wanted === undefined
        ? "name the gear to run with file#export"
        : `no exported gear named "${wanted}"`,
      trace,
      { exports: gears.map(([k]) => k) },
    );
  return {
    module: { path, hash },
    export: picked[0],
    gear: picked[1] as Node,
    effects,
  };
}
