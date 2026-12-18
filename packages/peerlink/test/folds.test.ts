// The folds of the command words (part d, DESIGN-commands 5.1 to 5.4): each screen and rule through the real prompt hook
// (plugin/hooks/signal.mjs, as Claude Code runs it with no mod: the lines to type keep the plain word "peerlink").
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer, shareBoth } from "./fixtures/peer.ts";
import { report } from "../src/say.ts";

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];
/** The project folder of each session. */
const dirs = new Map<Peer, string>();

async function session(label: string, display: string, project: string): Promise<Peer> {
  const home = await newHome(label);
  homes.push(home);
  initIdentity(home, relay.url, display);
  return windowOf(home, project);
}
/** A session (a window of its own) of the person of this home, in this project. */
async function windowOf(home: string, project: string): Promise<Peer> {
  const dir = path.join(`${home}-projects`, project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir }, { cwd: dir });
  peers.push(p);
  dirs.set(p, dir);
  return p;
}
const cmd = (p: Peer, args: string) => p.call("command", { args });
const MISTAKES = /does not know|is not a contact|undefined|\[object/;

/** A line that the person types, through the real hook. null: it went to the model. (Notices after it are left out.) */
async function typed(p: Peer, prompt: string): Promise<string | null> {
  await p.signal({ event: "Stop" });
  const out = await new Promise<string>((res) => {
    const env = { ...process.env, PEERLINK_HOME: p.home, PEERLINK_TEST_CLAUDE_ARGS: "", CLAUDE_PID: String(process.pid) };
    const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "UserPromptSubmit"], { env, cwd: dirs.get(p), stdio: ["pipe", "pipe", "ignore"] });
    let o = "";
    child.stdout.on("data", (d) => (o += d));
    child.stdin.end(JSON.stringify({ session_id: p.conv, hook_event_name: "UserPromptSubmit", prompt }));
    child.on("exit", () => res(o));
  });
  if (!out.trim()) return null;
  const o = JSON.parse(out) as { stopReason?: string; systemMessage?: string; reason?: string };
  return (o.stopReason ?? o.reason ?? o.systemMessage ?? null)?.replace(/(?:\npeerlink: [^\n]*)+$/, "") ?? null;
}
/** The same line, as the hook hands it to one helper (a second window of the same person: the hook finds the newest). */
const typedTo = async (p: Peer, args: string): Promise<string> => String(((await p.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string } | null)?.say);
/** The number of the row that names `what` in a numbered list. */
const rowOf = (screen: string | null, what: string): number => {
  const m = new RegExp(`^ +(\\d+) {2}${what.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`, "m").exec(String(screen));
  if (!m) throw new Error(`no row "${what}" in:\n${screen}`);
  return Number(m[1]);
};
const got = (p: Peer, text: string) => p.waitEvent((e) => e.content === text, 10_000);

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v).slice(0, 600)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
let ali: Peer, sara: Peer, eve: Peer;

