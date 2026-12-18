// The bar, option B ("names only"; CASES.md CMD-101 to CMD-137): who can write to this session, and one thing that
// happens now, in one short line: "peer>● sara · read<link". No time, no command; a green dot is online.
// Every state of the approved table is drawn here with its exact text and its number of signs, in the terminal bar (the
// real status line script, with and without colour) and as the line under an answer in Codex and Antigravity. The
// longest lines are held: a text that grows fails here.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BAR_STATES, CODES, SESSION, writeBarState, type BarState } from "./fixtures/bar-states.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { codexState } from "../src/codex-state.ts";
import { barShort } from "../src/session-app.ts";
import { BAR_GOOD_MS, BAR_NAME, BAR_ROOM, BAR_WAIT_MS, STATUS_COLORS, barLine, barModel, barName, barParts, barText, type BarModel, type BarSender, type BarThing } from "../../../plugin/hooks/colors.mjs";

const HOOKS = path.resolve(import.meta.dirname, "../../../plugin/hooks");
const signs = (s: string) => [...s].length;
const plain = (s: string) => s.replace(/\x1b\[[0-9;:]*m/g, "");

let tmp = "";
let home = "";
let proj = "";
const before = process.env.PEERLINK_HOME;

/** The real status line script, as Claude Code runs it. `env.NO_COLOR` unset: with colours. */
function bar(env: Record<string, string | undefined> = { NO_COLOR: "1" }): Promise<string> {
  return new Promise((resolve) => {
    const all = { ...process.env, PEERLINK_HOME: home, CLAUDE_CONFIG_DIR: path.join(tmp, "no-claude"), TERM: "xterm-256color", ...env } as Record<string, string>;
    for (const k of ["NO_COLOR", "COLUMNS", "COLORFGBG"]) if (env[k] === undefined) delete all[k];
    const c = spawn(process.execPath, [path.join(HOOKS, "status-line.mjs")], { env: all });
    let o = "";
    c.stdout.on("data", (d) => (o += d));
    c.on("close", () => resolve(o.replace(/\n$/, "")));
    c.stdin.end(JSON.stringify({ workspace: { project_dir: proj } }));
  });
}

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pl-bar-")));
  home = path.join(tmp, ".peerlink");
  proj = path.join(tmp, "shop");
  await fs.mkdir(proj, { recursive: true });
  process.env.PEERLINK_HOME = home;
});
afterAll(async () => {
  if (before === undefined) delete process.env.PEERLINK_HOME;
  else process.env.PEERLINK_HOME = before;
  await fs.rm(tmp, { recursive: true, force: true });
});

const S = (...xs: Array<string | BarSender>): BarSender[] => xs.map((x) => (typeof x === "string" ? { name: x, row: null } : x));
const always = (name: string): BarSender => ({ name, row: "always" });
const me = (name: string): BarSender => ({ name, row: "me" });
const line = (senders: BarSender[], thing: BarThing | null = null, state: BarModel["state"] = "online", room = BAR_ROOM) => barText(barParts({ state, senders, thing }, room));
const YES: BarThing = { who: "sara", word: "waits for your yes", short: "your yes?", kind: "need" };

