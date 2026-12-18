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

describe("each row gives the line that its words say", () => {
  it('"share": a contact, a connected chat app, a new chat app (connect and share), a service', () => {
    expect(table("peerlink share ")).toEqual([
      ["sara", "share sara"],
      ["eve", "share eve"],
      ["claude chat", "share claude chat"],
      ["another chat app", "mcp start ask first"],
      ["a service", "webhook start"],
    ]);
    // No chat app connected yet: the row names it, and the line both connects and shares.
    expect(table("peerlink share ", names([]))).toEqual([
      ["sara", "share sara"],
      ["eve", "share eve"],
      ["a chat app", "mcp start ask first"],
      ["a service", "webhook start"],
    ]);
    // Its about text says what happens.
    expect(complete("peerlink share a", names([]))!.rows.map((r: Row) => r.about)).toEqual(["Claude, ChatGPT: connect it, then it can write here (Ask first)", "GitHub, Stripe, a script: a webhook wakes this session"]);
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
  });

  it("every row of every list gives a real command: its first word is one that peerlink knows", () => {
    const n = names();
    const lists = ["peerlink ", ...COMMANDS_FOR_TEST.map(([w]) => `peerlink ${w.trim()} `), "peerlink webhook start ", "peerlink mcp stop ", "peerlink files on "];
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