beforeAll(async () => {
  relay = await startRelay();
  ali = await session("fdali", "Ali", "ali-app");
  sara = await session("fdsara", "Sara", "payments");
  eve = await session("fdeve", "Eve", "notes");
  for (const [other, name] of [[sara, "sara"], [eve, "eve"]] as const) {
    const inv = await cmd(ali, `invite ${name}`);
    expect((await cmd(other, `accept ${String(inv.data.link)}`)).isError).toBe(false);
    await shareBoth(ali, name, other, "ali");
  }
  for (const p of [ali, sara, eve]) await p.signal({ event: "Stop" });
}, 180_000);

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("message: the rules inside a line (DESIGN-commands 5.4)", () => {
  it("CMD-040, 093: with no words the rows; a name alone asks what to write", async () => {
    const list = await typed(ali, "/peer message");
    expect(list).toMatch(/^Who gets the message\?\n\n/);
    expect(list).toMatch(/^ +\d {2}sara\/payments$/m);
    expect(list).toMatch(/^ +\d {2}eve\/notes$/m);
    expect(list).toMatch(/\n\n {2}Type its number: peerlink 1: <text>$/);
    expect(await typed(ali, "/peer message sara")).toBe("What do you want to write to Sara?\n\n  To write it: peerlink message sara: <text>");
    for (const s of [list, await typed(ali, "/peer message sara")]) expect(s).not.toMatch(MISTAKES);
  });

  it("CMD-042, 041, 045: a text with nobody before it is kept, and the number sends it; then a text goes to the last one", async () => {
    const rows = await typed(ali, "/peer message hi there, the build is green");
    expect(rows).toMatch(/^Who gets "hi there, the build is green"\?\n\n/);
    expect(rows).toMatch(/\n\n {2}Type its number: peerlink 2$/);
    expect(rows).not.toMatch(MISTAKES);
    expect(await typed(ali, `/peer ${rowOf(rows, "sara/payments")}`)).toMatch(/^✓ Sent to sara\/payments/);
    await got(sara, "hi there, the build is green");
    expect(await typed(ali, "/peer message thanks for the page")).toMatch(/^✓ Sent to sara\/payments/);
    await got(sara, "thanks for the page");
    expect(await typed(ali, "/peer msg eve: the short word")).toMatch(/^✓ Sent to eve\/notes/);
    await got(eve, "the short word");
    // (The name in that line is the last one now.)
    expect(await typed(ali, "/peer message sara/payments: back to you")).toMatch(/^✓ Sent to sara\/payments/);
    await got(sara, "back to you");
  });

  it("CMD-091: a link's colon is in the text; words before a colon that name nobody are text, never a mistake", async () => {
    expect(await typed(ali, "/peer message https://example.com/x")).toMatch(/^✓ Sent to sara\/payments/);
    await got(sara, "https://example.com/x");
    expect(await typed(ali, "/peer message the build is green: pushed to main")).toMatch(/^✓ Sent to sara\/payments/);
    await got(sara, "the build is green: pushed to main");
    // One or two words can be a name that is no contact ("omar: the keys"): the rows, with the last one first.
    const rows = await typed(ali, "/peer message done: pushed to main");
    // (Its rows send: "Not now" comes first and does nothing.)
    expect(rows).toMatch(/^Who gets "done: pushed to main"\?\n\n {2}No contact is named "done"\.\n\n {4}1 {2}Not now\n {4}2 {2}sara\/payments {3}\(the last one\)\n/);
    expect(rows).not.toMatch(MISTAKES);
    expect(await typed(ali, "/peer 2")).toMatch(/^✓ Sent to sara\/payments/);
    await got(sara, "done: pushed to main");
  });

  it("CMD-043: a name as the first word and no colon: never a guess, one row for each reading", async () => {
    const rows = await typed(ali, "/peer message eve said the tests fail");
    expect(rows).toBe('Who gets it?\n\n    1  Not now\n    2  sara/payments: "eve said the tests fail"\n    3  eve/notes: "said the tests fail"\n\n  Type its number: peerlink 2');
    expect(await typed(ali, "/peer 3")).toMatch(/^✓ Sent to eve\/notes/);
    await got(eve, "said the tests fail");
  });

  it("CMD-096: after 8 hours with no message to the last one, peerlink asks one time, with that one as row 1", async () => {
    // (The last message to eve/notes was 9 hours ago.)
    const file = path.join(ali.home, "endpoints.json");
    const f = JSON.parse(await fs.readFile(file, "utf8")) as { byDir: Record<string, { last_to?: { at?: number } }> };
    for (const e of Object.values(f.byDir)) if (e.last_to) e.last_to.at = Date.now() - 9 * 3_600_000;
    await fs.writeFile(file, JSON.stringify(f));
    const rows = await typed(ali, "/peer message are you there?");
    expect(rows).toMatch(/^Who gets "are you there\?"\?\n\n {4}1 {2}Not now\n {4}2 {2}eve\/notes {3}\(the last one\)\n/);
    expect(await typed(ali, "/peer 2")).toMatch(/^✓ Sent to eve\/notes/);
    await got(eve, "are you there?");
    // One time: the next text goes there at once.
    expect(await typed(ali, "/peer message one more")).toMatch(/^✓ Sent to eve\/notes/);
    await got(eve, "one more");
  });

  it("CMD-044: a name as the first word, no colon, nobody before: the name's row first, then the others with the whole text", async () => {
    const win = await windowOf(ali.home, "second");
    const rows = await typedTo(win, "message sara hi");
    // (Then this person's other sessions, with the whole text too.)
    expect(rows).toMatch(/^Who gets it\?\n\n {4}1 {2}Not now\n {4}2 {2}sara\/payments: "hi"\n {4}3 {2}eve\/notes: "sara hi"\n[\s\S]*\n\n {2}Type its number: peerlink 2$/);
    expect(await typedTo(win, "2")).toMatch(/^✓ Sent to sara\/payments/);
    await got(sara, "hi");
    // (The hook finds the newest helper of this person: the other tests type in "ali-app" again.)
    const pid = win.pid;
    await win.close();
    await until(async () => { try { process.kill(pid!, 0); return false; } catch { return true; } }, (gone) => gone);
  });
});

