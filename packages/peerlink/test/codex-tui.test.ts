// peerlink's Codex profile has exactly one [tui] table: its own (the status bar) or the one Codex or the user changed.
import { expect, it } from "vitest";
import { CODEX_TUI_TABLE, keepCodexState } from "../src/install.ts";
const fresh = `# peerlink\n\n[mcp_servers.peerlink]\ncommand = "n"\n\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ncommand = "x"\n\n${CODEX_TUI_TABLE}`;
it("one [tui] table in every case", () => {
  const count = (t: string) => (t.match(/^\s*\[tui\]\s*$/gm) ?? []).length;
  // A second setup: peerlink's own [tui] is replaced, not doubled.
  const again = keepCodexState(fresh, fresh);
  expect(count(again)).toBe(1);
  // Codex or the user changed [tui]: theirs stays, and the fresh one is not added.
  const theirs = fresh.replace(CODEX_TUI_TABLE, '[tui]\nstatus_line = ["model"]\n') + '\n[hooks.state."x:stop:0:0"]\ntrusted_hash = "sha256:aa"\n';
  const kept = keepCodexState(theirs, fresh);
  expect(count(kept)).toBe(1);
  expect(kept).toContain('status_line = ["model"]');
  expect(kept).not.toContain('tool = "status_bar"');
  expect(kept).toContain('[hooks.state."x:stop:0:0"]');
});
