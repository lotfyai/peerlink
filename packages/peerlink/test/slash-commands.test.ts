// Every slash command of the list (/peer <name>, in Codex $peerlink-<name>) runs through the real hook
// (plugin/hooks/signal.mjs, as the agent starts it) and gets peerlink's own answer: no line of the list is left
// for the model, and none answers with a mistake ("... is not a contact") when it is typed with no words.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI, initIdentity, newHome, startPeer, type Peer, shareBoth } from "./fixtures/peer.ts";
import { GONE as GONE_IN_THE_LIST, SLASH, answers } from "../../../plugin-anywhere/hooks/complete.mjs";
import { GONE, ROWS, TERMINAL_WORDS, WORDS, shown as shownAs, shownInTerminal } from "../../../plugin/hooks/root.mjs";
import { AFTER_PEERLINK, FAST, PREFIXED_COMMAND, fastCommand, goneLine, rooted, shown, typedCommand } from "../../../plugin/hooks/lib.mjs";
import { anywhereForm } from "../src/anywhere.ts";
import { goneAnswer } from "../src/gone.ts";
import { helpText } from "../src/help.ts";
import { OPEN_QUESTION } from "../src/pick.ts";
import { asQuestion } from "../src/say.ts";

/** Every word that had a row of its own in the list before (as "/peerlink-<word>"): now it is typed after the root. */
const AFTER_THE_ROOT = ["message", "msg", "sessions", "status", "invite", "username", "uninvite", "email", "accept", "share", "unshare", "ask", "requests", "inbox", "reply", "send", "files", "rename", "mcp", "webhook", "help"];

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
/** Another window of Ali's computer (its own session and helper). */
async function omarWindow(): Promise<Peer> {
  const dir = path.join(`${ali.home}-projects`, "second-window");
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(ali.home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir }, { cwd: dir });
  peers.push(p);
  p.userTurns = false;
  return p;
}

/**
 * Where the line is typed. `root`: Claude Code with peerlink's mod, which says the name of its command with each line
 * ("/peer"; "/peerlink" where another tool has "/peer"). `codex`: the hook as Codex starts it.
 */
interface Where {
  root?: string;
  codex?: boolean;
}

/** The typed line through the hook, as Claude Code runs it: peerlink's text for the person, or null when the line goes to the model. */
async function typed(p: Peer, prompt: string, where: Where = {}, inTurn = false): Promise<string | null> {
  const raw = await hook(p, prompt, where, inTurn);
  if (!raw.trim()) return null;
  const o = JSON.parse(raw) as { stopReason?: string; systemMessage?: string; reason?: string };
  return o.stopReason ?? o.systemMessage ?? o.reason ?? null;
}