describe("send: a file, never a text and never on a guess (DESIGN-commands 5.1)", () => {
  it("CMD-049, 094: with no words, with a name and no file, and with words that are no file here", async () => {
    const plain = (s: string | null) => s?.replace(/^peerlink: .*$/gm, "").trim() ?? null;
    expect(plain(await typed(ali, "/peer send"))).toBe("Send which file?\n\n  To send one: peerlink send <name> <path>");
    expect(await typed(ali, "/peer send sara")).toBe("Send which file to Sara?\n\n  To send it: peerlink send sara the file <path>");
    expect(await typed(ali, "/peer send sara hello there")).toBe('✗ Not sent\n\n  "hello there" is not a file here.\n  To send a text: peerlink message sara: hello there');
    expect(await typed(ali, "/peer send nothere.png")).toBe('✗ Not sent\n\n  "nothere.png" is not a file here.');
  });

  it("CMD-050, 051: a file and no name gives the rows, the last one first; the three forms with a name send it", async () => {
    await fs.writeFile(path.join(dirs.get(ali)!, "a.md"), "# hello\n");
    // (The last one of this conversation: eve/notes.)
    const rows = await typed(ali, "/peer send a.md");
    expect(rows).toMatch(/^Who gets a\.md\?\n\n {4}1 {2}Not now\n {4}2 {2}eve\/notes {3}\(the last one\)\n {4}3 {2}sara\/payments\n\n {2}Type its number: peerlink 2$/);
    expect(await typed(ali, "/peer 3")).toMatch(/^✓ a\.md sent to sara\/\S+, /);
    for (const line of ["/peer send sara a.md", "/peer send a.md to sara", "/peer send sara the file a.md"]) expect(await typed(ali, line), line).toMatch(/^✓ a\.md sent to sara\/\S+, /);
  });
});

