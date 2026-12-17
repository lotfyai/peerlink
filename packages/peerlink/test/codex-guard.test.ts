// Codex lets a tool run when a hook fails or is slow: the Codex guard answers every such case with an
// explicit deny (rule 13).
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const guard = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks/guard.mjs");
const run = (input: string, env: Record<string, string> = {}, args = ["--codex"]) =>
  spawnSync(process.execPath, [guard, ...args], { input, encoding: "utf8", timeout: 10_000, env: { ...process.env, PEERLINK_HOME: path.join(os.tmpdir(), "pl-guard-none"), ...env } });
const denied = (r: ReturnType<typeof run>) => {
  const o = JSON.parse(r.stdout.trim() || "{}") as { hookSpecificOutput?: { permissionDecision?: string } };
  return o.hookSpecificOutput?.permissionDecision === "deny";
};

describe("the Codex guard fails closed", () => {
  it("bad input: an explicit deny, exit 0", () => {
    const r = run("not json");
    expect(r.status).toBe(0);
    expect(denied(r)).toBe(true);
  });
  it("an internal error: an explicit deny", () => {
    const r = run(JSON.stringify({ session_id: "s", tool_name: "Bash", tool_input: { command: "ls" } }), { PEERLINK_TEST_GUARD_THROW: "1" });
    expect(denied(r)).toBe(true);
  });
  it("a slow guard: an explicit deny after 3 seconds, well before Codex's 10-second hook timeout", () => {
    const t = Date.now();
    const r = run(JSON.stringify({ session_id: "s", tool_name: "Bash", tool_input: { command: "ls" } }), { PEERLINK_TEST_GUARD_SLOW_MS: "8000" });
    expect(denied(r)).toBe(true);
    expect(Date.now() - t).toBeLessThan(6000);
  });
  it("Claude Code's guard (no --codex) answers an error and a slow check with a deny too, before its 5-second hook timeout", () => {
    const call = JSON.stringify({ session_id: "s", tool_name: "Bash", tool_input: { command: "ls" } });
    expect(denied(run(call, { PEERLINK_TEST_GUARD_THROW: "1" }, []))).toBe(true);
    const t = Date.now();
    expect(denied(run(call, { PEERLINK_TEST_GUARD_SLOW_MS: "9000" }, []))).toBe(true);
    expect(Date.now() - t).toBeLessThan(5500);
  });
  it("a normal call outside a guarded turn, with no peerlink helper: allowed (no output)", () => {
    const r = run(JSON.stringify({ session_id: "s", tool_name: "Bash", tool_input: { command: "ls" } }));
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("");
  });

  it("test switches work only inside the test runner (a user's environment cannot weaken the guard)", () => {
    const ok = JSON.stringify({ session_id: "s", tool_name: "Bash", tool_input: { command: "ls" }, cwd: os.tmpdir() });
    const inTests = run(ok, { PEERLINK_TEST_GUARD_THROW: "1" });
    expect(inTests.stdout).toContain('"permissionDecision":"deny"');
    const outside = run(ok, { PEERLINK_TEST_GUARD_THROW: "1", VITEST: "" });
    expect(outside.stdout).toBe("");
  });
});
