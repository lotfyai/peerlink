// Stable session names: the project folder name, plus a short hash of the
// absolute path when another folder with the same name already uses it.
import path from "node:path";
import { isSessionName } from "@peerlink/protocol";
import { endpointForDir } from "./endpoints.ts";


export function projectDir(): string {
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

/**
 * The name this session uses at the relay: the project's endpoint id (random; the visible name stays on
 * this computer, see endpoints.ts). PEERLINK_NAME sets a fixed name instead (tests, advanced use).
 */
export async function stableSessionName(dir = projectDir()): Promise<string> {
  const env = process.env.PEERLINK_NAME;
  if (env) {
    if (!isSessionName(env)) throw new Error(`PEERLINK_NAME "${env}" is not valid: use 1-40 lowercase letters, digits, "-" or "_"`);
    return env;
  }
  return (await endpointForDir(dir)).id;
}