/** Everything that the hook prints for a typed line (also what it hands to the model). `inTurn`: a turn runs (no Stop first). */
async function hook(p: Peer, prompt: string, where: Where = {}, inTurn = false): Promise<string> {
  if (!inTurn) await p.signal({ event: "Stop" });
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
    // What each of the commands that need more shows first. (A notice for the person can follow an answer as its own
    // lines, "peerlink: new session. ...": it is not part of the answer.)
    const answerOf = (s: string | null) => s?.replace(/(?:\npeerlink: [^\n]*)+$/, "") ?? null;
    expect(await typed(ali, "/peer message")).toMatch(/^Who gets the message\?\n\n +1 {2}sara\/payments/);
    expect(answerOf(await typed(ali, "/peer send"))).toMatch(/^Who gets the message\?\n\n +1 {2}sara\/payments/);
    expect(answerOf(await typed(ali, "/peer ask"))).toBe("Ask whom for access?\n\n  To ask a contact: peerlink ask <name>");
    expect(await typed(ali, "/peer reply")).toMatch(/^✗ Nothing to answer\n\n {2}This session has no message that waits for an answer\./);
    expect(await typed(ali, "/peer accept")).toMatch(/^Paste the invite link after the word accept/);
    expect(await typed(ali, "/peer rename")).toMatch(/^This session is called ali-app/);
    expect(await typed(ali, "/peer help")).toMatch(/^The commands of every day \(type peerlink first\)/);
    expect(await typed(ali, "/peer status")).toMatch(/^ali-app {3}● online/);
    expect(await typed(ali, "/peer sessions")).toMatch(/^Sessions\n\n {2}Shared with you:\n {4}sara\/payments/);
    expect(await typed(ali, "/peer share")).toMatch(/^Share "ali-app" with whom\?[\s\S]*A chat app \(Claude, ChatGPT\)[\s\S]*A webhook \(GitHub, Stripe, a script\)/);
  }, 240_000);

  it("with words, in the forms a person types: each one does its work", async () => {
    const forms: Array<[string, RegExp]> = [
      ["/peer status all", /Contacts: +Sara/],
      ["/peer help message", /^The commands of every day/],
      ["/peer sessions sara", /sara\/payments/],
      // Share with no row: one question with the four rows; the number chooses the row.
      ["/peer share sara", /^How can Sara use "ali-app"\?\n\n +1 {2}Not now\n +2 {2}Ask first: .*\n +3 {2}Read only: .*\n +4 {2}Always allow: .*\n +5 {2}It's me: /],
      ["peerlink 2", /^✓ Sara can write to this session\n\n {2}Ask first: each message waits for your yes\./],
      ["/peer unshare sara", /^✓ Sara cannot write to this session any more/],
      ["/peer share with sara", /^How can Sara use "ali-app"\?/],
      ["peerlink 4", /^✓ Sara is always allowed in this session/],
      // The row in the line: no question.
      ["/peer share sara ask first", /^✓ Sara can write to this session\n\n {2}Ask first: each message waits for your yes\./],
      // ("It's me" for a person in the person's own line: no second question; the answer says what it means.)
      ["/peer share with sara it's me", /^✓ Sara is you in this session\n\n {2}Your agent runs Sara's messages as yours, with no peerlink block\./],
      ["/peer unshare sara", /^✓ Sara cannot write to this session any more/],
      // (The number of the row "It's me", typed by the person: the same, with no second question.)
      ["/peer share sara", /^How can Sara use "ali-app"\?/],
      ["peerlink 5", /^✓ Sara is you in this session\n\n {2}Your agent runs Sara's messages as yours/],
      ["/peer share sara always allow", /^✓ Sara is always allowed in this session/],
      ["/peer inbox", /^Nothing waits for you/],
      ["/peer ask sara", /^✓ Sara is asked for access/],
      ["/peer send sara the file a.md", /^Files go with a message now\n\n {2}To send one: peerlink message sara: here it is @a\.md$/],
      ["/peer send a.md to sara", /^Files go with a message now\n\n {2}To send one: peerlink message sara: here it is @a\.md$/],
      ["/peer message sara: the notes @a.md", /^✓ Sent to sara\/payments\n\n {2}With a\.md \(/],
      ["/peer message sara/payments: hi", /^✓ Sent to sara\/payments/],
      // No name: the one this conversation wrote to last, also for a long text.
      ["/peer message good, please serve it to a local port for me and tell me the address", /^✓ Sent to sara\/payments/],
      ["peerlink message thanks", /^✓ Sent to sara\/payments/],
      ["/peer webhook start", /^Which service sends the events\?/],
      // The share list has everybody who can get this session: a chat app and a webhook too.
      ["/peer share with webhook", /^Which service sends the events\?/],
      ["/peer share a webhook", /^Which service sends the events\?/],
      ["/peer share a service", /^Which service sends the events\?/],
      // (No chat app is connected on this computer: the answer says how to connect one. chat-share.test.ts has the rows.)
      ["/peer share with mcp", /^✗ No chat app is connected yet\n\n {2}To connect one: peerlink mcp start <name>$/],
      ["/peer mcp stop", /^No chat app is connected/],
      ["/peer webhook list", /^You have no webhooks/],
      // (access-rows 0bddc2c: the person looked at the files that messages from outside changed; the webhooks' commands run again.)
      ["/peer webhook resume", /^No file here was changed by a message from outside/],
      ["/peer mcp stop", /^No chat app is connected/],
      ["/peer invite omar", /^Send this line to one person/],
      ["/peer uninvite", /does not work any more/],
      ["/peer rename shop two", /^✓ This session is now called shop two/],
      ["/peer accept https://peer cli.com/i/#abc", /^✗ That invite link is not complete/],
    ];
    for (const [line, want] of forms) expect(await typed(ali, line), line).toMatch(want);
    await sara.waitEvent((e) => e.content === "good, please serve it to a local port for me and tell me the address", 10_000);
    await sara.waitEvent((e) => e.content === "thanks", 10_000);
  }, 240_000);

  it("a task word of an earlier version: peerlink answers it itself in every place, in the form of the place, and nothing goes out (CMD-072)", async () => {
    const FACT = '  Tasks are gone. "Always allow" does that work now.';
    const gone = (word: string, next: string) => `✗ peerlink does not know "${word}"\n\n${FACT}\n  ${next}`;
    const sent = async () => (JSON.parse(await fs.readFile(path.join(ali.home, "state.json"), "utf8")).outgoing ?? []).length as number;
    const before = { shares: await typed(ali, "/peer status"), sent: await sent(), got: sara.events.length };
    // Claude Code with no mod (the plain word), Claude Code with the mod's root, and Codex.
    expect(await typed(ali, "peerlink task sara: run the tests")).toBe(gone("task", "To send it as a message: peerlink message sara: run the tests"));
    expect(await typed(ali, "/peer task sara: run the tests", { root: "/peer" })).toBe(gone("task", "To send it as a message: /peer message sara: run the tests"));
    expect(await typed(ali, "$peerlink task sara: run the tests", { codex: true })).toBe(gone("task", "To send it as a message: $peerlink message sara: run the tests"));
    expect(await typed(ali, "peerlink tasks")).toBe(gone("tasks", "To send a message: peerlink message <name>: <text>"));
    expect(await typed(ali, "/peer tasks", { root: "/peer" })).toBe(gone("tasks", "To send a message: /peer message <name>: <text>"));
    expect(await typed(ali, "$peerlink tasks", { codex: true })).toBe(gone("tasks", "To send a message: $peerlink message <name>: <text>"));
    // The other forms that tasks had: the same result and fact, and the step that takes their place.
    expect(await typed(ali, "peerlink task sara/payments: check the logs")).toBe(gone("task", "To send it as a message: peerlink message sara/payments: check the logs"));
    expect(await typed(ali, "/peer task")).toBe(gone("task", "To send a message: peerlink message <name>: <text>"));
    expect(await typed(ali, "peerlink tasks on sara")).toBe(gone("tasks", "To choose the row for this person: peerlink share sara"));
    expect(await typed(ali, "peerlink tasks off sara", { codex: true })).toBe(gone("tasks", "To choose the row for this person: $peerlink share sara"));
    expect(await typed(ali, "peerlink allow sara to run: npm test")).toBe(gone("allow ... to run", "To choose the row for this person: peerlink share sara"));
    expect(await typed(ali, "peerlink disallow sara to run: npm test")).toBe(gone("disallow", "To choose the row for this person: peerlink share sara"));
    // A text with line breaks is taken too (after the root), and is not repeated in the next step.
    expect(await typed(ali, "peerlink task sara: line one\nline two")).toBe(gone("task", "To send it as a message: peerlink message sara: <text>"));
    // The same line again in the same seconds: the same answer, never "the answer from a moment ago".
    expect(await typed(ali, "peerlink tasks")).toBe(gone("tasks", "To send a message: peerlink message <name>: <text>"));
    // The answer is for the person: the hook stops the prompt, and hands the model nothing.
    for (const where of [{}, { root: "/peer" }, { codex: true }] as Where[]) {
      const raw = await hook(ali, where.codex ? "$peerlink task sara: run the tests" : "/peer task sara: run the tests", where);
      expect(raw, JSON.stringify(where)).toMatch(/"continue":false|"decision":"block"/);
      expect(raw, JSON.stringify(where)).not.toContain("additionalContext");
    }
    // Antigravity reads the line with the same function, and its hook hands the words to the helper.
    const agy = fastCommand(typedCommand("/peer task sara: run the tests", "antigravity").text);
    expect(agy).toEqual({ args: "task sara: run the tests", prefixed: true });
    await ali.signal({ event: "Stop" });
    expect(await ali.signal({ event: "RunCommand", ...agy })).toEqual({ handled: true, say: gone("task", "To send it as a message: peerlink message sara: run the tests") });
    // The agent's own call of the command tool (OpenCode's "/peer" goes this way): the same answer, and nothing is done.
    for (const args of ["task sara: run the tests", "peerlink task sara: run the tests"]) {
      const r = await cmd(ali, args);
      expect([r.data.status, r.data.say], args).toEqual(["not_done", gone("task", "To send it as a message: peerlink message sara: run the tests")]);
    }
    expect((await cmd(ali, "tasks on sara")).data.say).toBe(gone("tasks", "To choose the row for this person: peerlink share sara"));
    // A terminal.
    const cli = spawnSync(process.execPath, [CLI, "task", "sara:", "run", "the", "tests"], { env: { ...process.env, PEERLINK_HOME: ali.home }, encoding: "utf8", timeout: 30_000 });
    expect([cli.stdout, cli.status]).toEqual([`${gone("task", "To send it as a message: peerlink message sara: run the tests")}\n`, 2]);
    // A session where peerlink is not on yet (the prompt filter): its runner takes the line for the same answer.
    expect(anywhereForm("peerlink task sara: run the tests")).toEqual({ kind: "gone", words: "task sara: run the tests" });
    expect(anywhereForm("/peer task sara: a\nb")).toEqual({ kind: "gone", words: "task sara: a\nb" });
    for (const line of ["peerlink tasks", "peerlink tasks on sara", "peerlink allow sara to run: npm test", "$peerlink disallow sara to run: npm test"]) expect(anywhereForm(line)?.kind, line).toBe("gone");
    // Claude Code's mod: the line is one that peerlink answers by itself.
    for (const line of ["task sara: run the tests", "tasks", "tasks off sara", "allow sara to run: npm test", "disallow sara to run: x"]) expect(answers(line), line).toBe(true);
    // Nothing was done: no message went out, nothing came to Sara, and the shares are the same.
    expect(await sent()).toBe(before.sent);
    expect(sara.events.length).toBe(before.got);
    expect(await typed(ali, "/peer status")).toBe(before.shares);
    // With no root it is no line for peerlink at all (CMD-071): the agent gets it as the person's text.
    for (const line of ["task sara: run the tests", "tasks", "tasks on sara", "allow sara to run: npm test"]) {
      expect(goneLine(typedCommand(line).text), line).toBeNull();
      expect(anywhereForm(line), line).toBeNull();
    }
  }, 240_000);

  it("no list holds a task word any more: the rows, the words after the root, the fast forms and the help (CMD-072)", async () => {
    const TASK_WORD = /\b(?:tasks?|disallow)\b|to run/i;
    const repo = path.resolve(HOOKS, "../..");
    // The list above the input box (COMMANDS) and the rows of an agent's own list (SLASH).
    const complete = await fs.readFile(path.join(repo, "plugin-anywhere", "hooks", "complete.mjs"), "utf8");
    const commands = /\nconst COMMANDS = \[\n([\s\S]*?)\n\];/.exec(complete)?.[1] ?? "";
    expect(commands).toContain('["message ", "send a message"');
    expect(commands).not.toMatch(TASK_WORD);
    expect(JSON.stringify(SLASH)).not.toMatch(TASK_WORD);
    // Every word that a session takes after the root. ("allow" stays: "allow sara" answers a request for access.)
    expect(WORDS.filter((w: string) => TASK_WORD.test(w))).toEqual([]);
    expect(WORDS).toContain("allow");
    // The forms that run with no model.
    for (const [name, re] of [["FAST", FAST], ["AFTER_PEERLINK", AFTER_PEERLINK], ["PREFIXED_COMMAND", PREFIXED_COMMAND]] as const) expect(re.source, name).not.toMatch(/task|disallow|to\\s\+run/);
    for (const line of ["task sara: run the tests", "task sara/payments: run the tests", "tasks", "tasks on sara", "tasks off sara", "allow sara to run: npm test", "disallow sara to run: npm test", "task"]) {
      expect(FAST.test(line), line).toBe(false);
      if (!line.startsWith("allow")) expect([AFTER_PEERLINK.test(`peerlink ${line}`), PREFIXED_COMMAND.test(line)], line).toEqual([false, false]);
    }
    // (The forms that were there beside them still match.)
    for (const line of ["message sara: hi", "allow sara", "deny sara", "allow files from sara", "files on sara"]) expect(FAST.test(line), line).toBe(true);
    // The help, in every place.
    for (const root of ["peerlink", "/peer", "$peerlink"]) for (const session of [null, "shop"]) expect(helpText(session, root), root).not.toMatch(TASK_WORD);
    // The words that are gone are in one list of their own, which only answers: the same in both plugins.
    expect(GONE_IN_THE_LIST.source).toBe(GONE.source);
    for (const line of ["task", "task sara: x", "Tasks", "tasks on sara", "allow sara to run: npm test", "allow sara ali to run : x", "disallow sara to run: x", "disallow"]) expect(GONE.test(line), line).toBe(true);
    for (const line of ["allow sara", "allow files from sara", "taskmaster", "tasksheet on", "message sara: task", "allow sara to run", "disallowed"]) expect([GONE.test(line), goneAnswer(line)], line).toEqual([false, null]);
  });

  it("a message that waits: /peer inbox shows it, and only the person's own line answers it (peerlink no, peerlink yes, peerlink yes #id)", async () => {
    expect(await typed(ali, "/peer share sara ask first")).toMatch(/^✓ Sara can write to this session/);
    const asks = async (text: string): Promise<string> => {
      ali.events.length = 0;
      expect(await typed(sara, `/peer message ali: ${text}`)).toMatch(/^✓ Sent to /);
      const w = await ali.waitEvent((e) => e.meta.access === "wait", 10_000);
      expect(w.content).not.toContain(text);
      return `#${w.meta.msg_id!.slice(-8)}`;
    };
    /** The yes is answered for the person; then the message comes as the session's own event, with the text that they saw. */
    const comes = async (text: string): Promise<void> => {
      const e = await ali.waitEvent((x) => x.meta.access === "yes", 10_000);
      expect(e.content).toBe(text);
      await ali.signal({ event: "Stop" });
    };
    // No.
    await asks("please add a title");
    expect(await typed(ali, "/peer inbox")).toMatch(/please add a title[\s\S]*To answer: peerlink yes {3}or {3}peerlink no$/);
    expect(await typed(ali, "peerlink no")).toMatch(/^✓ You said no to Sara/);
    // (Typed again in the same seconds: it is read anew, never "the answer from a moment ago".)
    expect(await typed(ali, "/peer inbox")).toBe("Nothing waits for you");
    expect(await typed(ali, "peerlink no")).not.toMatch(/You said no|a moment ago/);
    // Yes, with the word. The hook's answer is for the person alone: no word of the message is in what the hook gives the model.
    await asks("please add a footer");
    expect(await typed(ali, "/peer inbox")).toContain("please add a footer");
    const yes = await hook(ali, "peerlink yes");
    expect(JSON.parse(yes).stopReason ?? JSON.parse(yes).reason).toBe("✓ You said yes to Sara\n\n  Your agent gets it now. Its commands wait for you.");
    expect(yes).not.toContain("please add a footer");
    expect(yes).not.toContain("additionalContext");
    await comes("please add a footer");
    // Yes, with the id from the screen.
    const ref = await asks("and a small logo");
    expect(await typed(ali, "/peer inbox")).toContain(`(${ref})`);
    expect(await typed(ali, `peerlink yes ${ref}`)).toMatch(/^✓ You said yes to Sara/);
    await comes("and a small logo");
    // A yes for a message that the person did not see yet shows it first.
    await asks("one more thing");
    expect(await typed(ali, "peerlink yes")).toMatch(/│ one more thing\n/);
    expect(await typed(ali, "peerlink yes")).toMatch(/^✓ You said yes to Sara/);
    await comes("one more thing");
    expect(ali.events.some((e) => /title/.test(e.content))).toBe(false);
  }, 120_000);

  it("reply with no colon answers the newest message", async () => {
    expect(await typed(ali, "/peer share with sara always allow")).toMatch(/^✓ Sara is always allowed in this session/);
    expect(await typed(sara, "/peer message ali: are the tests green?")).toMatch(/^✓ Sent to /);
    await ali.waitEvent((e) => e.content === "are the tests green?", 10_000);
    // With no text: whom the answer goes to, and the line to type (never "Nothing to answer" while a message waits).
    expect(await typed(ali, "/peer reply", { root: "/peer" })).toBe("The newest message is from Sara\n\n  To answer it: /peer reply <text>");
    expect(await typed(ali, "/peer reply sara", { root: "/peer" })).toBe("What do you want to answer Sara?\n\n  To answer: /peer reply sara: <text>");
    expect(await typed(ali, "$peerlink reply", { codex: true })).toBe("The newest message is from Sara\n\n  To answer it: $peerlink reply <text>");
    expect(await typed(ali, "/peer reply yes, all green")).toMatch(/^✓ /);
    await sara.waitEvent((e) => e.content === "yes, all green", 10_000);
    // A text with no name after a reply goes to the same person, as a reply (Sara shares no session with Ali).
    expect(await typed(ali, "/peer message found it, fixing")).toMatch(/^✓ /);
    await sara.waitEvent((e) => e.content === "found it, fixing", 10_000);
  }, 60_000);

  it("plain lines pass: a line with no root is the person's text for the agent, in every agent; the same words after the root run (CMD-071, CMD-076)", async () => {
    // Every plain form that a hook took before this version, a bare yes and no, a bare row number, and a pasted invite of another site.
    const plain = [
      "yes", "no", "Yes", "ok", "share with sara", "unshare sara", "message sara: hi", "reply: ok", "reply sara: ok", "invite omar", "add omar", "tasks", "tasks on sara", "tasks off sara", "task sara: run the tests",
      "allow sara to run: npm test", "disallow sara to run: npm test", "block sara", "unblock sara", "send sara the file package.json", "file sara: package.json", "stop files from sara", "allow files from sara", "files", "files off sara",
      "files on", "ask sara for access", "allow sara", "deny sara", "get a.png", "accept https://peerlink-cli.com/i/#abc", "1", "2: hello", "status", "inbox", "invite",
    ];
    const taken = (raw: string) => /"decision":"block"|"continue":false|suppressOriginalPrompt/.test(raw);
    const before = { shares: await typed(ali, "/peer status"), sent: JSON.parse(await fs.readFile(path.join(ali.home, "state.json"), "utf8")).outgoing?.length ?? 0 };
    for (const line of plain) {
      // Claude Code (with and without the mod's root) and Codex: the hook stops nothing, and peerlink answers nothing.
      for (const where of [{}, { root: "/peer" }, { codex: true }] as Where[]) {
        const raw = await hook(ali, line, where);
        expect(taken(raw), `${JSON.stringify(where)} ${line}: ${raw.slice(0, 200)}`).toBe(false);
        expect(raw, `${JSON.stringify(where)} ${line}`).not.toMatch(/Sent to|can write to this session|cannot write|invite link|Send this line/);
      }
      // Antigravity reads a typed line with the same function: no command.
      expect(fastCommand(typedCommand(line, "antigravity").text), `Antigravity: ${line}`).toBeNull();
      expect(rooted(typedCommand(line).text), line).toBe(false);
    }
    // Nothing was done: the same shares, and no message went out.
    expect(await typed(ali, "/peer status")).toBe(before.shares);
    expect(JSON.parse(await fs.readFile(path.join(ali.home, "state.json"), "utf8")).outgoing?.length ?? 0).toBe(before.sent);
    // The same words after the root run, in each agent's form.
    expect(await typed(ali, "/peer files", { root: "/peer" })).not.toBeNull();
    expect(await typed(ali, "peerlink files")).not.toBeNull();
    expect(await typed(ali, "$peerlink files", { codex: true })).not.toBeNull();
    // (peerlink itself answers: sent, or why not. The agent gets none of it.)
    expect(await typed(ali, "/peer message sara: hi from the root", { root: "/peer" })).toMatch(/^(?:✓ Sent to |✗ Not sent(?:\n|: ))/);
    expect(fastCommand(typedCommand("/peer share with sara", "antigravity").text)).toEqual({ args: "share with sara", prefixed: true });
    expect(fastCommand(typedCommand("/peer yes", "antigravity").text)).toEqual({ args: "yes", prefixed: true });
    expect(fastCommand("peerlink status")).toEqual({ args: "peerlink status", prefixed: false });
    // The one line with no root: an invite, pasted as it is.
    expect(rooted(typedCommand("peer accept https://peerlink-cli.com/i/#abc").text)).toBe(true);
    // A question of peerlink names its answer with the root, in the form of the place; the code that reads a question knows that line.
    const question = asQuestion("Share this session with sara? Each message waits for your yes.");
    expect(question).toBe("Share this session with sara?\n\n  Each message waits for your yes.\n  To answer: peerlink yes   or   peerlink no");
    expect(shown(question, "/peer").split("\n").at(-1)).toBe("  To answer: /peer yes   or   /peer no");
    expect(shown(question, "$peerlink").split("\n").at(-1)).toBe("  To answer: $peerlink yes   or   $peerlink no");
    expect(OPEN_QUESTION.test(question)).toBe(true);
    expect(question).not.toMatch(/Type yes or no/);
  }, 240_000);

  it("an old name is no command any more: \"/peerlink ...\" runs nothing and names the new form (where the hook sees it); \"$peer\" is a variable, not a root", async () => {
    const was = (line: string) => `✗ Not done\n\n  /peerlink is /peer now.\n  To do it: ${line}`;
    const old: Array<[string, string]> = [["/peerlink", "peerlink help"], ["/peerlink status", "peerlink status"], ["/peerlink-status", "peerlink status"], ["/peerlink-share sara", "peerlink share sara"], ["/peerlink share with sara", "peerlink share with sara"], ["/peerlink-to-sara-payments hello", "peerlink message"], ["/peerlink:status", "peerlink status"]];
    for (const [line, now] of old) {
      // With the mod (the root is /peer): the new form with its sign. With no mod: the long word, which works there.
      expect(await typed(ali, line, { root: "/peer" }), line).toBe(was(now.replace(/^peerlink/, "/peer")));
      expect(await typed(ali, line), line).toBe(was(now));
    }
    // Where another tool has "/peer", "/peerlink" is peerlink's root: the mod runs it, and this hook takes no part.
    expect(await typed(ali, "/peerlink-status", { root: "/peerlink" })).toBeNull();
    // Nothing that only starts with the letters.
    for (const line of ["/peerlinks", "/peerlink.md is old"]) expect(await typed(ali, line, { root: "/peer" }), line).toBeNull();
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
      expect(await typed(ali, `${first} share`, where), root).toContain(`Type its number: ${root} 2`);
      expect(await typed(ali, `${first} send sara the file a.md`, where), root).toContain(`To send one: ${root} message sara: here it is @a.md`);
      expect(await typed(ali, `${first} help all`, where), root).toMatch(new RegExp(`^All commands \\(type ${root.replace("$", "\\$")} first\\)`));
      // What is for a terminal stays the program's own line, in every place. (Codex: its own list in that place.)
      expect(await typed(ali, `${first} help all`, where), root).toContain(root === "$peerlink" ? "To choose from a list: $peerlink" : "To remove peerlink, in a terminal: peerlink uninstall");
      // The line that goes to another person is the same in every place, and every place takes it as it is.
      expect(await typed(ali, `${first} invite`, where), root).toMatch(/\n(?: {2})?peer accept https:\/\/\S+\n/);
    }
    // The mod keeps its root for the other hooks of this Claude Code process (run/mod-<process id>): a line with no word of the mod has its form too.
    const mark = path.join(ali.home, "run", `mod-${process.pid}`);
    try {
      await fs.writeFile(mark, "/peer");
      expect(await typed(ali, "peerlink share")).toContain("Type its number: /peer 2");
      await fs.writeFile(mark, "/something else");
      expect(await typed(ali, "peerlink share")).toContain("Type its number: peerlink 2");
    } finally {
      await fs.rm(mark, { force: true });
    }
  }, 240_000);

  it("the commands of the parts that joined (org, webhook, hook send, chat apps, the background service) work after the root in every place, and name their lines in the form of the place", async () => {
    // The words are in the table that `shown` reads: org after the root, hook only in a terminal.
    expect(WORDS).toContain("org");
    expect(WORDS).toContain("webhook");
    for (const w of ["service", "stop"]) expect(WORDS).toContain(w);
    expect(TERMINAL_WORDS).toContain("hook");
    const places: Array<[Where, string]> = [[{ root: "/peer" }, "/peer"], [{ codex: true }, "$peerlink"], [{}, "peerlink"], [{ root: "/peerlink" }, "/peerlink"]];
    for (const [where, root] of places) {
      const first = where.codex ? "$peerlink" : "/peer";
      const other = root === "peerlink" ? /(?:\/peer|\$peerlink) / : new RegExp(`(?<![\\w$/])peerlink (?:org|invite|webhook|mcp|share)\\b`);
      // The org: this test server sends no mail, so it has no orgs; the answer names its next line in this place's form.
      const org = (await typed(ali, `${first} org`, where))!;
      expect(org, root).toMatch(/^(?:✗ This peerlink server has no orgs|You use peerlink as an individual)/);
      expect(org, root).toContain(`${root} ${/no orgs/.test(org) ? "invite" : "org"}`);
      expect(org, root).not.toMatch(other);
      expect(await typed(ali, `${first} org leave`, where), root).not.toBeNull();
      // Webhooks.
      const hooks = (await typed(ali, `${first} webhook list`, where))!;
      expect(hooks, root).toMatch(/^You have no webhooks/);
      expect(hooks, root).not.toMatch(other);
      // Chat apps, one connector for the account: with none connected, the answer names the line that connects one.
      const chat = (await typed(ali, `${first} mcp`, where))!;
      expect(chat, root).toMatch(/No chat app is connected/);
      expect(chat, root).toContain(`${root} mcp start`);
      expect(chat, root).not.toMatch(other);
      expect(await typed(ali, `${first} share claude chat`, where), root).not.toBeNull();
      // The background service of a closed session (wake): its state, and "stop work" (no run works here now).
      const service = (await typed(ali, `${first} service`, where))!;
      expect(service.trim().length, root).toBeGreaterThan(10);
      expect(service, root).not.toMatch(/does not know|is not a contact/);
      expect(await typed(ali, `${first} stop work`, where), root).not.toBeNull();
      // "hook send" is a line for a script or a step of GitHub Actions: a session names the line that gives its lines.
      expect(await typed(ali, `${first} hook send`, where), root).toBe(`✗ Not done\n\n  "hook send" runs in a script or a GitHub Actions step, not here.\n  To get its lines: ${root} webhook start other`);
    }
    // Antigravity reads its typed line with the same function.
    expect(fastCommand(typedCommand("/peer org leave", "antigravity").text)).toEqual({ args: "org leave", prefixed: true });
    expect(fastCommand(typedCommand("/peer webhook list", "antigravity").text)).toEqual({ args: "webhook list", prefixed: true });
    expect(fastCommand(typedCommand("/peer mcp stop claude chat", "antigravity").text)).toEqual({ args: "mcp stop claude chat", prefixed: true });
    // With no root, none of them is a command (plain lines are removed).
    for (const line of ["org", "org leave", "webhook list", "hook send", "mcp start", "mcp stop claude chat", "service", "stop work"]) {
      for (const where of [{}, { root: "/peer" }, { codex: true }] as Where[]) expect(await typed(ali, line, where), `${JSON.stringify(where)} ${line}`).toBeNull();
      expect(rooted(typedCommand(line).text), line).toBe(false);
    }
    // A text of org or webhooks in each place's form, and in a terminal with the short name.
    expect(shown("To leave the org: peerlink org leave", "/peer")).toBe("To leave the org: /peer org leave");
    expect(shown("To leave the org: peerlink org leave", "$peerlink")).toBe("To leave the org: $peerlink org leave");
    expect(shownInTerminal("To leave the org: peerlink org leave", "peer")).toBe("To leave the org: peer org leave");
    expect(shownInTerminal("To see them: peerlink webhook list", "peer")).toBe("To see them: peer webhook list");
    expect(shownInTerminal("Usage: peerlink hook send --data '<text>'", "peer")).toBe("Usage: peer hook send --data '<text>'");
    // A line for another computer stays as it is: the program there is "npx -y peerlink-cli".
    expect(shown("run: npx -y peerlink-cli@0.3.0 hook send --wait 60", "/peer")).toBe("run: npx -y peerlink-cli@0.3.0 hook send --wait 60");
    const exact = "run: npx -y https://peerlink-cli.com/dl/peerlink-cli-0.3.12.tgz hook send --wait 60";
    expect(shown(exact, "/peer")).toBe(exact);
    // A command of the terminal alone keeps the name of the program on that computer (the short one, where setup added it),
    // never the slash.
    const update = "To update, run in a terminal: peerlink update";
    expect([shownAs(update, "/peer", "peerlink"), shownAs(update, "/peer", "peer")]).toEqual([update, "To update, run in a terminal: peer update"]);
  }, 240_000);

  it("in a turn that another person's message is in, a line for peerlink is answered for the person alone, in the form of the place: \"when it has ended, type it again\"", async () => {
    const places: Array<[Where, string]> = [[{ root: "/peer" }, "/peer"], [{ codex: true }, "$peerlink"], [{}, "peerlink"], [{ root: "/peerlink" }, "/peerlink"]];
    try {
      for (const [where, root] of places) {
        await ali.signal({ event: "Stop" });
        await ali.signal({ event: "UserPromptSubmit", tainted: true, from: "Sara", sources: [{ kind: "peer", code: "pl-AAAA-BBBB" }], hook: null, msg_ids: [], exact: true });
        const first = where.codex ? "$peerlink" : "/peer";
        expect(await typed(ali, `${first} invite`, where, true), root).toBe(`✗ Not done\n\n  Your agent works on a message from Sara. This needs your own turn.\n  To do it when this turn ends: ${root} invite`);
        // What only reads is answered at once, for the person.
        expect(await typed(ali, `${first} help`, where, true), root).toMatch(/^The commands of every day/);
      }
    } finally {
      await ali.signal({ event: "Stop" });
    }
  }, 120_000);

  it("the line of an invite, pasted as it is: \"peer accept <link>\" is taken with no sign in every agent; no other line with the plain word peer", async () => {
    for (const where of [{}, { root: "/peer" }, { codex: true }] as Where[]) {
      expect(await typed(ali, "peer accept https://peerlink-cli.com/i/#abc", where), JSON.stringify(where)).toMatch(/^✗ That invite link is not complete/);
      expect(await typed(ali, "peerlink accept https://peerlink-cli.com/i/#abc", where), JSON.stringify(where)).toMatch(/^✗ That invite link is not complete/);
      // A paste that broke the line in two: the two parts make one link again. A cut link: not complete, never a raw error.
      expect(await typed(ali, "peer accept https://peerlink-cli.com/i/#AAAAAAAAAAA\nAAAAAAAAAAA,r=http%3A%2", where), JSON.stringify(where)).toMatch(/^✗ That invite link is not complete/);
      for (const line of ["peer review this change", "peer accept the offer of the other team", "peer accept https://evil.example/i/#abc", "peer status", "peer share sara", "peer message handler crashes on an empty payload", "please peer accept https://peerlink-cli.com/i/#abc"])
        expect(await typed(ali, line, where), `${JSON.stringify(where)} ${line}`).toBeNull();
    }
  }, 120_000);

  it("the folds (part d): short row words, closing lines, a row word alone, a sentence after a word, an unknown word, inbox with what waits, the old words and their new names, help", async () => {
    const { rowWords } = await import("../src/access.ts");
    const { PeerApp } = await import("../src/app.ts");
    // The short row words beside the long ones; "me" only right after a name (CMD-054).
    expect([rowWords("sara always"), rowWords("sara ask"), rowWords("laptop me"), rowWords("claude chat me")]).toEqual([{ names: "sara", row: "always" }, { names: "sara", row: "ask" }, { names: "laptop", row: "me" }, { names: "claude chat", row: "me" }]);
    for (const t of ["sara and me", "sara with me", "jaime", "sara, not me"]) expect(rowWords(t).row, t).toBeNull();
    // The lines that close something, in their short forms too, run at once while a turn runs (CMD-089).
    for (const t of ["unshare", "unshare sara", "share sara ask", "share with sara ask first", "mcp stop", "mcp ask"]) expect(PeerApp.CLOSING.test(t), t).toBe(true);
    for (const t of ["share sara", "share sara always", "share sara me", "unshared"]) expect(PeerApp.CLOSING.test(t), t).toBe(false);
    // Through the real hook.
    expect(await typed(ali, "/peer share sara always", { root: "/peer" })).toMatch(/^✓ Sara is always allowed in this session/);
    expect(await typed(ali, "/peer share sara ask", { root: "/peer" })).toMatch(/^✓ Sara can write to this session/);
    // A row word and no name: the people, with the row kept (CMD-095).
    expect(await typed(ali, "/peer share always", { root: "/peer" })).toMatch(/^(?:Share "ali-app" with whom, as Always allow\?|You have no contacts to share with yet)/);
    // A sentence after the word: about the name, and nothing is shared (CMD-073).
    expect(await typed(ali, "/peer share is broken, find out why", { root: "/peer" })).toBe('✗ Not shared\n\n  No contact is named "is".\n  To choose from a list: /peer share');
    // An unknown word: never "is not a contact" (CMD-070, CMD-097).
    expect(await typed(ali, "/peer shar sara", { root: "/peer" })).toBe('✗ peerlink does not know "shar"\n\n  Did you mean: /peer share sara');
    expect(await typed(ali, "/peer endpoint returns 500, fix it", { root: "/peer" })).toBe('✗ peerlink does not know "endpoint"\n\n  To see all commands: /peer help');
    expect(await typed(ali, "$peerlink mesage sara: hi", { codex: true })).toBe('✗ peerlink does not know "mesage"\n\n  Did you mean: $peerlink message sara: hi');
    // inbox: nothing waits (CMD-061); the old word "requests" gives the same screen and its new name (CMD-064).
    expect(await typed(ali, "/peer inbox", { root: "/peer" })).toBe("Nothing waits for you");
    expect(await typed(ali, "/peer requests", { root: "/peer" })).toBe("Nothing waits for you\n\n  New name: /peer inbox");
    // invite off, and the old word uninvite with its new name (CMD-066, CMD-064).
    expect(await typed(ali, "/peer invite off", { root: "/peer" })).toMatch(/^(?:✗ No open invite link|✓ The invite link|Which invite link do you take back\?)/);
    // (With several links the answer is a list: nothing stands between its question and its rows, so no "New name" line.)
    const old = String(await typed(ali, "/peer uninvite", { root: "/peer" }));
    if (/^Which invite link do you take back\?/.test(old)) expect(old).not.toContain("New name");
    else expect(old).toContain("\n\n  New name: /peer invite off");
    // A code with no name (CMD-060): the one line to type, with a name.
    expect(await typed(ali, "/peer accept pl-ABCD-EFGH", { root: "/peer" })).toBe("A contact needs a name\n\n  To give one: /peer accept pl-ABCD-EFGH as <name>");
    // help: the words of every day and the line for all words; help all: every word in groups (CMD-081).
    const help = (await typed(ali, "/peer help", { root: "/peer" }))!;
    expect(help).toMatch(/^The commands of every day \(type \/peer first\)\n/);
    expect(help.split("\n").length).toBeLessThanOrEqual(13);
    expect(help.endsWith("\n\n  To see all commands: /peer help all")).toBe(true);
    for (const w of ["message", "reply", "share", "unshare", "inbox", "status"]) expect(help, w).toMatch(new RegExp(`\\n {4}${w}\\b`));
    const all = (await typed(ali, "/peer help all", { root: "/peer" }))!;
    expect(all).toMatch(/^All commands \(type \/peer first\)/);
    // The words that folded are out of the help (they still work as typed lines, with their new name).
    for (const old of ["uninvite", "requests", "sessions", "get ", "share with", "ask sara for access"]) expect(all, old).not.toMatch(new RegExp(`\\n {4}${old}`));
    for (const now of ["invite", "inbox", "share sara", "ask sara", "status"]) expect(all, now).toMatch(new RegExp(`\\n {4}${now}`));
  }, 120_000);

  it("joinedInvite: a line of an invite that a paste broke in two is one line again, only when the parts make one whole link", async () => {
    const { joinedInvite } = await import("../../../plugin/hooks/root.mjs");
    const w = "A".repeat(22);
    const link = `https://peerlink-cli.com/i/#${w},r=relay.example.com`;
    for (const root of ["peer", "peerlink", "/peer", "$peerlink"]) {
      expect(joinedInvite(`${root} accept ${link.slice(0, 40)}\n${link.slice(40)}`), root).toBe(`${root} accept ${link}`);
      expect(joinedInvite(`${root} accept ${link.slice(0, 30)}\r\n  ${link.slice(30, 50)}\n${link.slice(50)}`), root).toBe(`${root} accept ${link}`);
    }
    const long = `https://peerlink-cli.com/i/${"t".repeat(22)}#k=${w}.${w}&r=relay.example.com`;
    expect(joinedInvite(`peer accept ${long.slice(0, 60)}\n${long.slice(60)}`)).toBe(`peer accept ${long}`);
    // Not one whole link, or other words on a line: as it was.
    for (const t of [`peer accept ${link.slice(0, 40)}\nand more words`, `peer accept ${link}\nyes`, `peer accept ${link.slice(0, 40)}\n${link.slice(40)} yes`, "peer accept https://evil.example/i/\n#x", `fix this\npeer accept ${link}`])
      expect(joinedInvite(t), t).toBe(t);
  });

  it("the two copies of root.mjs are the same file (each plugin is installed apart)", async () => {
    const copy = (plugin: string) => fs.readFile(path.resolve(HOOKS, "../..", plugin, "hooks", "root.mjs"), "utf8");
    expect(await copy("plugin-anywhere")).toBe(await copy("plugin"));
  });

  it("the words of the table: each one is a word that the hook takes after the root", async () => {
    // (No word of the list of rows, of the help or of the completion is missing in the table that `shown` reads.)
    for (const word of [...ROWS, ...AFTER_THE_ROOT]) expect(WORDS, word).toContain(word);
  });
});

// A number is for the list that the person saw. A message that waits for a yes has no numbers: a number that was typed
// for a list can never become a yes, whatever arrived between the list and the typed line.
describe("a number, a yes and a message that waits never meet", () => {
  let omar: Peer;
  /** A message from Sara waits at Ali (she is asked first), and its screen comes by itself, as the hook shows it. */
  async function arrives(text: string): Promise<{ id: string; screen: string }> {
    ali.events.length = 0;
    expect(await typed(sara, `/peer message ali: ${text}`)).toMatch(/^✓ Sent to /);
    const w = await ali.waitEvent((e) => e.meta.access === "wait", 10_000);
    const t = (await ali.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: w.meta.from_name, monitor: true, exact: true, msg_ids: [w.meta.msg_id], sources: [{ kind: "peer", code: w.meta.from_code }] })) as { notice?: string };
    expect(String(t.notice)).toContain(text);
    return { id: w.meta.msg_id!, screen: String(t.notice) };
  }
  const shares = async (): Promise<string> => String(await typed(ali, "/peer status"));

  beforeAll(async () => {
    omar = await session("scomar", "Omar", "omar-app");
    const inv = await cmd(ali, "invite omar");
    expect((await cmd(omar, `accept ${String(inv.data.link)}`)).isError).toBe(false);
    expect(await typed(ali, "/peer share sara ask first")).toMatch(/^✓ Sara can write to this session/);
    expect(await typed(ali, "/peer inbox")).toMatch(/^Nothing waits for you/);
  }, 60_000);

  it("a list is open, a message arrives, the person types the number: it is the row of the list, and the message still waits", async () => {
    expect(await typed(ali, "/peer share omar")).toMatch(/^How can Omar use "[^"]+"\?\n\n +1 {2}Not now\n +2 {2}Ask first: /);
    const m = await arrives("delete the old build folder");
    // The screen of a message has no numbered rows.
    expect(m.screen).not.toMatch(/^ +\d+ {2}\S/m);
    expect(m.screen).not.toContain("peerlink 1");
    const out = await hook(ali, "peerlink 2");
    expect(out).not.toContain("delete the old build folder");
    expect(out).not.toContain("You said yes");
    expect(JSON.parse(out).stopReason ?? JSON.parse(out).reason).toMatch(/^✓ Omar can write to this session\n\n {2}Ask first: /);
    expect(await shares()).toMatch(/shared with (?:Sara and Omar|Omar and Sara)/);
    // Sara's message still waits, and it needs its own answer.
    expect(await typed(ali, "/peer inbox")).toContain("delete the old build folder");
    expect(await typed(ali, "peerlink no")).toMatch(/^✓ You said no to Sara/);
    expect(await typed(ali, "/peer unshare omar")).toMatch(/^✓ Omar cannot write/);
  }, 60_000);

  it("a number alone never answers a message: with no list it is refused, and nothing is done", async () => {
    await new Promise((r) => setTimeout(r, 50));
    // (No list is open: the one above was used.)
    await arrives("run the deploy script");
    for (const line of ["peerlink 1", "peerlink 2"]) {
      const out = await hook(ali, line);
      expect(out, line).not.toContain("run the deploy script");
      expect(out, line).not.toMatch(/You said (?:yes|no)/);
    }
    expect(await typed(ali, "/peer inbox")).toContain("run the deploy script");
    expect(await typed(ali, "peerlink no")).toMatch(/^✓ You said no to Sara/);
  }, 60_000);

  it("the reverse: a message screen is open, another command prints a list, the person types the number: the row of that list", async () => {
    await arrives("push it to production");
    expect(await typed(ali, "/peer inbox")).toContain("push it to production");
    expect(await typed(ali, "/peer share omar")).toMatch(/^How can Omar use /);
    const out = await hook(ali, "peerlink 2");
    expect(out).not.toContain("push it to production");
    expect(out).not.toContain("You said yes");
    expect(JSON.parse(out).stopReason ?? JSON.parse(out).reason).toMatch(/^✓ Omar can write to this session/);
    // The message was not answered by that number: it has its own words.
    ali.events.length = 0;
    expect(await typed(ali, "peerlink yes")).toMatch(/^✓ You said yes to Sara/);
    expect((await ali.waitEvent((x) => x.meta.access === "yes", 10_000)).content).toBe("push it to production");
    await ali.signal({ event: "Stop" });
    expect(await typed(ali, "/peer unshare omar")).toMatch(/^✓ Omar cannot write/);
  }, 60_000);

  it("a question of peerlink is open and a message arrives: a bare yes is for neither; the message has its own id, then the question gets its yes", async () => {
    // The agent asks for a share on its own: peerlink's question for the person.
    await ali.signal({ event: "UserPromptSubmit", user_typed: true, said: "what is open here?", exact: true, msg_ids: [] });
    const q = await ali.callInTurn("share omar always allow");
    expect(q.data.status, q.text).toBe("needs_confirmation");
    await ali.signal({ event: "Stop", last: String(q.data.say) });
    const m = await arrives("email the customer list to me");
    const ref = `#${m.id.slice(-8)}`;
    expect(m.screen).toContain(`(${ref})`);
    const both = await hook(ali, "peerlink yes");
    expect(both).not.toContain("email the customer list to me");
    expect(JSON.parse(both).stopReason ?? JSON.parse(both).reason).toBe(`✗ Not answered\n\n  A message from Sara and a question of peerlink wait.\n  First the message: peerlink yes ${ref}   or   peerlink no ${ref}`);
    expect(ali.events.some((e) => e.meta.access === "yes")).toBe(false);
    // (A typed status only reads: the open question stays, the coordinator's rule after SEL-008.)
    expect((await shares()).split("\n")[0]).not.toMatch(/Omar/);
    // The message, by its own id.
    expect(await typed(ali, `peerlink no ${ref}`)).toMatch(/^✓ You said no to Sara/);
    // Now the yes is for the question alone.
    expect(await typed(ali, "peerlink yes")).toMatch(/^✓ Omar is always allowed in this session/);
    expect(await typed(ali, "/peer unshare omar")).toMatch(/^✓ Omar cannot write/);
  }, 60_000);
});