describe("files: a number for each file that waits; get is a row of it; save into the project (DESIGN-commands 5.2)", () => {
  it("CMD-069, 064: the list, the number gets the file, save copies it into the project, a name that is there gives two rows", async () => {
    await fs.writeFile(path.join(dirs.get(sara)!, "b.md"), "# notes from sara\n");
    expect(await typed(sara, "/peer send ali b.md")).toMatch(/^✓ b\.md sent to ali\/\S+, /);
    const list = String(await until(() => typed(ali, "/peer files"), (s) => /b\.md/.test(String(s))));
    expect(list).toMatch(/^Files\n\n[\s\S]*Not downloaded yet: 1 file\.\n\nDownload which file\? It goes to peerlink's folder, not into the project\.\n\n {4}1 {2}Not now\n {4}2 {2}b\.md {3}\S+ \S+, from Sara\n\n {2}Type its number: peerlink 2$/);
    const got1 = String(await typed(ali, "/peer 2"));
    expect(got1).toMatch(/^✓ b\.md is saved, /);
    expect(got1).not.toContain(dirs.get(ali)!);
    expect(got1).not.toMatch(/New name/);
    // save: into the project, under the same name.
    const saved = String(await typed(ali, "/peer save b.md"));
    expect(saved).toMatch(/^✓ b\.md is saved, /);
    expect(saved).toContain(path.join(dirs.get(ali)!, "b.md"));
    expect(await fs.readFile(path.join(dirs.get(ali)!, "b.md"), "utf8")).toBe("# notes from sara\n");
    // A name that is there already: three rows, and the first one keeps the project's file (SEL-023). (The same line
    // again within 30 seconds is a second Enter: other spellings.)
    const three = await typed(ali, "/peer save the file b.md");
    // (The one order of every list: the row that changes nothing first.)
    expect(three).toBe("b.md is in this project already\n\n    1  Not now\n    2  Keep both: save it as b-2.md\n    3  Replace b.md\n\n  Type its number: peerlink 2");
    expect(String(await typed(ali, "/peer 2"))).toContain(path.join(dirs.get(ali)!, "b-2.md"));
    await fs.writeFile(path.join(dirs.get(ali)!, "b.md"), "changed\n");
    // "Not now": nothing is saved, and the line to save it later.
    expect(await typed(ali, "/peer save B.md")).toMatch(/^b\.md is in this project already\n/);
    expect(await typed(ali, "/peer 1")).toBe("Nothing was saved\n\n  The file waits in your received files.\n  To save it later: peerlink save B.md");
    expect(await fs.readFile(path.join(dirs.get(ali)!, "b.md"), "utf8")).toBe("changed\n");
    expect(await typed(ali, "/peer save b.md")).toBe("b.md is in this project already\n\n    1  Not now\n    2  Keep both: save it as b-3.md\n    3  Replace b.md\n\n  Type its number: peerlink 2");
    expect(String(await typed(ali, "/peer 3"))).toMatch(/^✓ b\.md is saved, /);
    expect(await fs.readFile(path.join(dirs.get(ali)!, "b.md"), "utf8")).toBe("# notes from sara\n");
    // "save" alone: the rows; "get" typed: it works, and names the new word.
    expect(await typed(ali, "/peer save")).toMatch(/^Save which file\?\n\n {4}1 {2}Not now\n {4}2 {2}b\.md {3}from Sara\n/);
    expect(await typed(ali, "/peer get b.md")).toMatch(/^b\.md is already saved: [\s\S]*\n\n {2}New name: peerlink files$/);
  });
});

describe("numbers: a list is good for 10 minutes (DESIGN-commands 5.4 rule 5)", () => {
  it("CMD-075: a row of a list that is older than 10 minutes is not taken; the answer names the line that shows it again", async () => {
    expect(await typed(ali, "/peer message")).toMatch(/^Who gets the message\?/);
    // (The list was shown 11 minutes ago.)
    const file = path.join(ali.home, "state.json");
    const st = JSON.parse(await fs.readFile(file, "utf8")) as { picks: Record<string, { at: number }> };
    for (const p of Object.values(st.picks)) p.at = Date.now() - 11 * 60_000;
    await fs.writeFile(file, JSON.stringify(st));
    expect(await typed(ali, "/peer 1: hello")).toBe("✗ That list is not open any more\n\n  To see it again: peerlink message");
    // A new list is good again.
    const list = await typed(ali, "/peer message");
    expect(await typed(ali, `/peer ${rowOf(list, "sara/payments")}: hello again`)).toMatch(/^✓ Sent to sara\/payments/);
    await got(sara, "hello again");
  });
});

describe("status: one screen of 8 lines; status all holds what sessions holds (DESIGN-commands 5.1)", () => {
  it("CMD-063: status has at most 8 lines, and the last message with its session, state and time", async () => {
    const s = String(await typed(ali, "/peer status"));
    expect(s.split("\n").filter((l) => l.trim()).length).toBeLessThanOrEqual(8);
    expect(s).toMatch(/^ali-app {3}● /);
    expect(s).toMatch(/^ {2}Last message: +sara\/payments, [a-z ]+, (?:just now|\d+ min ago)(?: \(\d+ times\))?$/m);
    // What does not fit: the last line says how to see everything.
    const many = report("shop   ● online", Array.from({ length: 12 }, (_, i): [string, string] => [`Fact ${i}`, "x"]), null, "To see everything: peerlink status all");
    expect(many.split("\n").filter((l) => l.trim()).length).toBe(8);
    expect(many.split("\n").at(-1)).toBe("  To see everything: peerlink status all");
  });

  it("CMD-063: status all has the sessions shared with you, with their state, and your own sessions", async () => {
    const all = String(await typed(ali, "/peer status all"));
    expect(all).toMatch(/^ {2}Shared with you:\n(?: {4}.+\n)*? {4}sara\/payments {3,}/m);
    expect(all).toMatch(/^ {4}eve\/notes {3,}/m);
    expect(all).toMatch(/^ {2}Your sessions:\n {4}ali-app {3,}this session/m);
    expect(all).not.toMatch(/You can write to:/);
    // "sessions" keeps working as a word of its own.
    expect(String(await typed(ali, "/peer sessions"))).toMatch(/^Sessions\n\n {2}Shared with you:/);
  });
});

describe("reply: a name as the first word, a colon in the text (DESIGN-commands 5.4)", () => {
  it("CMD-048: reply with a name as the first word and no colon: nothing is sent, one row for each reading; the number sends that one", async () => {
    // Sara wrote, and Eve wrote after her: Eve's message is the newest.
    expect(await typed(sara, "/peer message ali: are the tests green?")).toMatch(/^✓ Sent to /);
    await got(ali, "are the tests green?");
    expect(await typed(eve, "/peer message ali: can you look at the log?")).toMatch(/^✓ Sent to /);
    await got(ali, "can you look at the log?");
    for (const p of [sara, eve]) p.events.length = 0;
    const rows = await typed(ali, "/peer reply sara thanks");
    expect(rows).toBe('Who gets it?\n\n    1  Not now\n    2  eve/notes: "sara thanks"\n    3  sara/payments: "thanks"\n\n  Type its number: peerlink 2');
    // Nothing went out on a guess.
    await new Promise((r) => setTimeout(r, 1500));
    expect([...sara.events, ...eve.events].map((e) => e.content)).toEqual([]);
    expect(await typed(ali, `/peer ${rowOf(rows, "sara/payments")}`)).toMatch(/^✓ /);
    const answer = await got(sara, "thanks");
    expect(answer.meta.reply_to).toBeTruthy();
    expect(eve.events.map((e) => e.content)).toEqual([]);
  });

  it("CMD-092: reply <words>: <text> where the words name nobody: the whole line answers the newest message", async () => {
    // Sara writes again: her message is the newest.
    expect(await typed(sara, "/peer message ali: can you send the log?")).toMatch(/^✓ Sent to /);
    await got(ali, "can you send the log?");
    const r = await typed(ali, "/peer reply sure: here is the log");
    expect(r).toMatch(/^✓ /);
    expect(r).not.toMatch(/no message to answer from that name|no message from/i);
    await got(sara, "sure: here is the log");
    // Words near the name of a contact who did not write last ("sure", "sara"): never a guess, one row for each reading.
    expect(await typed(eve, "/peer message ali: and the screenshots?")).toMatch(/^✓ Sent to /);
    await got(ali, "and the screenshots?");
    const rows = await typed(ali, "/peer reply sure: here they are");
    expect(rows).toBe('Who gets it?\n\n    1  Not now\n    2  eve/notes: "sure: here they are"\n    3  sara/payments: "here they are"\n\n  Type its number: peerlink 2');
    expect(await typed(ali, "/peer 2")).toMatch(/^✓ /);
    await got(eve, "sure: here they are");
  });
});