describe("the bar: every state of the table", () => {
  it("each state: the exact text and its length, in the terminal bar, with colour, and under an answer in Codex and Antigravity", async () => {
    // The table has every row of the design (26 states: the two of a task went with the tasks), and no row is there two times.
    expect(BAR_STATES.length).toBe(26);
    expect(new Set(BAR_STATES.map((s) => s.name)).size).toBe(BAR_STATES.length);
    const dark = STATUS_COLORS.dark;
    const rgb = (hex: string) => `\x1b[38;2;${Number.parseInt(hex.slice(1, 3), 16)};${Number.parseInt(hex.slice(3, 5), 16)};${Number.parseInt(hex.slice(5, 7), 16)}m`;
    for (const s of BAR_STATES) {
      const live = await writeBarState(home, proj, s);
      // 1. Claude Code's status line, no colour: the words alone tell every state.
      const text = await bar();
      expect(text, s.name).toBe(s.text);
      expect(signs(text), s.name).toBe(s.signs);
      // 2. With colour: the same words. The sign has the colour of the state; the names have the normal colour.
      const colored = await bar({});
      expect(plain(colored), s.name).toBe(s.text);
      const sign = s.text[5]!;
      // (Online and shared with nobody: the dot is gray, as its dim word. Green is only for a session somebody can write to.)
      const alone = sign === "●" && s.text.startsWith("peer>● not shared");
      expect(colored.startsWith(`peer>${rgb(alone ? dark.closed : { "●": dark.online, "○": dark.lost, "✗": dark.failed, "–": dark.closed }[sign]!)}${sign}\x1b[39m `), s.name).toBe(true);
      const thing = s.text.includes(" · ") ? s.text.slice(s.text.indexOf(" · ") + 3, -"<link".length) : null;
      if (s.thing === "amber") expect(colored, s.name).toContain(` · ${rgb(dark.lost)}${thing}\x1b[39m<link`);
      else if (s.thing === "red") expect(colored, s.name).toContain(` · ${rgb(dark.failed)}${thing}\x1b[39m<link`);
      else if (s.thing === "dim") expect(colored, s.name).toContain(` · \x1b[2m${thing}\x1b[22m<link`);
      else if (thing) expect(colored, s.name).toContain(` · ${thing}<link`);
      if (s.quiet) expect(colored, s.name).toContain(`\x1b[39m \x1b[2m${s.text.slice(7, -"<link".length)}\x1b[22m<link`);
      else expect(colored.slice(colored.indexOf("\x1b[39m ") + 6).startsWith("\x1b["), s.name).toBe(false);
      // 3. Codex and Antigravity have no bar: the same text is the last line of an answer (codexState; null: no helper runs).
      const under = await codexState(SESSION, live as never);
      expect(under, s.name).toBe(live === null ? `${s.text}\n  Messages wait until Codex starts again.` : s.text);
    }
    // The longest line of the table has 38 signs.
    expect(Math.max(...BAR_STATES.map((s) => s.signs))).toBe(38);
  }, 120_000);

  it("no time, no command, no word \"working\" or \"online\", in any state", () => {
    for (const s of BAR_STATES) {
      expect(s.text, s.name).not.toMatch(/\d+ ?(?:m|min|h|s)\b|\bago\b|\bnow\b/);
      expect(s.text, s.name).not.toMatch(/peerlink |\/peer|\$peer/);
      expect(s.text, s.name).not.toMatch(/\bworking\b|\bonline\b|shared with/);
      // Everything stands inside the mark.
      expect(s.text, s.name).toMatch(/^peer>[●○✗–] [^<>\n]+<link$/);
    }
    // A turn that runs is no state of the bar: the agent shows that it works.
    expect(barLine(barModel({ ep: { id: SESSION, shares: [CODES.sara] }, contacts: [{ name: "sara", code: CODES.sara }], live: { state: "working" } }))).toBe("peer>● sara<link");
  });

  it("off is not online: with no colour the sign and the word tell it, also for a conversation with no session", async () => {
    await writeBarState(home, proj, BAR_STATES.find((s) => s.name.endsWith("not on yet"))!);
    expect(await bar()).toBe("peer>– off<link");
    // No session for this folder at all.
    await fs.writeFile(path.join(home, "endpoints.json"), JSON.stringify({ v: 1, byDir: {} }));
    expect(await bar()).toBe("peer>– off<link");
    // The four signs are four different signs.
    expect(new Set(["online", "lost", "failed", "off"].map((state) => line([], null, state as never)[5])).size).toBe(4);
    expect(line(S("sara"), YES, "lost")).toBe("peer>○ reconnecting<link");
    expect(line(S(always("sara")), YES, "failed")).toBe("peer>✗ not connected<link");
  });

  it("the person's own status line stands in front; a light background has its own colours", async () => {
    await writeBarState(home, proj, BAR_STATES.find((s) => s.name === "you sent: read")!);
    const cfg = path.join(tmp, "claude");
    await fs.mkdir(cfg, { recursive: true });
    await fs.writeFile(path.join(cfg, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "echo my-own-line" } }));
    expect(await bar({ NO_COLOR: "1", CLAUDE_CONFIG_DIR: cfg })).toBe("my-own-line · peer>● sara · read<link");
    const light = await bar({ COLORFGBG: "0;15" });
    expect(light).toContain("peer>\x1b[38;2;15;127;61m●\x1b[39m sara · read<link");
  });
});