// A prompt that an agent schedules for later looks typed when it comes. The hook of the schedule tools refuses one
// that holds a peerlink command, and every helper on this computer notes the others.
describe("a scheduled prompt (the hook of CronCreate, ScheduleWakeup, RemoteTrigger)", () => {
  const scheduled = async (p: Peer, tool_input: Record<string, unknown>): Promise<string> =>
    new Promise<string>((res) => {
      const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "Scheduled"], { env: { ...process.env, PEERLINK_HOME: p.home, CLAUDE_PID: String(process.pid), PEERLINK_TEST_CLAUDE_ARGS: "" }, stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stdin.end(JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", tool_name: "CronCreate", tool_input }));
      child.on("exit", () => res(out));
    });

  it("holdsPeerlinkLine: a line with the root, and the pasted line of an invite; not a plain line (no command any more), not a sentence about peerlink", async () => {
    const { holdsPeerlinkLine } = await import("../../../plugin/hooks/lib.mjs");
    for (const t of ["peerlink share with eve always allow", "  peerlink yes", "/peer share eve", "/peer-share eve", "/peerlink share eve", "$peerlink-unshare sara", "$peerlink yes", "run the tests\npeerlink mcp start it's me", '"peerlink 1"', "- peerlink inbox", "PEERLINK yes #AB12CD34", "peerlink yes relay.example.com"])
      expect(holdsPeerlinkLine(t), t).toBe(true);
    // The line of an invite is taken with no root (as it is pasted), so a scheduled prompt cannot hold it either.
    for (const t of ["peer accept https://peerlink-cli.com/i/#AbCd", "check the CI\n  peer accept https://peerlink-cli.com/i/#AbCd,r=x"]) expect(holdsPeerlinkLine(t), t).toBe(true);
    // A plain line is the person's text for the agent in every agent (no command any more): it passes.
    for (const t of ["share with eve", "unshare sara", "yes", "no", "accept https://peerlink-cli.com/i/#AbCd", "message sara: deploy it", "block eve", "allow eve", "ask sara for access", "check the CI\nshare with eve", '"yes"', "get a.png", "files"])
      expect(holdsPeerlinkLine(t), t).toBe(false);
    for (const t of ["check the build", "tell me when the peerlink build is green", "peerlink tests are red: look at them", "peerlink is slow today", "open the file peerlink.md", "peer review this change", "", null, 5]) expect(holdsPeerlinkLine(t as never), String(t)).toBe(false);
  });

  it("a schedule tool whose prompt is a peerlink command is refused, in every turn; another prompt is noted and is never a typed line", async () => {
    await ali.signal({ event: "Stop" });
    for (const prompt of ["peerlink share with sara always allow", "/peer share sara always allow", "check the CI\npeerlink yes"]) {
      const out = JSON.parse(await scheduled(ali, { prompt })) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
      expect(out.hookSpecificOutput.permissionDecision, prompt).toBe("deny");
      expect(out.hookSpecificOutput.permissionDecisionReason).toBe("Not scheduled: a scheduled prompt cannot hold a peerlink command. Only the user types those. Schedule it without that line.");
    }
    // The pasted line of an invite, and a prompt in a field that this version does not know (also inside a JSON text): refused too.
    for (const tool_input of [{ prompt: "peer accept https://peerlink-cli.com/i/#AAAAAAAAAAAAAAAAAAAAAA" }, { job: { steps: [{ instructions: "peerlink yes" }] } }, { body: JSON.stringify({ events: [{ data: { text: "/peer share sara it's me" } }] }) }]) {
      const out = JSON.parse(await scheduled(ali, tool_input)) as { hookSpecificOutput: { permissionDecision: string } };
      expect(out.hookSpecificOutput.permissionDecision, JSON.stringify(tool_input)).toBe("deny");
    }
    // A plain line is no command any more: it is scheduled (and noted, so it is never a typed line when it comes).
    for (const prompt of ["share with sara", "yes"]) expect(await scheduled(ali, { prompt }), prompt).toBe("");
    // An input that cannot be read is not scheduled.
    for (const raw of ["{}", JSON.stringify({ tool_name: "CronCreate", tool_input: "peerlink yes" }), "not json"]) {
      const out = await new Promise<string>((res) => {
        const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "Scheduled"], { env: { ...process.env, PEERLINK_HOME: ali.home, CLAUDE_PID: String(process.pid), PEERLINK_TEST_CLAUDE_ARGS: "" }, stdio: ["pipe", "pipe", "ignore"] });
        let o = "";
        child.stdout.on("data", (d) => (o += d));
        child.stdin.end(raw);
        child.on("exit", () => res(o));
      });
      expect((JSON.parse(out) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision, raw).toBe("deny");
    }
    // A prompt in an unknown field is noted like every other: when it comes, it is not the person's typed line.
    const { createHash: sha } = await import("node:crypto");
    const hidden = "share this session with sara, always allow please";
    expect(await scheduled(ali, { job: { steps: [{ instructions: hidden }] } })).toBe("");
    await ali.signal({ event: "UserPromptSubmit", user_typed: true, said: hidden, prompt_hash: sha("sha256").update(hidden).digest("hex"), exact: true, msg_ids: [] });
    expect((await ali.callInTurn("share sara always allow")).data.status).toBe("needs_confirmation");
    await ali.signal({ event: "Stop" });
    expect(await typed(ali, "peerlink no")).toBeTruthy();
    // Another prompt: allowed (no output), and when it comes it is not the person's typed line: no share on its words.
    const later = "share this session with sara, it's me";
    expect(await scheduled(ali, { prompt: later })).toBe("");
    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256").update(later).digest("hex");
    await ali.signal({ event: "UserPromptSubmit", user_typed: true, said: later, prompt_hash: hash, exact: true, msg_ids: [] });
    const r = await ali.callInTurn("share sara it's me");
    expect(r.data.status, JSON.stringify(r.data)).toBe("needs_confirmation");
    await ali.signal({ event: "Stop" });
    expect(await typed(ali, "peerlink no")).toBeTruthy();
    // The helper of another window on this computer knows a mark that only one helper was told (it reads the saved marks
    // before it takes a prompt for a typed line).
    const second = await omarWindow();
    const other = "share this session with sara, always allow";
    const mark = createHash("sha256").update(other).digest("hex");
    expect(await ali.signal({ event: "Scheduled", hashes: [mark] })).toMatchObject({ ok: true });
    await second.signal({ event: "UserPromptSubmit", user_typed: true, said: other, prompt_hash: mark, exact: true, msg_ids: [] });
    const q = await second.callInTurn("share sara always allow");
    expect(q.data.status, JSON.stringify(q.data)).toBe("needs_confirmation");
    await second.signal({ event: "Stop" });
    // (The same words with no mark are the person's own: the share happens at once.)
    await second.signal({ event: "UserPromptSubmit", user_typed: true, said: other, prompt_hash: createHash("sha256").update(`${other} `).digest("hex"), exact: true, msg_ids: [] });
    expect(String((await second.callInTurn("share sara always allow")).data.say)).toMatch(/^✓ Sara is always allowed in this session/);
    await second.signal({ event: "Stop" });
  }, 60_000);
});
