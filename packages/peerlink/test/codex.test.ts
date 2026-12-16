// Codex: peerlink's queued lines, the guard for apply_patch, and the hook library in Codex mode.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { monitorTags, peerlinkLinesOnly, userTyped } from "../../../plugin/hooks/lib.mjs";
import { decidePatch, patchPaths } from "../../../plugin/hooks/guard.mjs";

const argv = process.argv.slice();
describe("Codex hooks (run with --codex)", () => {
  beforeEach(() => {
    process.argv.push("--codex");
  });
  afterEach(() => {
    process.argv.splice(0, process.argv.length, ...argv);
  });

  it("a prompt of only peerlink lines is a peerlink event, not text the user typed", () => {
    const p = "peerlink: new message from Sara · payments (#7JST01AB)";
    expect(peerlinkLinesOnly(p)).toBe(true);
    expect(userTyped(p)).toBe(false);
    expect(monitorTags(p)).toEqual([{ kind: "peer", kinds: ["peer"], from_name: "Sara · payments", msg_id: "7JST01AB", monitor: true }]);
    expect(monitorTags('peerlink: new webhook event "deploy" (#7JSV01AB)')).toEqual([{ kind: "hook", kinds: ["hook"], hook_name: "deploy", msg_id: "7JSV01AB", monitor: true }]);
    // The user's own words, even with a peerlink line in them, count as typed.
    expect(userTyped("please read peerlink: new message from Sara (#7JST01AB)")).toBe(true);
    expect(monitorTags("hello")).toEqual([]);
  });

  it("without --codex, the same text is the user's (Claude Code gets monitor lines another way)", () => {
    process.argv.splice(0, process.argv.length, ...argv);
    expect(userTyped("peerlink: new message from Sara (#7JST01AB)")).toBe(true);
    expect(monitorTags("peerlink: new message from Sara (#7JST01AB)")).toEqual([]);
  });
});

describe("the guard for Codex's apply_patch", () => {
  const turn = { exposed: false, allowed: [], level: "ask", ci: false };
  it("reads every file a patch names", () => {
    expect(patchPaths({ command: "*** Begin Patch\n*** Add File: a.txt\n+x\n*** Update File: src/b.ts\n*** Move to: src/c.ts\n*** Delete File: d.md\n*** End Patch" })).toEqual(["a.txt", "src/b.ts", "src/c.ts", "d.md"]);
  });
  it("in a turn that handles a peer message: a patch to a secret file or to CI is blocked; a normal file is not", () => {
    const secret = decidePatch({ command: "*** Begin Patch\n*** Add File: .env\n+X=1\n*** End Patch" }, "Sara", "/tmp/p", turn);
    expect(secret?.permissionDecision).toBe("deny");
    const ci = decidePatch({ command: "*** Begin Patch\n*** Update File: .github/workflows/ci.yml\n*** End Patch" }, "Sara", "/tmp/p", turn);
    expect(ci?.permissionDecision).toBe("deny");
    expect(decidePatch({ command: "*** Begin Patch\n*** Update File: src/app.ts\n*** End Patch" }, "Sara", "/tmp/p", turn)).toBeNull();
    // A patch that names no file: the user must agree first.
    expect(decidePatch({ command: "garbage" }, "Sara", "/tmp/p", turn)?.permissionDecision).toBe("deny");
  });
});