describe("the bar: the rules", () => {
  it("no name twice: the person of the thing is the last name that is shown, also before \"+2\"", () => {
    const read: BarThing = { who: "sara", word: "answered", kind: "good" };
    expect(line(S("ali", "sara"), read)).toBe("peer>● ali, sara · answered<link");
    expect(line(S("sara", "ali"), read)).toBe("peer>● ali, sara · answered<link");
    // The last shown name: sara is the third of four senders.
    expect(line(S("ali", "omar", "sara", "eve"), { who: "sara", word: "read", kind: "good" })).toBe("peer>● ali, sara +2 · read<link");
    expect(line(S("sara", "ali", "omar", "eve"), { who: "sara", word: "read", kind: "good" })).toBe("peer>● ali, sara +2 · read<link");
    // A person who cannot write here stands with the word.
    expect(line(S("sara"), { who: "ali", word: "read", kind: "good" })).toBe("peer>● sara · ali read<link");
    expect(line([], { who: "ali", word: "delivered", kind: "good" })).toBe("peer>● not shared · ali delivered<link");
    // A session that is not shared has no name in the list: a long name goes, and the word stays (40 signs).
    expect(line([], { who: "mohamed", word: "answered", kind: "good" })).toBe("peer>● not shared · answered<link");
    expect(line([], { who: "abcdefghijk…", word: "not delivered", kind: "wrong" })).toBe("peer>● not shared · not delivered<link");
    // Beside names, the word never stands alone when its person is not one of them (it would be read as the last name's).
    for (const room of [40, 30, 20, 0]) expect(line(S("sara", always("omar")), { who: "abcdefghijk…", word: "waits for a yes", kind: "wait" }, "online", room), String(room)).toMatch(/^peer>● (?:2 people \(1 always\) · (?:abcdefghijk… )?waits for a yes|.* · abcdefghijk… waits for a yes)<link$/);
    // Two strong rows are named: a third person's name stands with the word, and no name is there two times.
    expect(line(S(always("sara"), me("laptop"), "ali"), { who: "ali", word: "read", kind: "good" }, "online", 99)).toBe("peer>● sara always, laptop is you +1 · ali read<link");
    for (const s of BAR_STATES) for (const name of Object.keys(CODES)) expect(s.text.split(name).length - 1, `${s.name}: ${name}`).toBeLessThanOrEqual(1);
  });

  it("a strong row always has its own word, and then a sender who is asked first has \"ask first\"", () => {
    expect(line(S("sara"))).toBe("peer>● sara<link");
    expect(line(S(always("sara")))).toBe("peer>● sara always<link");
    expect(line(S(me("laptop")))).toBe("peer>● laptop is you<link");
    expect(line(S("ali", always("sara")))).toBe("peer>● ali ask first, sara always<link");
    expect(line(S(me("laptop"), "ali"), null, "online", 99)).toBe("peer>● laptop is you, ali ask first<link");
    // With more people than two names, a strong row is one of the names.
    expect(line(S("ali", "omar", "eve", always("sara")), null, "online", 99)).toBe("peer>● ali ask first, sara always +2<link");
  });

  it("the bar shows only a strong row that the helper checked (coordinator's rule): none from endpoints.json alone, none when the helper is gone", async () => {
    const ep = { id: SESSION, name: "shop", shares: [CODES.sara], rows: { [CODES.sara]: { row: "always", since: 1, key: "k".repeat(16), by: 1 } } };
    const contacts = [{ name: "sara", code: CODES.sara }];
    // The file still has the row, but the helper's check says it does not hold (an unshare, new keys, a new conversation).
    expect(barLine(barModel({ ep, contacts, state: {}, live: { state: "online" } }))).toBe("peer>● sara<link");
    expect(barLine(barModel({ ep, contacts, state: {}, live: { state: "online", rows: {} } }))).toBe("peer>● sara<link");
    // The helper's checked row: shown.
    expect(barLine(barModel({ ep, contacts, state: {}, live: { state: "online", rows: { [CODES.sara]: "always" } } }))).toBe("peer>● sara always<link");
    // No helper: no strong row.
    expect(barLine(barModel({ ep, contacts, state: {}, live: null }))).not.toContain("always");
    // A killed helper behind a live keeper: the status line drops the rows that it checked.
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-bar-rows-"));
    try {
      const dir = path.join(home, "projects", "shop");
      await writeBarState(home, dir, { id: "x", name: "always, then a killed helper", senders: ["sara:always"], text: "", signs: 0 } as BarState);
      const file = path.join(home, "run", `state-${SESSION}.json`);
      const st = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
      await fs.writeFile(file, JSON.stringify({ ...st, pid: process.pid, helper: 999_999 }));
      const out = await new Promise<string>((resolve) => {
        const c = spawn(process.execPath, [path.resolve(import.meta.dirname, "../../../plugin/hooks/status-line.mjs")], { env: { ...process.env, PEERLINK_HOME: home, NO_COLOR: "1", CLAUDE_CONFIG_DIR: home } });
        let o = "";
        c.stdout.on("data", (d) => (o += d));
        c.on("close", () => resolve(o.trim()));
        c.stdin.end(JSON.stringify({ session_id: "c", cwd: dir, workspace: { project_dir: dir, current_dir: dir } }));
      });
      expect(out).toContain("sara");
      expect(out).not.toContain("always");
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it("long names: a name of 20 signs is cut at 12", () => {
    expect([BAR_NAME, signs(barName("abcdefghijklmnopqrst"))]).toEqual([12, 12]);
    expect(barName("abcdefghijklmnopqrst")).toBe("abcdefghijk…");
    expect(barName("abcdefghijkl")).toBe("abcdefghijkl");
    // (Signs, not bytes: an Arabic name and a name with a flag.)
    expect(signs(barName("عبدالرحمن-المهندس-الكبير"))).toBe(12);
    // A name cannot break the mark or add a line.
    expect(barName("sa<link\nra>")).toBe("sa link ra");
    const long = barModel({ ep: { id: SESSION, shares: ["pl-LONG-LONG"] }, contacts: [{ name: "abcdefghijklmnopqrst", code: "pl-LONG-LONG" }], live: { state: "online" } });
    expect(barLine(long)).toBe("peer>● abcdefghijk…<link");
  });

  it("the worst case: five senders with long names, two strong rows, and a thing that needs the person, in 43 signs", () => {
    const L = (i: number) => barName(`${"abcdefghijklmnopqrst".slice(i)}${"abcdefghijklmnopqrst".slice(0, i)}`);
    const five = S(L(0), L(1), L(2), always(L(3)), always(L(4)));
    const need: BarThing = { who: L(0), word: "waits for your yes", short: "your yes?", kind: "need" };
    expect(line(five, need)).toBe("peer>● 5 people (2 always) · your yes?<link");
    expect(signs(line(five, need))).toBe(43);
    // The order in which parts go, one step at a time (the room gets smaller).
    const four = S("sara", "ali", "omar", always("eve"));
    const good: BarThing = { who: "ali", word: "answered", kind: "good" };
    expect(line(four, good, "online", 99)).toBe("peer>● eve always, ali ask first +2 · answered<link");
    expect(line(four, good, "online", 45)).toBe("peer>● eve always, ali ask first +2<link");
    expect(line(four, good, "online", 35)).toBe("peer>● 4 people (1 always)<link");
    const yes: BarThing = { who: "ali", word: "waits for your yes", short: "your yes?", kind: "need" };
    expect(line(four, yes, "online", 99)).toBe("peer>● eve always, ali ask first +2 · waits for your yes<link");
    expect(line(four, yes, "online", 56)).toBe("peer>● 4 people (1 always) · ali waits for your yes<link");
    expect(line(four, yes, "online", 45)).toBe("peer>● 4 people (1 always) · your yes?<link");
    // The short forms of the three things that need the person.
    expect(line(four, { who: "zoe", word: "asks", kind: "need" }, "online", 40)).toBe("peer>● 4 people (1 always) · zoe asks<link");
    // A person who can write here already and asks for another session: the name stands one time.
    expect(line(S("sara", "ali"), { who: "sara", word: "asks", kind: "need" })).toBe("peer>● ali, sara · asks<link");
    expect(line(four, { who: null, word: "new: claude chat", short: "new chat app", kind: "need" }, "online", 44)).toBe("peer>● 4 people (1 always) · new chat app<link");
    // One long name and a need: 41 signs with "1 person", so the need takes its short form.
    expect(line(S(L(0)), need)).toBe("peer>● 1 person · your yes?<link");
  });

  it("a strong row stays, and what needs the person stays: over every mix of senders, names and things, at every width", () => {
    const names = ["sara", "ali", "abcdefghijk…", "omar-the-2nd", "eve", "laptop", "bob", "kim", "lee"];
    const things: Array<BarThing | null> = [
      null,
      { who: "sara", word: "waits for your yes", short: "your yes?", kind: "need" },
      { who: "abcdefghijk…", word: "waits for your yes", short: "your yes?", kind: "need" },
      { who: "zoe-not-here", word: "asks", kind: "need" },
      { who: null, word: "new: claude chat", short: "new chat app", kind: "need" },
      { who: "sara", word: "not delivered", kind: "wrong" },
      { who: "zoe-not-here", word: "waits for a yes", kind: "wait" },
      { who: "sara", word: "answer sent", kind: "good" },
      { who: null, word: "update ready", kind: "quiet" },
    ];
    let longest = { text: "", n: 0 };
    let longestOfDesign = { text: "", n: 0 };
    let lines = 0;
    for (let n = 0; n <= names.length; n++)
      for (let a = 0; a <= Math.min(n, 4); a++)
        for (let m = 0; m <= Math.min(n - a, 3); m++) {
          // The strong rows stand at the end of the shares (the hardest place for a list that shows two names).
          const senders = names.slice(0, n).map((name, i): BarSender => ({ name, row: i >= n - a ? "always" : i >= n - a - m ? "me" : null }));
          for (const thing of things)
            for (const room of [BAR_ROOM, 30, 20, 0]) {
              const text = line(senders, thing, "online", room);
              lines++;
              const why = `${n} senders, ${a} always, ${m} is you, ${thing?.word ?? "nothing"}, room ${room}: ${text}`;
              expect(text, why).toMatch(/^peer>● [^<>\n]+<link$/);
              // Every strong row is named with its word, or counted.
              const count = (word: string, k: number) => (text.includes(`${k} ${word}`) ? k : names.slice(0, n).filter((x) => text.includes(`${x} ${word}`)).length);
              expect(count("always", a), why).toBe(a);
              expect(count("is you", m), why).toBe(m);
              // What needs the person is there, in its long or its short form.
              const literal = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              if (thing?.kind === "need") expect(text, why).toMatch(new RegExp(` · (?:\\S+ )?(?:${literal(thing.word)}|${literal(thing.short ?? `${thing.who} ${thing.word}`)})<link$`));
              // No name two times.
              for (const x of [...names, "zoe-not-here"]) expect(text.split(x).length - 1, why).toBeLessThanOrEqual(1);
              // What waits or went wrong is there too (with no name, when there is no room for it).
              if (thing?.kind === "wrong" || thing?.kind === "wait") expect(text, why).toContain(thing.word);
              if (room === BAR_ROOM && signs(text) > longest.n) longest = { text, n: signs(text) };
              if (room === BAR_ROOM && m === 0 && thing?.word !== "asks" && signs(text) > longestOfDesign.n) longestOfDesign = { text, n: signs(text) };
            }
        }
    expect(lines).toBeGreaterThan(3000);
    // THE LONGEST LINES, in the 40 signs that the bar aims at. A text that grows makes these numbers grow, and this test fails.
    // With one kind of strong row: 49 signs (the names are a number, a strong row is counted, and a message of this
    // session waits for the other person's yes). The design's own worst case, five people with two strong rows and
    // "your yes?", has 43 (the test above). The longest line of all has both kinds of strong row counted, and a person
    // with a name of 12 signs who asks for a session.
    expect(longestOfDesign).toEqual({ text: "peer>● 1 person (1 always) · waits for a yes<link", n: 49 });
    expect(longest).toEqual({ text: "peer>● 3 people (1 always, 1 is you) · zoe-not-here asks<link", n: 61 });
  });

  it("which thing: what needs the person wins, then what went wrong, then the newest good thing", () => {
    const now = Date.now();
    const contacts = Object.entries(CODES).map(([name, code]) => ({ name, code }));
    const ep = { id: SESSION, shares: [CODES.sara] };
    const out = (id: string, to: keyof typeof CODES, state: string, minutes: number, more: Record<string, unknown> = {}) => ({ id, to: CODES[to], name: to, from: SESSION, own: true, sent_at: now - minutes * 60_000, timeline: [{ state, at: now - minutes * 60_000 }], ...more });
    const model = (state: Record<string, unknown>, live: Record<string, unknown> = { state: "online" }, door: unknown = null) => barLine(barModel({ ep, contacts, state, live: live as never, door, now }), { room: 99 });
    const read = out("m2", "sara", "done", 2);
    // A message waits for a yes, a person asks, and an old message was read.
    const asks = { requests_in: [{ from: CODES.ali, name: "ali", state: "pending" }] };
    expect(model({ outgoing: [read], ...asks }, { state: "online", waits: { who: "sara" } })).toBe("peer>● sara · waits for your yes<link");
    expect(model({ outgoing: [read], ...asks })).toBe("peer>● sara · ali asks<link");
    const door = { apps: { a: { name: "claude chat", at: now - 60_000 } } };
    expect(model({ outgoing: [read], ...asks }, { state: "online" }, door)).toBe("peer>● sara, claude chat · ali asks<link");
    expect(model({ outgoing: [read] }, { state: "online" }, door)).toBe("peer>● sara · new: claude chat<link");
    // A request of a blocked person, or a quiet one, is nothing to answer.
    expect(model({ outgoing: [read], requests_in: [{ from: CODES.ali, name: "ali", state: "pending", quiet: true }] })).toBe("peer>● sara · read<link");
    const inbox = (minutes: number) => ({ sessions: { [SESSION]: { inbox: { i1: { from: CODES.sara, received_at: now - minutes * 60_000 } } } } });
    // What went wrong (a message that was not delivered 30 minutes ago) comes before the newest good thing.
    expect(model({ outgoing: [out("m1", "ali", "failed", 30)], ...inbox(1) })).toBe("peer>● sara · ali not delivered<link");
    // A message to a closed session that its background service took: "opening" until a run says more; "not known if read"
    // when that service stopped with it in its memory (WAKE-006).
    expect(model({ outgoing: [out("w1", "sara", "delivered", 1, { via_wake: true })] })).toBe("peer>● sara · opening<link");
    expect(model({ outgoing: [{ ...out("w2", "sara", "delivered", 1, { via_wake: true }), timeline: [{ state: "delivered", at: now - 60_000, note: "It is not known if sara read it." }] }] })).toBe("peer>● sara · not known if read<link");
    expect(model({ outgoing: [out("w3", "sara", "started", 1, { via_wake: true })] })).toBe("peer>● sara · read<link");
    // A record of an earlier version with the mark of a task is a message like every other one: no word of a task is left.
    expect(model({ outgoing: [out("t1", "sara", "started", 2, { task: true })] })).toBe("peer>● sara · read<link");
    expect(model({ outgoing: [read, out("t2", "sara", "done", 1, { task: true, result: { at: now - 60_000 } })] })).toBe("peer>● sara · read<link");
    // The newest of the good things: a message that came after the read one.
    expect(model({ outgoing: [read], ...inbox(1) })).toBe("peer>● sara · wrote<link");
    expect(model({ outgoing: [out("m2", "sara", "done", 1)], ...inbox(5) })).toBe("peer>● sara · read<link");
    // One thing only, the newest: a notice that is newer than the last message wins (its short form); an older one gives way.
    const notice = (minutes: number) => ({ state: "online", notice: { text: "ali accepted your invite", at: now - minutes * 60_000, who: "ali", short: "accepted" } });
    expect(model({ outgoing: [out("m2", "sara", "done", 5)] }, notice(2))).toBe("peer>● sara · ali accepted<link");
    expect(model({ outgoing: [out("m2", "sara", "done", 1)] }, notice(2))).toBe("peer>● sara · read<link");
    // Only this session's own messages: another session of the same person has its own bar.
    expect(model({ outgoing: [{ ...read, from: "e-other" }] })).toBe("peer>● sara<link");
    // An update is said only when nothing else is to say.
    expect(model({ outgoing: [read] }, { state: "online", update: true })).toBe("peer>● sara · read<link");
    expect(model({}, { state: "online", update: true })).toBe("peer>● sara · update ready<link");
    // A message from a person who is blocked now is no thing.
    expect(barLine(barModel({ ep, contacts: [{ name: "sara", code: CODES.sara, blocked: true }], state: inbox(1), live: { state: "online" }, now }))).toBe("peer>● not shared<link");
  });

  it("the dot is green only when somebody can write here: online and not shared has a gray dot", () => {
    const dark = STATUS_COLORS.dark;
    const code = (hex: string) => `38;2;${parseInt(hex.slice(1, 3), 16)};${parseInt(hex.slice(3, 5), 16)};${parseInt(hex.slice(5, 7), 16)}`;
    const shared = barLine(barModel({ ep: { id: SESSION, shares: [CODES.sara] }, contacts: [{ name: "sara", code: CODES.sara }], state: {}, live: { state: "online" } }), { palette: dark });
    const alone = barLine(barModel({ ep: { id: SESSION, shares: [] }, contacts: [], state: {}, live: { state: "online" } }), { palette: dark });
    expect(shared.replace(/\x1b\[[0-9;]*m/g, "")).toBe("peer>● sara<link");
    expect(alone.replace(/\x1b\[[0-9;]*m/g, "")).toBe("peer>● not shared<link");
    // The colour right before the dot.
    const before = (line: string) => /\x1b\[([0-9;]+)m●/.exec(line)?.[1];
    expect(before(shared)).toBe(code(dark.online));
    expect(before(alone)).toBe(code(dark.closed));
  });

  it("a good thing stays 10 minutes; what waits or went wrong stays an hour at most; a need stays until it is answered", () => {
    expect([BAR_GOOD_MS, BAR_WAIT_MS]).toEqual([600_000, 3_600_000]);
    const now = Date.now();
    const contacts = [{ name: "sara", code: CODES.sara }];
    const ep = { id: SESSION, shares: [CODES.sara] };
    const at = (state: string, minutes: number, note?: string) => barLine(barModel({ ep, contacts, live: { state: "online" }, now, state: { outgoing: [{ id: "m", to: CODES.sara, name: "sara", from: SESSION, own: true, sent_at: now - minutes * 60_000, timeline: [{ state, at: now - minutes * 60_000, ...(note ? { note } : {}) }] }] } }));
    expect([at("done", 9), at("done", 11)]).toEqual(["peer>● sara · read<link", "peer>● sara<link"]);
    expect([at("replied", 9), at("replied", 11)]).toEqual(["peer>● sara · answered<link", "peer>● sara<link"]);
    expect([at("failed", 59), at("failed", 61)]).toEqual(["peer>● sara · not delivered<link", "peer>● sara<link"]);
    expect([at("waiting_open", 59), at("waiting_open", 61)]).toEqual(["peer>● sara · waits<link", "peer>● sara<link"]);
    expect([at("queued", 59, "waits for sara's yes"), at("queued", 61, "waits for sara's yes")]).toEqual(["peer>● sara · waits for a yes<link", "peer>● sara<link"]);
    expect(at("refused", 5, "that session is not shared with you")).toBe("peer>● sara · not delivered<link");
    // (A message that asked first: the rows code's reason, not a failure of the way.)
    expect(at("refused", 5, "that session ended before a yes")).toBe("peer>● sara · session ended<link");
    expect(at("sent", 1)).toBe("peer>● sara · sent<link");
    // A request that is two days old still waits for its answer.
    expect(barLine(barModel({ ep, contacts: [...contacts, { name: "ali", code: CODES.ali }], live: { state: "online" }, now, state: { requests_in: [{ from: CODES.ali, name: "ali", state: "pending", at: now - 2 * 86_400_000 }] } }))).toBe("peer>● sara · ali asks<link");
    // A chat app is "new" for 10 minutes; then it is one of the senders.
    const door = (minutes: number) => ({ apps: { a: { name: "claude chat", at: now - minutes * 60_000 } }, row: "me" });
    expect(barLine(barModel({ ep, contacts, live: { state: "online" }, now, door: door(9) }))).toBe("peer>● sara · new: claude chat<link");
    expect(barLine(barModel({ ep, contacts, live: { state: "online" }, now, door: door(11) }), { room: 99 })).toBe("peer>● sara ask first, claude chat is you<link");
    // (46 signs: in the 40 signs of the bar the two names become a number, and the strong row is counted.)
    expect(barLine(barModel({ ep, contacts, live: { state: "online" }, now, door: door(11) }))).toBe("peer>● 2 people (1 is you)<link");
  });

  it("the chat apps come from one connector for the account: those shared with this session stand in the list with their rows; a new one that is not shared yet is the amber thing (chatDoor)", async () => {
    const { chatDoor } = await import("../../../plugin/hooks/colors.mjs");
    const now = Date.now();
    const state = { chat_apps: [{ id: "a1", name: "claude chat", at: now - 30 * 60_000 }, { id: "a2", name: "chatgpt chat", at: now - 2 * 60_000 }] };
    // Shared with this session: a1 with "It's me"; a2 is new and not shared here.
    const ep = { id: "e1", shares: [], chats: ["a1"], rows: { "mcp:a1": { row: "me" } } };
    // (The row of an app comes from the helper's checked rows, live.rows: chatDoor names the apps only.)
    expect(chatDoor(ep, state, now)).toEqual({ apps: { a1: { id: "a1", name: "claude chat", at: now - 30 * 60_000 } }, fresh: { name: "chatgpt chat", at: now - 2 * 60_000 } });
    expect(barLine(barModel({ ep, contacts: [], state, live: { state: "online", rows: { "mcp:a1": "me" } }, door: chatDoor(ep, state, now), now }), { room: 99 })).toBe("peer>● claude chat is you · new: chatgpt chat<link");
    // Once the person shared this session with the new app too, it stands in the list with its row, and nothing is amber.
    const both = { ...ep, chats: ["a1", "a2"], rows: { ...ep.rows, "mcp:a2": { row: "always" } } };
    expect(chatDoor(both, state, now).fresh).toBeNull();
    expect(barLine(barModel({ ep: both, contacts: [], state, live: { state: "online", rows: { "mcp:a1": "me", "mcp:a2": "always" } }, door: chatDoor(both, state, now), now }), { room: 99 })).toBe("peer>● claude chat is you, chatgpt chat always<link");
    // No app connected: nothing.
    expect(chatDoor({ id: "e1", shares: [] }, {}, now)).toEqual({ apps: {}, fresh: null });
  });

  it("notices: the bar holds a short form of at most three words, or nothing; the whole line is for the session", () => {
    expect(barShort("sara accepted your invite")).toEqual({ who: "sara", short: "accepted" });
    expect(barShort('sara accepted your invite (it is "sara-2" now)')).toEqual({ who: "sara", short: "accepted" });
    for (const text of ["an event of the webhook \"ci\" was dropped: this computer does not know that webhook. To see yours: peerlink webhook list", "sara wrote, and waits for your yes. To read it: peerlink inbox", "ali: asked first again"]) expect(barShort(text), text).toEqual({});
    const now = Date.now();
    const ep = { id: SESSION, shares: [CODES.ali] };
    const contacts = [{ name: "ali", code: CODES.ali }, { name: "sara", code: CODES.sara }];
    const withNotice = (notice: Record<string, unknown>) => barLine(barModel({ ep, contacts, now, live: { state: "online", notice: notice as never } }));
    expect(withNotice({ text: "sara accepted your invite", at: now - 60_000, who: "sara", short: "accepted" })).toBe("peer>● ali · sara accepted<link");
    expect(withNotice({ text: "ali accepted your invite", at: now - 60_000, who: "ali", short: "accepted" })).toBe("peer>● ali · accepted<link");
    // A long notice with no short form: not in the bar. After 10 minutes: gone.
    expect(withNotice({ text: "an event of the webhook \"ci\" was dropped: this computer does not know that webhook. To see yours: peerlink webhook list", at: now - 60_000 })).toBe("peer>● ali<link");
    expect(withNotice({ text: "sara accepted your invite", at: now - 11 * 60_000, who: "sara", short: "accepted" })).toBe("peer>● ali<link");
    // A short form is never more than three words, and cannot break the mark.
    expect(withNotice({ text: "x", at: now, short: "one two three four five <link" })).toBe("peer>● ali · one two three<link");
  });

  it("a narrow window: the same order of cuts, down to the last form", async () => {
    const s: BarState = { id: "x", name: "narrow", senders: ["sara", "ali", "omar"], state: BAR_STATES.find((x) => x.name === "you sent: answered")!.state!, text: "", signs: 0 };
    await writeBarState(home, proj, s);
    const at = (columns: string) => bar({ NO_COLOR: "1", COLUMNS: columns });
    expect([await at("100"), await at("30"), await at("24"), await at("20"), await at("5")]).toEqual(["peer>● ali, sara +1 · answered<link", "peer>● ali, sara +1<link", "peer>● ali, sara +1<link", "peer>● 3 people<link", "peer>● 3 people<link"]);
    // A wide window never gives peerlink's part more than its 40 signs.
    const wide: BarState = { id: "x", name: "wide", senders: ["sara", "ali:always", "omar", "eve"], live: { state: "online", waits: { who: "omar" } }, text: "", signs: 0 };
    await writeBarState(home, proj, wide);
    expect(await at("200")).toBe("peer>● 4 people (1 always) · your yes?<link");
  });
});

describe("the bar: what the real helper says", () => {
  // Two people with real helpers and a relay of the test. omar's session "shop" is in a project folder.
  let relay: LocalRelay;
  const homes: string[] = [];
  const peers: Peer[] = [];
  let omarHome = "";
  let shop: Peer;
  let sara: Peer;
  const person = async (label: string, name: string, project: string): Promise<{ home: string; p: Peer }> => {
    const h = await newHome(label);
    homes.push(h);
    initIdentity(h, relay.url, name);
    const dir = path.join(h, "projects", project);
    await fs.mkdir(dir, { recursive: true });
    const p = await startPeer(h, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
    peers.push(p);
    return { home: h, p };
  };
  const tool = (p: Peer, args: string) => p.call("command", { args });
  const types = async (p: Peer, args: string): Promise<string> => String(((await p.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string }).say);
  const until = async <T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> => {
    for (const end = Date.now() + ms; ; ) {
      const v = await fn();
      if (ok(v)) return v;
      if (Date.now() > end) throw new Error(`not in ${ms} ms: ${JSON.stringify(v)}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  };
  /** omar's bar, as Claude Code draws it for the conversation of "shop". */
  const shopBar = () =>
    new Promise<string>((resolve) => {
      const dir = path.join(omarHome, "projects", "shop");
      const c = spawn(process.execPath, [path.join(HOOKS, "status-line.mjs")], { env: { ...process.env, PEERLINK_HOME: omarHome, CLAUDE_CONFIG_DIR: path.join(omarHome, "no-claude"), NO_COLOR: "1", CLAUDE_PID: "" } });
      let o = "";
      c.stdout.on("data", (d) => (o += d));
      c.on("close", () => resolve(o.replace(/\n$/, "")));
      c.stdin.end(JSON.stringify({ session_id: shop.conv, cwd: dir, workspace: { project_dir: dir } }));
    });

  beforeAll(async () => {
    relay = await startRelay();
    const o = await person("bar-omar", "omar", "shop");
    const s = await person("bar-sara", "sara", "payments");
    [omarHome, shop, sara] = [o.home, o.p, s.p];
    const link = String((await tool(shop, "invite")).data.link);
    expect((await tool(sara, `accept ${link}`)).data.say).toContain("Connected with omar");
    await until(() => tool(shop, "status all"), (r) => /Contacts: +sara/.test(String(r.data.say)));
    for (const p of [shop, sara]) await p.signal({ event: "Stop" });
  }, 120_000);
  afterAll(async () => {
    for (const p of peers) await p.close().catch(() => {});
    await relay?.dispose();
    for (const h of homes) await fs.rm(h, { recursive: true, force: true });
  });

  it("from the first second: not shared, then the name of the person; a message that waits for a yes stays until the person answers", async () => {
    // The helper writes its state at its start: the bar never says "off" for a session that runs.
    expect(await shopBar()).toMatch(/^peer>● not shared(?: · sara accepted)?<link$/);
    expect(await types(shop, "share with sara ask first")).toContain("sara can write to this session");
    await until(shopBar, (b) => /^peer>● sara(?: · accepted)?<link$/.test(b));
    // sara writes: omar is asked first. The bar says it in amber words, with no text of the message and no command.
    sara.userTurns = true;
    expect(String((await tool(sara, "message omar: please run the tests")).data.say)).toMatch(/^✓ /);
    await until(shopBar, (b) => b === "peer>● sara · waits for your yes<link");
    const ends = JSON.parse(await fs.readFile(path.join(omarHome, "endpoints.json"), "utf8")) as { byDir: Record<string, { id: string; name: string }> };
    const id = Object.values(ends.byDir).find((e) => e.name === "shop")!.id;
    const live = JSON.parse(await fs.readFile(path.join(omarHome, "run", `state-${id}.json`), "utf8"));
    expect(live.waits).toEqual({ who: "sara", more: 0 });
    // The text of the message is in no file: only the name of its sender.
    expect(JSON.stringify(live)).not.toContain("run the tests");
    // "peerlink status" has what the bar only names: who waits, and what to type.
    const status = String((await tool(shop, "status")).data.say);
    expect(status).toMatch(/Waits for your yes: +sara\n/);
    expect(status).toMatch(/\n {2}To read it and say yes or no: peerlink inbox/);
    // The person says no: the need is gone from the bar (the helper writes its state every 2 seconds).
    // (A no counts only for a message whose whole text the person saw: the first line shows it.)
    expect(await types(shop, "inbox")).toMatch(/^sara wrote to "shop" \(#[0-9A-Z]{8}\)\n\n {2}│ please run the tests\n/);
    expect(await types(shop, "no")).toMatch(/^✓ You said no to sara/);
    await until(shopBar, (b) => !b.includes("waits for your yes"));
    expect(await shopBar()).toMatch(/^peer>● sara(?: · (?:wrote|accepted))?<link$/);
    // The helper ends: peerlink does not run in this conversation.
    await shop.close();
    await until(shopBar, (b) => b === "peer>– off<link");
  }, 90_000);

  it("Codex and Antigravity have no bar: the same text is the last line of an answer; an answer with the line of the session itself has no second line", async () => {
    for (const agent of ["codex", "antigravity"]) {
      const h = await newHome(`bar-${agent}`);
      homes.push(h);
      initIdentity(h, relay.url, "ali");
      const dir = path.join(h, "projects", "api");
      await fs.mkdir(dir, { recursive: true });
      const p = await startPeer(h, "", { PEERLINK_AGENT: agent, PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
      peers.push(p);
      await p.signal({ event: "SessionStart", session_id: "thread-1" });
      const types = async (args: string) => String(((await p.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string }).say);
      // An answer: its own lines, an empty line, then the line of the bar. No time, no session name, no "online".
      const invite = await types("invite");
      expect(invite, agent).toMatch(/\n\npeer>● not shared<link$/);
      expect(invite.split("\n").filter((l) => l.startsWith("peer>")), agent).toEqual(["peer>● not shared<link"]);
      // "status" starts with the line of the session itself (its name, its state, who can write): no second line.
      const status = await types("peerlink status");
      expect(status, agent).toMatch(/^api(?:-\w+)? {3}● online {3}shared with nobody\n/);
      expect(status, agent).not.toContain("peer>");
      // A question stays the last line (the person answers it).
      const help = await types("peerlink help");
      expect(help.split("\n").at(-1), agent).toBe("peer>● not shared<link");
      await p.close();
    }
  }, 90_000);
});
