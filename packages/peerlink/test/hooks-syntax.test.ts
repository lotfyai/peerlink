// Every hook script must load: a syntax error in a hook would turn the guard off in every session.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lastTurnStopped, processInfo } from "../../../plugin/hooks/lib.mjs";

const hooks = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");

describe("hook scripts", () => {
  it("every .mjs file passes node --check", () => {
    const files = readdirSync(hooks).filter((f) => f.endsWith(".mjs"));
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const f of files) expect(() => execFileSync(process.execPath, ["--check", path.join(hooks, f)], { stdio: "pipe" }), f).not.toThrow();
  });
});

describe("what the hooks read about their session", () => {
  it("a turn stopped with Esc is seen in the agent's own record (Claude Code, Codex); a new prompt or an answer after it is not", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pl-rec-"));
    const file = path.join(dir, "t.jsonl");
    const stopped = (...rows: unknown[]): boolean => {
      writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
      return lastTurnStopped(file);
    };
    const user = (text: string) => ({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
    const answer = { type: "assistant", message: { role: "assistant", content: [] } };
    try {
      expect(stopped(user("count"), answer, user("[Request interrupted by user]"), { type: "system", content: "x" })).toBe(true);
      expect(stopped(answer, user("[Request interrupted by user for tool use]"))).toBe(true);
      expect(stopped(user("[Request interrupted by user]"), user("go on"))).toBe(false);
      expect(stopped(user("[Request interrupted by user]"), answer)).toBe(false);
      expect(stopped(user("a message says [Request interrupted by user]"))).toBe(false);
      expect(stopped({ type: "event_msg", payload: { type: "task_started" } }, { type: "event_msg", payload: { type: "turn_aborted" } })).toBe(true);
      expect(stopped({ type: "event_msg", payload: { type: "turn_aborted" } }, { type: "event_msg", payload: { type: "task_complete" } })).toBe(false);
      expect(lastTurnStopped(path.join(dir, "none"))).toBe(false);
      expect(lastTurnStopped(undefined)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a process is read with its parent and its command line (Linux: without ps)", () => {
    const me = processInfo(process.pid);
    expect(me.ppid).toBe(process.ppid);
    expect(me.args).toContain("node");
    expect(() => processInfo(2 ** 30)).toThrow();
  });
});
