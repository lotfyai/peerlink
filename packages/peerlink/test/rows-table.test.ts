// Every row of peerlink's lists does what its words say: the row, the line that it gives, and that this line is a real
// command (SEL-004, SEL-010, SEL-042, owner finding "share mcp gives mcp start"). A row can never again say one thing
// and run another: a new row fails here until its line is in the table.
import { describe, expect, it } from "vitest";
import { COMMANDS_FOR_TEST, SLASH, complete, homeRows, namesFrom } from "../../../plugin-anywhere/hooks/complete.mjs";
import { ROWS, WORDS, knownFirstWord } from "../../../plugin-anywhere/hooks/root.mjs";
import { wantedSkills } from "../src/codex-skills.ts";

type Row = { text: string; about?: string; go?: string | null; say?: string; line?: string; all?: boolean };

/** Sara shares two sessions, Eve none, Omar is shared with me already, one chat app is connected; my own Codex session. */
const files = (chats: Array<{ id: string; name: string }>) => ({
  contacts: { contacts: [{ name: "Sara", code: "a" }, { name: "Eve", code: "e" }, { name: "Omar", code: "o" }] },
  state: { reachable: [{ code: "a", name: "payments" }, { code: "a", name: "web" }, { code: "o", name: "api" }], chat_apps: chats, held: [{ session: "me", name: "Sara", meta: { from_name: "Sara" } }] },
  endpoints: { byDir: { "/p": { id: "me", name: "shop", shares: ["o"] }, "/q#codex": { id: "cx", name: "docs" } } },
  here: "me",
});
const names = (chats: Array<{ id: string; name: string }> = [{ id: "c1", name: "claude chat" }]) => namesFrom(files(chats));

/** The line that a row gives, as register.js take() writes it: its own words after the root, or a request to the agent. */
function lineOf(before: string, start: number, r: Row): string {
  if (r.say) return `(to the agent) ${r.say}`;
  if (r.all) return "(all commands)";
  return (r.go ?? r.line ?? `${before.slice(0, start)}${r.text}`.replace(/^peerlink /, "")).trimEnd();
}
const table = (before: string, n = names()) => {
  const f = complete(before, n);
  return (f?.rows ?? []).map((r: Row): [string, string] => [r.text.trim(), lineOf(before, f!.start, r)]);
};

type Next = "runs" | "list" | "ready" | "agent" | `needs: ${string}` | "box with nothing said";
/**
 * What Enter on a row does, as register.js take() does it: the line runs; a further list opens; the line waits in the box
 * for one more value (and the row says which); a complete line waits in the box for a deliberate Enter (block, remove, a
 * line of another command); a request for the agent goes into the box.
 */
function nextOf(before: string, start: number, r: Row & { need?: string }, n = names()): Next {
  if (r.say) return "agent";
  if (r.all) return "list";
  const full = `peerlink ${r.go ?? r.line ?? `${before.slice(0, start)}${r.text}`.replace(/^peerlink /, "")}`;
  const runs = r.go ? !/\s$/.test(r.go) : !r.line && !/\s$/.test(full) && !/^peerlink (?:block|remove)\b/.test(full);
  if (runs) return r.need ? "box with nothing said" : "runs";
  if (r.line && !/\s$/.test(r.line)) return "ready";
  if (!/\s$/.test(full)) return "ready";
  if (complete(full, n)) return "list";
  return r.need ? `needs: ${r.need}` : "box with nothing said";
}
const nexts = (before: string, n = names()) => {
  const f = complete(before, n);
  return (f?.rows ?? []).map((r: Row): [string, string, Next] => [r.text.trim(), lineOf(before, f!.start, r), nextOf(before, f!.start, r, n)]);
};

describe("a row whose line needs one more value never runs: it fills the box and says what is missing", () => {
  it('the owner\'s case: "github-actions" in the list of services fills the box, runs nothing, and says to type the repository', () => {
    expect(nexts("peerlink webhook start ")).toEqual([
      ["github", "webhook start github", "runs"],
      ["github-actions", "webhook start github-actions", "needs: Type the repository: owner/name. Enter alone: the one of this folder."],
      ["stripe", "webhook start stripe", "needs: Paste the signing secret, then press Enter. Enter alone: where to find it."],
      ["gitlab", "webhook start gitlab", "needs: Paste the signing token, then press Enter. Enter alone: where to find it."],
      ["gitlab-server", "webhook start gitlab-server", "runs"],
      ["slack", "webhook start slack", "needs: Paste the signing secret, then press Enter. Enter alone: where to find it."],
      ["linear", "webhook start linear", "needs: Paste the signing secret, then press Enter. Enter alone: where to find it."],
      ["other", "webhook start other", "runs"],
    ]);
  });

  it("the list of all commands: each row runs, opens its list, or says what to type", () => {
    expect(Object.fromEntries(nexts("peerlink ").map(([t, , x]) => [t, x]))).toEqual({
      message: "list",
      reply: "list",
      share: "list",
      unshare: "list",
      inbox: "runs",
      status: "runs",
      invite: "runs",
      accept: "needs: Paste the invite link, then press Enter.",
      ask: "list",
      rename: "needs: Type the new name, then press Enter.",
      username: "needs: Type a username to choose it. Enter alone: yours.",
      email: "needs: Type the mail address, then press Enter.",
      org: "needs: Type your work mail address. Enter alone: your org.",
      mcp: "list",
      webhook: "list",
      block: "list",
      unblock: "needs: Type a name, then press Enter.",
      remove: "list",
      help: "runs",
    });
  });

  it("every row of every list and of the home screen: no row runs while it needs a value, and none leaves the box silent", () => {
    const n = names();
    const lists = ["peerlink ", ...COMMANDS_FOR_TEST.map(([w]) => `peerlink ${w.trim()} `), "peerlink webhook start ", "peerlink mcp stop "];
    const silent: string[] = [];
    for (const before of lists) for (const [t, line, x] of nexts(before, n)) if (x === "box with nothing said") silent.push(`${before}-> ${t} (${line})`);
    for (const r of homeRows(n) as Array<Row & { need?: string }>) if (nextOf("peerlink ", 0, r, n) === "box with nothing said") silent.push(`home -> ${r.text}`);
    expect(silent).toEqual([]);
    expect(nexts("peerlink message ").map(([, , x]) => x)).toEqual([...Array(4).fill("needs: Type your message, then press Enter."), "ready"]);
    expect(homeRows(n).map((r: Row) => nextOf("peerlink ", 0, r, n))).toEqual([...Array(4).fill("needs: Type your message, then press Enter."), "agent", "list", "list", "runs", "needs: Paste the invite link, then press Enter.", "list"]);
  });
});

