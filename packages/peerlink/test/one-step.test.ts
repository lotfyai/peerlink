// Phase 2 of the design review: the model acts in one step (the command tool, no skill first), and more
// actions run as scripts: reply, file sends, access answers, doctor, and the same words in the terminal.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promises as fs, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI, initIdentity, newHome, startPeer, type Peer, shareBoth } from "./fixtures/peer.ts";
import { INSTRUCTIONS, WOKEN_RULES, instructionsFor } from "../src/server.ts";

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];

interface Person {
  home: string;
  code: string;
}
async function person(label: string, display: string): Promise<Person> {
  const home = await newHome(label);
  homes.push(home);
  return { home, code: initIdentity(home, relay.url, display) };
}
const projectOf = (who: Person, project: string) => path.join(`${who.home}-projects`, project);
async function session(who: Person, project: string): Promise<Peer> {
  const dir = projectOf(who, project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(who.home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
  peers.push(p);
  return p;
}
const cmd = async (p: Peer, args: string) => p.call("command", { args });
/** The hook fast path between turns (Claude Code sends Stop at the end of each turn). */
async function fast(p: Peer, args: string): Promise<{ handled: boolean; say?: string }> {
  await p.signal({ event: "Stop" });
  return (await p.signal({ event: "RunCommand", args })) as { handled: boolean; say?: string };
}
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

let ali: Person, sara: Person;
let aliApp: Peer, payments: Peer, web: Peer;

beforeAll(async () => {
  relay = await startRelay();
  ali = await person("1ali", "Ali");
  sara = await person("1sara", "Sara");
  aliApp = await session(ali, "ali-app");
  payments = await session(sara, "payments");
  web = await session(sara, "web");
  const inv = await cmd(aliApp, "invite sara");
  expect((await cmd(payments, `accept ${String(inv.data.link)}`)).isError).toBe(false);
  await shareBoth(aliApp, "sara", payments, "ali");
  await until(() => cmd(aliApp, "status").then((r) => String(r.data.say)), (s) => s.includes("sara/payments"));
}, 120_000);

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("the instructions fit in what Claude Code keeps (d79f704f)", () => {
  it("the part before \"Details.\" is under 4000 signs (Claude Code 2.1.353 cuts MCP instructions at 4096), and it names every command word", () => {
    const head = INSTRUCTIONS.split("\n\nDetails. ")[0]!;
    expect(head.length).toBeLessThan(4000);
    expect(INSTRUCTIONS.includes("\n\nDetails. "), "the split mark").toBe(true);
    // (Each command word starts a quoted form: "accept LINK", "message NAME: TEXT", ...)
    const words = ["invite", "accept ", "invite off", "message ", "reply ", "share ", "unshare ", "mcp start", "mcp", "webhook start", "webhook test ", "webhook off ", "inbox", "sessions", "status", "doctor", "help", "rename ", "block", "unblock", "remove ", "ask ", "allow", "deny ", "org", "service", "username"];
    for (const w of words) expect(head, w).toContain(`"${w}`);
    // What a session that peerlink woke reads is the same head.
    expect(WOKEN_RULES.endsWith(head)).toBe(true);
    // (5704adb6: Claude Code shows "<" as "&lt;" in the instructions: the head names its parts in plain words, NAME, TEXT,
    // LINK, PATH. And a step of an answer that does what the user asked is the agent's own call.)
    expect(head).not.toContain("<");
    for (const w of ['"message NAME: TEXT"', '"accept LINK"', "@PATH", '"reply NAME: TEXT"']) expect(head, w).toContain(w);
    expect(head).toContain("call the command tool with it yourself; peerlink asks the user where it must");
  });
});

describe("the model acts in one step", () => {
  it("no skill first: the instructions, the session-start note and the skills send every agent to the command tool", () => {
    expect(INSTRUCTIONS).not.toMatch(/skill FIRST|Skill tool/);
    expect(INSTRUCTIONS).toContain("call the command tool at once (no skill, no tool search)");
    expect(instructionsFor("claude-code")).toBe(INSTRUCTIONS);
    expect(instructionsFor("codex")).toBe(INSTRUCTIONS);
    const signal = readFileSync(path.join(ROOT, "plugin", "hooks", "signal.mjs"), "utf8");
    expect(signal).toContain("call the peerlink command tool directly with that form, in one step (no skill and no tool search first)");
    expect(signal).not.toContain("use the matching peerlink skill");
    // A skill named "peerlink" takes the place of the command /peerlink, and the answer is a stopped prompt again.
    expect(readdirSync(path.join(ROOT, "plugin", "skills"))).not.toContain("peerlink");
    for (const d of readdirSync(path.join(ROOT, "plugin", "skills"))) {
      expect(readFileSync(path.join(ROOT, "plugin", "skills", d, "SKILL.md"), "utf8"), d).toContain("disable-model-invocation: true");
    }
  });
});

describe("more actions as scripts", () => {
  it("reply <name>: <text> answers the last message from that person, in one step or with no model", async () => {
    const first = await cmd(aliApp, "message sara: are the payment tests green?");
    if (first.data.status === "needs_confirmation") {
      await aliApp.signal({ event: "Stop", last: first.data.say }); // the agent shows the question
      expect((await fast(aliApp, "yes")).handled).toBe(true);
    }
    const got = await payments.waitEvent((e) => e.content === "are the payment tests green?");
    // read_held's next step names the new command.
    const back = await cmd(payments, "reply ali: yes, all green");
    expect(back.data.status, back.text).toBe("delivered");
    const e = await aliApp.waitEvent((x) => x.content === "yes, all green");
    expect(e.meta.reply_to).toBe(got.meta.msg_id);
    // The same with no model (the fast path), only when there is a message to answer.
    const f = await fast(payments, "reply ali: and the build too");
    expect(f.handled).toBe(true);
    expect(f.say).toMatch(/^✓ Sent to /);
    expect((await fast(payments, "reply bob: hi")).handled).toBe(false);
    expect((await fast(web, "reply ali: hi")).handled).toBe(false); // no message from Ali in this session
    expect((await cmd(web, "reply ali: hi")).text).toContain("This session has no message from ali to answer");
  }, 60_000);

  it("a contact with two shared sessions: peerlink finds the one that answered here, and the answer names it (item 7)", async () => {
    expect((await cmd(web, "share with ali always allow")).isError).toBe(false);
    await until(() => cmd(aliApp, "status").then((r) => String(r.data.say)), (s) => s.includes("sara/web"));
    const r = await cmd(aliApp, "message sara: lunch at 1?");
    expect(String(r.data.say), r.text).toMatch(/^✓ Sent to sara\/payments/);
    const f = await fast(aliApp, "message sara: lunch at 2?");
    expect(f.say).toMatch(/^✓ Sent to sara\/payments/);
  }, 60_000);

  it("a file goes with a message: @path sends it with no model; a path that names no file sends nothing", async () => {
    await fs.writeFile(path.join(projectOf(ali, "ali-app"), "notes.md"), "# notes\n");
    const f = await fast(aliApp, "message sara: the notes @notes.md");
    expect(f.handled, f.say).toBe(true);
    expect(f.say).toMatch(/^✓ Sent to sara\/\S+\n\n  With notes\.md \(8 bytes\)\./);
    expect((await fast(aliApp, "message sara: the notes @missing.md")).say).toBe("✗ Not sent\n\n  missing.md is not a file here.\n  To send it: peerlink message sara: <text> @<full path>");
  }, 60_000);

});

describe("the same words in the terminal", () => {
  const cli = async (args: string[], extra: Record<string, string> = {}) => {
    try {
      const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { env: { ...process.env, PEERLINK_HOME: ali.home, PEERLINK_NAME: "terminal", ...extra }, timeout: 30_000 });
      return { code: 0, out: stdout, err: stderr };
    } catch (e) {
      const x = e as { code: number; stdout: string; stderr: string };
      return { code: x.code, out: x.stdout, err: x.stderr };
    }
  };

  it("a script (no terminal, no agent around it) cannot send, invite, accept or share; reading works", async () => {
    for (const args of [["message", "sara:", "hi"], ["invite", "omar"], ["accept", "https://peerlink-cli.com/i/#AbCdEfGhIjKlMnOpQrStUv"], ["share", "with", "sara"]]) {
      const r = await cli(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.err, args.join(" ")).toMatch(args[0] === "share" ? /belongs to one session[\s\S]*In the chat box of that session, type: peerlink share with sara\n$/ : /needs a person\n\n {2}A script or another program runs it here\.\n {2}In your own terminal or chat box, type: peerlink /);
    }
    const req = await cli(["requests"]);
    expect(req.code, req.err).toBe(0);
  }, 60_000);

  it("a person at a terminal: peerlink message sara: <text> sends with the session's checks", async () => {
    const r = await cli(["message", "sara:", "from", "the", "terminal"], { PEERLINK_TEST_TTY: "1" });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/Sent|To answer: peerlink yes|Type its number|shared/);
  }, 60_000);

  it("a closed session: the terminal says that nothing was sent, and the command ends with 1 (a script can see it)", async () => {
    await payments.close();
    await new Promise((done) => setTimeout(done, 500));
    const r = await cli(["message", "sara/payments:", "are", "you", "there"], { PEERLINK_TEST_TTY: "1" });
    expect(r.out).toContain("Not sent: sara/payments is closed");
    expect(r.out).toContain("Nothing waits anywhere.");
    expect(r.code, r.err).toBe(1);
  }, 60_000);
});
