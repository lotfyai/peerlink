// Every slash command of the list (/peer <name>, in Codex $peerlink-<name>) runs through the real hook
// (plugin/hooks/signal.mjs, as the agent starts it) and gets peerlink's own answer: no line of the list is left
// for the model, and none answers with a mistake ("... is not a contact") when it is typed with no words.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer, shareBoth } from "./fixtures/peer.ts";
import { SLASH } from "../../../plugin-anywhere/hooks/complete.mjs";
import { ROWS, WORDS } from "../../../plugin/hooks/root.mjs";

/** Every word that had a row of its own in the list before (as "/peerlink-<word>"): now it is typed after the root. */
const AFTER_THE_ROOT = ["message", "msg", "sessions", "status", "invite", "username", "uninvite", "email", "accept", "share", "unshare", "ask", "requests", "inbox", "reply", "task", "send", "files", "tasks", "rename", "mcp", "webhook", "help"];

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];
/** The project folder of each session: a Codex hook finds its helper by the folder. */
const dirs = new Map<string, string>();

async function session(label: string, display: string, project: string): Promise<Peer> {
  const home = await newHome(label);
  homes.push(home);
  initIdentity(home, relay.url, display);
  const dir = path.join(`${home}-projects`, project);
  await fs.mkdir(dir, { recursive: true });
  dirs.set(home, dir);
  await fs.writeFile(path.join(dir, "a.md"), "# hello\n");
  const p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir }, { cwd: dir });
  peers.push(p);
  return p;
}
const cmd = async (p: Peer, args: string) => p.call("command", { args });

/**
 * Where the line is typed. `root`: Claude Code with peerlink's mod, which says the name of its command with each line
 * ("/peer"; "/peerlink" where another tool has "/peer"). `codex`: the hook as Codex starts it.
 */
interface Where {
  root?: string;
  codex?: boolean;
}

/** The typed line through the hook, as Claude Code runs it: peerlink's text for the person, or null when the line goes to the model. */
async function typed(p: Peer, prompt: string, where: Where = {}): Promise<string | null> {
  const raw = await hook(p, prompt, where);
  if (!raw.trim()) return null;
  const o = JSON.parse(raw) as { stopReason?: string; systemMessage?: string; reason?: string };
  return o.stopReason ?? o.systemMessage ?? o.reason ?? null;
}

/** Everything that the hook prints for a typed line (also what it hands to the model). */
async function hook(p: Peer, prompt: string, where: Where = {}): Promise<string> {
  await p.signal({ event: "Stop" });
  return new Promise<string>((res) => {
    // Codex runs its hooks as children of the Codex process (here: this test process), with no CLAUDE_PID.
    const env: Record<string, string | undefined> = { ...process.env, PEERLINK_HOME: p.home, PEERLINK_TEST_CLAUDE_ARGS: "" };
    if (where.codex) env.PEERLINK_TEST_CODEX_ARGS = "codex";
    else env.CLAUDE_PID = String(process.pid);
    if (where.codex) delete env.CLAUDE_PID;
    const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "UserPromptSubmit", ...(where.codex ? ["--codex"] : [])], { env, cwd: dirs.get(p.home), stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stdin.end(JSON.stringify({ session_id: "s", hook_event_name: "UserPromptSubmit", prompt, ...(where.codex ? { turn_id: "t" } : {}), ...(where.root ? { peerlink_root: where.root } : {}) }));
    child.on("exit", () => res(out));
  });
}

let ali: Peer, sara: Peer;

