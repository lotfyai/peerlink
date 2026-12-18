// Codex: peerlink's entries in the user's own settings ($CODEX_HOME/config.toml and hooks.json), for every session. What
// runs there sleeps until the person types a peerlink command (codex-sleeper.ts). Codex itself writes config.toml often
// (folders and hooks that the person trusts), so only peerlink's own tables are added and removed, by their names.
import { promises as fs } from "node:fs";
import path from "node:path";
import { CODEX_TOOLS } from "./codex-sleeper.ts";
import { GUARD_FAILED, codexBin, codexHome, hookShimPath, shimCommand } from "./install.ts";
import { whichBin } from "./program.ts";

const BEGIN = "# peerlink: messages between coding sessions. It sleeps until you type a peerlink command. To remove it: peerlink uninstall";
/** Comments of earlier versions around peerlink's table (Codex can write its own tables between them). */
const OLD_COMMENTS = /^# (?:>>>|<<<) peerlink\b/;

/** peerlink's MCP server. Every word in it stays the same in each version: the shim finds the current copy. */
export function userServerToml(): string {
  const t = (s: string): string => JSON.stringify(s);
  const win = process.platform === "win32";
  const env: Record<string, string> = { PEERLINK_AGENT: "codex", PEERLINK_CODEX_BIN: whichBin(codexBin()), CODEX_HOME: codexHome() };
  if (process.env.PEERLINK_HOME) env.PEERLINK_HOME = process.env.PEERLINK_HOME;
  // (Tests only: the stand-in service manager. Codex gives its tools only the variables named here.)
  for (const k of ["PEERLINK_SERVICE_HOST", "PEERLINK_SERVICE_PLATFORM"] as const) if (process.env[k]) env[k] = process.env[k]!;
  return [
    BEGIN,
    "[mcp_servers.peerlink]",
    `command = ${t(win ? "node" : hookShimPath())}`,
    `args = [${[...(win ? [hookShimPath()] : []), "--user", "--serve"].map(t).join(", ")}]`,
    `env = { ${Object.entries(env).map(([k, v]) => `${k} = ${t(v)}`).join(", ")} }`,
    'env_vars = ["HOME", "PATH", "USER", "LANG", "TMPDIR", "PEERLINK_PASSPHRASE", "PEERLINK_KEYSTORE", "PEERLINK_NO_CLIPBOARD", "PEERLINK_RELAY"]',
    'default_tools_approval_mode = "prompt"',
    "",
    ...CODEX_TOOLS.map(({ name }) => `[mcp_servers.peerlink.tools.${name}]\napproval_mode = "approve"\n`),
  ].join("\n");
}

/**
 * peerlink's hooks for the user's hooks.json. UserPromptSubmit is not here: the prompt filter that setup puts there runs
 * before and after waking, so a command never runs twice.
 */
export function userHooks(): Record<string, Array<{ hooks: Array<{ type: "command"; command: string; timeout: number }> }>> {
  // The guard protects Codex's folder by its path, and Codex gives its hooks only some variables. (On Windows it gives this one.)
  const env = process.platform === "win32" ? "" : `/usr/bin/env CODEX_HOME='${codexHome().replace(/'/g, "'\\''")}' `;
  // (The guard fails closed: Codex blocks a call only for exit 2 with a reason on stderr. Windows: the shim does it.)
  const closed = (words: string) => (process.platform !== "win32" && words === "guard.mjs" ? ` || { printf '%s\\n' '${GUARD_FAILED.replace(/'/g, "")}' >&2; exit 2; }` : "");
  const one = (words: string, timeout: number) => [{ hooks: [{ type: "command" as const, command: `${env}${shimCommand(`--user ${words} --codex`)}${closed(words)}`, timeout }] }];
  return {
    SessionStart: one("signal.mjs SessionStart", 10),
    PreToolUse: one("guard.mjs", 10),
    Stop: one("signal.mjs Stop", 10),
    // (Codex allows at most 3 seconds here.)
    SessionEnd: one("signal.mjs SessionEnd", 3),
  };
}

