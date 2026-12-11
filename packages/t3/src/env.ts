// The repo-root .env (git-ignored) is the ONLY place ids and keys live. Values are
// written once by setup and read back by every process; nothing here ever prints one.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ENV_PATH = fileURLToPath(new URL("../../../.env", import.meta.url));

export function need(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) {
    throw new Error(`${name} is not set. Add it to .env at the repo root (git-ignored); never paste it into a chat.`);
  }
  return v;
}

export function optional(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v || undefined;
}

/** Set NAME=value in .env as a single line: replace the first NAME= line (the empty one
 * .env.example ships), drop any duplicates, append when absent. Also updates process.env
 * so the rest of the run sees it. The value is never logged. */
export function setEnvVar(name: string, value: string): void {
  process.env[name] = value;
  setEnvVarIn(ENV_PATH, name, value);
}

export function setEnvVarIn(path: string, name: string, value: string): void {
  const line = `${name}=${value}`;
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  let written = false;
  const out = lines.flatMap((l) => {
    if (!new RegExp(`^${name}=`).test(l)) return [l];
    if (written) return [];
    written = true;
    return [line];
  });
  if (!written) out.splice(out.length - (out.at(-1) === "" ? 1 : 0), 0, line);
  writeFileSync(path, out.join("\n"), { mode: 0o600 });
}