beforeAll(async () => {
  relay = await startRelay();
  ali = await session("scali", "Ali", "ali-app");
  sara = await session("scsara", "Sara", "payments");
  const inv = await cmd(ali, "invite sara");
  expect((await cmd(sara, `accept ${String(inv.data.link)}`)).isError).toBe(false);
  await shareBoth(ali, "sara", sara, "ali");
}, 120_000);

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("every slash command", () => {
  it("with no words: peerlink answers each one itself, with a screen that fits the command", async () => {
    const mistakes = /does not know|is not a contact|undefined|\[object|^\{/;
    // The rows of the agent's list ("/peer-share"), and every word typed after the root ("/peer share").
    expect(Object.keys(SLASH)).toEqual(ROWS);
    for (const line of [...ROWS.map((name) => `/peer-${name}`), ...AFTER_THE_ROOT.map((name) => `/peer ${name}`)]) {
      const say = await typed(ali, line);
      expect(say, `${line} went to the model`).not.toBeNull();
      expect(say!.trim().length, line).toBeGreaterThan(10);
      expect(say, line).not.toMatch(mistakes);
    }
    // What each of the commands that need more shows first.
    expect(await typed(ali, "/peer message")).toMatch(/^Who gets the message\?\n\n +1 {2}sara\/payments/);
    expect(await typed(ali, "/peer task")).toMatch(/^Who gets the task\?/);
    expect(await typed(ali, "/peer send")).toBe("Send which file, and to whom?\n\n  To send one: peerlink send <name> the file <path>");
    expect(await typed(ali, "/peer ask")).toBe("Ask whom for access?\n\n  To ask a contact for one of their sessions: peerlink ask <name>");
    expect(await typed(ali, "/peer reply")).toMatch(/^✗ Nothing to answer\n\n {2}This session has no message that waits for an answer\./);
    expect(await typed(ali, "/peer accept")).toMatch(/^Paste the invite link after the word accept/);
    expect(await typed(ali, "/peer rename")).toMatch(/^This session is called ali-app/);
    expect(await typed(ali, "/peer help")).toMatch(/^All commands, with the word peerlink before them/);
    expect(await typed(ali, "/peer status")).toMatch(/^ali-app {3}● online/);
    expect(await typed(ali, "/peer sessions")).toMatch(/^Sessions\n\n {2}Shared with you:\n {4}sara\/payments/);
    expect(await typed(ali, "/peer share")).toMatch(/^Share "ali-app" with whom\?[\s\S]*A chat app \(Claude, ChatGPT\)[\s\S]*A service \(GitHub, Stripe, a script\)/);
  }, 240_000);

  it("with words, in the forms a person types: each one does its work", async () => {
    const forms: Array<[string, RegExp]> = [
      ["/peer status all", /Contacts: +Sara/],
      ["/peer help message", /^All commands/],
      ["/peer sessions sara", /sara\/payments/],
      // Share with no row: one question with the three rows; the number chooses the row.
      ["/peer share sara", /^How can Sara use "ali-app"\?\n\n +1 {2}Ask first: .*\n +2 {2}Always allow: .*\n +3 {2}It's me: /],
      ["peerlink 1", /^✓ Sara can write to this session\n\n {2}Ask first: each message waits for your yes\./],
      ["/peer unshare sara", /^✓ Sara cannot write to this session any more/],
      ["/peer share with sara", /^How can Sara use "ali-app"\?/],
      ["peerlink 2", /^✓ Sara is always allowed in this session/],
      // The row in the line: no question.
      ["/peer share sara ask first", /^✓ Sara can write to this session\n\n {2}Ask first: each message waits for your yes\./],
      ["/peer share with sara it's me", /^✓ Sara is you in this session/],
      ["/peer share sara always allow", /^✓ Sara is always allowed in this session/],
      ["/peer inbox", /^No message waits for your yes/],
      ["/peer ask sara", /^✓ Sara is asked for access/],
      ["/peer send sara the file a.md", /^✓ a\.md sent to Sara/],
      ["/peer send a.md to sara", /^✓ a\.md sent to Sara/],
      ["/peer send sara a.md", /^✓ a\.md sent to Sara/],
      ["/peer message sara/payments: hi", /^✓ Sent to sara\/payments/],
      // No name: the one this conversation wrote to last, also for a long text.
      ["/peer message good, please serve it to a local port for me and tell me the address", /^✓ Sent to sara\/payments/],
      ["peerlink message thanks", /^✓ Sent to sara\/payments/],
      ["/peer task sara: say hi", /^✓ Task sent to sara\/payments/],
      ["/peer webhook start", /^Which service sends the events\?/],
      // The share list has everybody who can get this session: a chat app and a service too.
      ["/peer share with webhook", /^Which service sends the events\?/],
      ["/peer share with mcp", /^How can your chat app use "/],
      ["/peer mcp stop", /No chat app can ask this session/],
      ["/peer webhook list", /^You have no webhooks/],
      ["/peer mcp stop", /No chat app can ask this session/],
      ["/peer invite omar", /^Send this line to one person/],
      ["/peer uninvite", /does not work any more/],
      ["/peer rename shop two", /^✓ This session is now called shop two/],
      ["/peer accept https://peer cli.com/i/#abc", /^That invite link is not complete/],
    ];
    for (const [line, want] of forms) expect(await typed(ali, line), line).toMatch(want);
    await sara.waitEvent((e) => e.content === "good, please serve it to a local port for me and tell me the address", 10_000);
    await sara.waitEvent((e) => e.content === "thanks", 10_000);
  }, 240_000);

  it("a message that waits: /peer inbox shows it, and only the person's own line answers it (peerlink no, peerlink yes, peerlink 1)", async () => {
    expect(await typed(ali, "/peer share sara ask first")).toMatch(/^✓ Sara can write to this session/);
    const asks = async (text: string): Promise<void> => {
      ali.events.length = 0;
      expect(await typed(sara, `/peer message ali: ${text}`)).toMatch(/^✓ Sent to /);
      const w = await ali.waitEvent((e) => e.meta.access === "wait", 10_000);
      expect(w.content).not.toContain(text);
    };
    // No.
    await asks("please add a title");
    expect(await typed(ali, "/peer inbox")).toMatch(/please add a title[\s\S]*peerlink 1/);
    expect(await typed(ali, "peerlink no")).toMatch(/^✓ You said no to Sara/);
    expect(await typed(ali, "/peer inbox")).toMatch(/^No message waits for your yes/);
    // Yes, with the word: the line goes on to the model, and the hook hands the message over with it.
    await asks("please add a footer");
    expect(await typed(ali, "/peer inbox")).toContain("please add a footer");
    const yes = await hook(ali, "peerlink yes");
    expect(yes).toContain("please add a footer");
    expect(yes).toContain("typed yes");
    // (That turn works on the message now. The next message waits for its end.)
    await ali.signal({ event: "Stop" });
    // Yes, with the number of the row.
    await asks("and a small logo");
    expect(await typed(ali, "/peer inbox")).toContain("and a small logo");
    const one = await hook(ali, "peerlink 1");
    expect(one).toContain("and a small logo");
    expect(one).toContain("typed yes");
    expect(ali.events.some((e) => /title|footer|logo/.test(e.content))).toBe(false);
  }, 120_000);

  it("reply with no colon answers the newest message", async () => {
    expect(await typed(ali, "/peer share with sara always allow")).toMatch(/^✓ Sara is always allowed in this session/);
    expect(await typed(sara, "/peer message ali: are the tests green?")).toMatch(/^✓ Sent to /);
    await ali.waitEvent((e) => e.content === "are the tests green?", 10_000);
    expect(await typed(ali, "/peer reply yes, all green")).toMatch(/^✓ /);
    await sara.waitEvent((e) => e.content === "yes, all green", 10_000);
  }, 60_000);

  it("an old name is no command any more: \"/peerlink ...\" goes to the model untouched; \"$peer\" is a variable, not a root", async () => {
    for (const line of ["/peerlink", "/peerlink status", "/peerlink-status", "/peerlink-share sara", "/peerlink share with sara", "/peerlink-to-sara-payments hello", "/peerlink:status"]) expect(await typed(ali, line), line).toBeNull();
    for (const line of ["/peerlink status", "/peerlink-status", "$peer status", "$peer message is empty when the socket closes", "$peer-share sara"]) expect(await typed(ali, line, { codex: true }), `Codex: ${line}`).toBeNull();
    // (A path and a call are no root either.)
    for (const line of ["/peer/handler.ts has a bug", "/peers", "/peerless code"]) expect(await typed(ali, line), line).toBeNull();
    // The long word with no sign still works everywhere, and so does Codex's own list.
    expect(await typed(ali, "peerlink status")).toMatch(/^shop two {3}● online/);
    expect(await typed(ali, "$peerlink status", { codex: true })).toMatch(/^shop two {3}● online/);
    expect(await typed(ali, "$peerlink-status", { codex: true })).toMatch(/^shop two {3}● online/);
    expect(await typed(ali, "peerlink status", { codex: true })).toMatch(/^shop two {3}● online/);
  }, 120_000);

  it("every answer names its lines to type in the form of the place: /peer (Claude Code with the mod), $peerlink (Codex), peerlink (no mod), /peerlink (another tool has /peer)", async () => {
    const places: Array<[Where, string]> = [[{ root: "/peer" }, "/peer"], [{ codex: true }, "$peerlink"], [{}, "peerlink"], [{ root: "/peerlink" }, "/peerlink"], [{ root: "/evil; rm -rf" }, "peerlink"]];
    for (const [where, root] of places) {
      const first = where.codex ? "$peerlink" : "/peer";
      // A list with numbers, a next step, a help head and an unknown word.
      expect(await typed(ali, `${first} share`, where), root).toContain(`Type the number: ${root} 1`);
      expect(await typed(ali, `${first} send`, where), root).toContain(`To send one: ${root} send <name> the file <path>`);
      expect(await typed(ali, `${first} help`, where), root).toMatch(root === "peerlink" ? /^All commands, with the word peerlink before them/ : new RegExp(`^All commands, with ${root.replace("$", "\\$")} before them`));
      // What is for a terminal stays the program's own line, in every place. (Codex: its own list in that place.)
      expect(await typed(ali, `${first} help`, where), root).toContain(root === "$peerlink" ? "To choose from a list: $peer" : "To remove peerlink, in a terminal: peerlink uninstall");
      // The line that goes to another person is the same in every place, and every place takes it as it is.
      expect(await typed(ali, `${first} invite`, where), root).toMatch(/\n {2}peer accept https:\/\//);
    }
    // The mod keeps its root for the other hooks of this Claude Code process (run/mod-<process id>): a line with no word of the mod has its form too.
    const mark = path.join(ali.home, "run", `mod-${process.pid}`);
    try {
      await fs.writeFile(mark, "/peer");
      expect(await typed(ali, "peerlink share")).toContain("Type the number: /peer 1");
      await fs.writeFile(mark, "/something else");
      expect(await typed(ali, "peerlink share")).toContain("Type the number: peerlink 1");
    } finally {
      await fs.rm(mark, { force: true });
    }
  }, 240_000);

  it("the line of an invite, pasted as it is: \"peer accept <link>\" is taken with no sign in every agent; no other line with the plain word peer", async () => {
    for (const where of [{}, { root: "/peer" }, { codex: true }] as Where[]) {
      expect(await typed(ali, "peer accept https://peerlink-cli.com/i/#abc", where), JSON.stringify(where)).toMatch(/^That invite link is not complete/);
      expect(await typed(ali, "peerlink accept https://peerlink-cli.com/i/#abc", where), JSON.stringify(where)).toMatch(/^That invite link is not complete/);
      for (const line of ["peer review this change", "peer accept the offer of the other team", "peer accept https://evil.example/i/#abc", "peer status", "peer share sara", "peer message handler crashes on an empty payload", "please peer accept https://peerlink-cli.com/i/#abc"])
        expect(await typed(ali, line, where), `${JSON.stringify(where)} ${line}`).toBeNull();
    }
  }, 120_000);

  it("the two copies of root.mjs are the same file (each plugin is installed apart)", async () => {
    const copy = (plugin: string) => fs.readFile(path.resolve(HOOKS, "../..", plugin, "hooks", "root.mjs"), "utf8");
    expect(await copy("plugin-anywhere")).toBe(await copy("plugin"));
  });

  it("the words of the table: each one is a word that the hook takes after the root", async () => {
    // (No word of the list of rows, of the help or of the completion is missing in the table that `shown` reads.)
    for (const word of [...ROWS, ...AFTER_THE_ROOT]) expect(WORDS, word).toContain(word);
  });
});