describe("each row gives the line that its words say", () => {
  it('"share": a contact, a connected chat app, a new chat app (connect it first, as the hook\'s list), a webhook', () => {
    expect(table("peerlink share ")).toEqual([
      ["sara", "share sara"],
      ["eve", "share eve"],
      ["claude chat", "share claude chat"],
      ["another chat app", "mcp start"],
      ["a webhook", "webhook start"],
    ]);
    // No chat app connected yet: the row names it, and the line connects one (the same line as the hook's share list).
    expect(table("peerlink share ", names([]))).toEqual([
      ["sara", "share sara"],
      ["eve", "share eve"],
      ["a chat app", "mcp start"],
      ["a webhook", "webhook start"],
    ]);
    // Its about text says what happens.
    expect(complete("peerlink share a", names([]))!.rows.map((r: Row) => r.about)).toEqual(["Claude, ChatGPT: connect it, then share", "GitHub, Stripe, a script wakes this session"]);
  });

  it('"message": each shared session and my own; a contact with no session asks for access, and its row says so', () => {
    expect(table("peerlink message ")).toEqual([
      ["sara/payments:", "message sara/payments:"],
      ["sara/web:", "message sara/web:"],
      ["omar/api:", "message omar/api:"],
      ["docs:", "message docs:"],
      ["eve: ask for access", "ask eve for access"],
    ]);
  });

  it("the home screen: each row's words and its line; the one row that goes to the agent says so", () => {
    const n = names();
    const rows = homeRows(n).map((r: Row) => [r.text, lineOf("peerlink ", 0, r)]);
    expect(rows).toEqual([
      ["sara/payments", "message sara/payments:"],
      ["sara/web", "message sara/web:"],
      ["omar/api", "message omar/api:"],
      ["docs", "message docs:"],
      ["Ask the agent to read what waits", "(to the agent) read my peerlink messages"],
      ["Reply", "reply"],
      ["Share this session", "share"],
      ["Invite a person", "invite"],
      ["Accept an invite", "accept"],
      ["All commands", "(all commands)"],
    ]);
    // (7db11c29: once the states of their sessions are known, only the online ones; before, all of them, so the list is
    // never empty by mistake. My own sessions stay.)
    const states = new Map([["sara/payments", "● online"], ["sara/web", "○ closed"], ["omar/api", "○ closed"]]);
    expect((homeRows(n, states) as Row[]).filter((r) => r.go?.startsWith("message ")).map((r) => [r.text, r.about])).toEqual([
      ["sara/payments", "● online"],
      ["docs", expect.stringMatching(/^yours, /)],
    ]);
  });

  it("every row of every list gives a real command: its first word is one that peerlink knows", () => {
    const n = names();
    const lists = ["peerlink ", ...COMMANDS_FOR_TEST.map(([w]) => `peerlink ${w.trim()} `), "peerlink webhook start ", "peerlink mcp stop "];
    let seen = 0;
    for (const before of lists)
      for (const [text, line] of table(before, n)) {
        seen++;
        if (line.startsWith("(")) continue;
        expect(knownFirstWord(line.split(/\s+/)[0]!), `${before} -> ${text} -> ${line}`).toBe(true);
      }
    for (const r of homeRows(n) as Row[]) if (!r.say && !r.all) expect(knownFirstWord(lineOf("peerlink ", 0, r).split(/\s+/)[0]!), r.text).toBe(true);
    expect(seen).toBeGreaterThan(40);
  });

  it("the rows of the agents' own lists (Claude Code /peer-<word>, Codex $peerlink-<word>) are real command words", () => {
    for (const w of [...ROWS, ...Object.keys(SLASH)]) expect(WORDS, w).toContain(w);
    const skills = wantedSkills(files([]));
    for (const [name, s] of Object.entries(skills)) {
      const word = s.words?.split(/\s+/)[0] ?? name.replace(/^peerlink-?/, "");
      if (word) expect(knownFirstWord(word), name).toBe(true);
    }
    // (A contact with no session is no row to write to there.)
    expect(Object.keys(skills).filter((k) => k.includes("eve"))).toEqual([]);
  });
});