const header = (line: string): string | null => /^\s*(\[\[?[^\]]+\]\]?)\s*(?:#.*)?$/.exec(line)?.[1]?.replace(/\s+/g, "") ?? null;
const ours = (h: string): boolean => /^\[mcp_servers\.(?:"peerlink"|peerlink)(?:\]|\.)/.test(h);

/** config.toml without peerlink's server. null: nothing of it is there. */
export function withoutServer(text: string): string | null {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const out: string[] = [];
  let mine = false;
  let found = false;
  for (const line of text.split(/\r?\n/)) {
    const h = header(line);
    if (h) mine = ours(h);
    if (line === BEGIN || OLD_COMMENTS.test(line)) {
      found = true;
      // The empty line that withServer put before it.
      if (line === BEGIN && out.length > 1 && out.at(-1) === "") out.pop();
      continue;
    }
    if (mine) {
      found = true;
      // A comment after the last key belongs to the next table.
      if (!line.startsWith("#")) continue;
    }
    out.push(line);
  }
  if (!found) return null;
  if (out.length && out.at(-1) !== "") out.push("");
  return out.join(eol);
}

/** Does this file have an own peerlink server of the person (not from setup)? Then it stays as it is. */
export const ownServer = (text: string): boolean => text.split(/\r?\n/).some((l) => ours(header(l) ?? "")) && !text.includes(BEGIN) && !/^# >>> peerlink\b/m.test(text);

/**
 * config.toml with peerlink's server at its end. "inline": the file says mcp_servers = { ... } in one line, and a table
 * after it would stop Codex.
 */
export function withServer(text: string): string | "inline" | "own" {
  if (/^\s*mcp_servers\s*=/m.test(text)) return "inline";
  if (ownServer(text)) return "own";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const rest = withoutServer(text) ?? text;
  // One empty line between: withoutServer takes it away again.
  const head = rest === "" ? "" : rest.endsWith(eol) ? `${rest}${eol}` : `${rest}${eol}${eol}`;
  return head + userServerToml().replaceAll("\n", eol);
}

/**
 * Did the person let Codex run peerlink's guard (its review screen)? Codex skips a hook that is not trusted, without a word,
 * and then no message may come in. It writes a record for each trusted hook into config.toml:
 * [hooks.state."<hooks.json>:pre_tool_use:<group>:<hook>"]. peerlink only reads it. (The commands are the same in every
 * version, so a record means these commands.)
 */
export async function hooksTrusted(): Promise<boolean> {
  try {
    const file = path.join(codexHome(), "hooks.json");
    const paths = [file, await fs.realpath(file)];
    const list = (JSON.parse(await fs.readFile(file, "utf8")) as { hooks: Record<string, Array<{ hooks?: Array<{ command?: unknown }> }>> }).hooks;
    const config = (await fs.readFile(path.join(codexHome(), "config.toml"), "utf8")).split(/\r?\n/);
    return Object.entries(userHooks()).every(([event, [own]]) => {
      const g = (list[event] ?? []).findIndex((x) => x.hooks?.some((h) => h.command === own!.hooks[0]!.command));
      const key = `:${event.replace(/(?!^)[A-Z]/g, "_$&").toLowerCase()}:${g}:0`;
      // (A basic string has \\\\ for a \\ of Windows, a literal one has not.)
      const heads = paths.flatMap((p) => [JSON.stringify(p + key), `'${p + key}'`]).map((k) => `[hooks.state.${k}]`);
      const at = config.findIndex((l) => heads.includes(l.trim()));
      if (g < 0 || at < 0) return false;
      const end = config.findIndex((l, i) => i > at && header(l) !== null);
      const body = config.slice(at + 1, end < 0 ? undefined : end);
      return body.some((l) => /^\s*trusted_hash\s*=/.test(l)) && !body.some((l) => /^\s*enabled\s*=\s*false/.test(l));
    });
  } catch {
    return false;
  }
}
