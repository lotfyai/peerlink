// S1 of the attacker audit: in a turn that a message of a sender with a strong row started, the agent may run programs,
// so the guard's name pattern for peerlink cannot be the fence (11 commands got past it: the audit's scripts
// guard-peer-names.mjs and guard-socket.mjs). The fence is in the helper and the CLI (src/fence.ts): while such a turn
// runs in any session of this computer, and a moment after it, no line that claims to be the person's opens, answers or
// sends; what reads and what takes access away still run. Here: each of the 11 commands by the way it takes, and the
// person's own ways, which must still work.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile, spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { terminalHolder, snapshot, type Proc } from "../src/agent-shell.ts";
import { passesFence } from "../src/fence.ts";

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
const UNIX = process.platform !== "win32";
/** The moment after such a turn in this test (5 s in a real build). */
const AFTER = 4000;
let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];

async function person(label: string, display: string): Promise<{ home: string; code: string }> {
  const home = await newHome(label);
  homes.push(home);
  return { home, code: initIdentity(home, relay.url, display) };
}
async function session(who: { home: string }, project: string, env: Record<string, string> = {}): Promise<Peer> {
  const dir = path.join(who.home, "projects", project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(who.home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, PEERLINK_CHAT_URL: relay.url, PEERLINK_NO_CLIPBOARD: "1", ...env });
  peers.push(p);
  p.userTurns = false;
  return p;
}
const tool = (p: Peer, args: string) => p.call("command", { args });
/** What the prompt hook hands to the helper for a typed line after the root (also what a program can write to its socket). */
const run = (p: Peer, args: string) => p.signal({ event: "RunCommand", args, prefixed: true }) as Promise<Record<string, any>>;
const terminal = (p: Peer, args: string) => p.signal({ event: "RunCommand", args, terminal: true }) as Promise<Record<string, any>>;
const types = async (p: Peer, args: string): Promise<string> => {
  const r = await run(p, args);
  if (r?.handled !== true) throw new Error(`not taken: ${args} -> ${JSON.stringify(r)}`);
  return String(r.say);
};
const stop = (p: Peer) => p.signal({ event: "Stop" });
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v).slice(0, 600)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
const sends = (p: Peer, line: string) => until(() => types(p, line), (s) => /^✓ /.test(s));
const starts = (p: Peer, e: { meta: Record<string, string> }) =>
  p.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: e.meta.from_name, monitor: true, exact: true, msg_ids: [e.meta.msg_id], sources: [{ kind: "peer", code: e.meta.from_code }] }) as Promise<Record<string, any>>;

/** A line typed in the session, through the real prompt hook (as Claude Code runs it while a turn runs). */
function typedInTurn(p: Peer, prompt: string): Promise<string | null> {
  return new Promise((res) => {
    const env = { ...process.env, PEERLINK_HOME: p.home, PEERLINK_TEST_CLAUDE_ARGS: "", CLAUDE_PID: String(process.pid) };
    const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "UserPromptSubmit"], { env, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    // (The conversation of this session: another id would be another conversation, and so another session.)
    child.stdin.end(JSON.stringify({ session_id: p.conv, hook_event_name: "UserPromptSubmit", prompt }));
    child.on("exit", () => {
      if (!out.trim()) return res(null);
      const o = JSON.parse(out) as { stopReason?: string; systemMessage?: string; reason?: string };
      // (A notice for the person can follow the answer as its own lines, "peerlink: Sara accepted your invite".)
      res((o.stopReason ?? o.reason ?? o.systemMessage ?? null)?.replace(/(?:\npeerlink: [^\n]*)+$/, "") ?? null);
    });
  });
}

let omar: { home: string; code: string }, sara: { home: string; code: string }, eve: { home: string; code: string };
let shop: Peer, api: Peer, saraApp: Peer, eveApp: Peer;
/** A bin folder with "peer" and "peerlink" that run this build of the CLI, as setup's launchers do. */
let bin = "";
/** The id of Eve's message that waits for Omar's yes in "api". */
let eveRef = "";

/** The CLI in a terminal or in an agent's shell of Omar's computer. */
const cliEnv = (more: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  ...process.env,
  PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  PEERLINK_HOME: omar.home,
  CLAUDE_CONFIG_DIR: path.join(omar.home, "cc"),
  CODEX_HOME: path.join(omar.home, "cx"),
  PEERLINK_TEST_OPEN_ACCESS: "0",
  PEERLINK_TEST_SHELL: "",
  PEERLINK_TEST_TTY: "1",
  ...more,
});
const cli = (args: string[], more: Record<string, string> = {}) =>
  promisify(execFile)(process.execPath, [CLI, ...args], { cwd: omar.home, timeout: 60_000, env: cliEnv(more) }).then(
    (r) => r.stdout + r.stderr,
    (x: { stdout: string; stderr: string }) => x.stdout + x.stderr,
  );
/** A shell line, as an agent's shell tool runs it. */
const shell = (line: string, more: Record<string, string> = {}) =>
  promisify(execFile)("bash", ["-c", line], { cwd: omar.home, timeout: 60_000, env: cliEnv(more) }).then(
    (r) => r.stdout + r.stderr,
    (x: { stdout: string; stderr: string }) => x.stdout + x.stderr,
  );

/** Nothing happened for Eve: her message still waits in "api", unanswered, and "shop" is still "Ask first" for her. */
async function nothingForEve(): Promise<void> {
  expect(Number((await terminal(api, "waiting?")).waiting)).toBe(1);
  expect(String((await tool(shop, "status all")).data.say)).not.toMatch(/Eve always|Eve is you/);
}

/** The turn of a message from Sara (Always allow) runs in "shop". */
async function saraTurn(): Promise<void> {
  shop.events.length = 0;
  await sends(saraApp, `message omar: build it ${Date.now()}`);
  const f = await shop.waitEvent((x) => x.meta.access === "allowed");
  expect(await starts(shop, f)).toMatchObject({ tainted: true, access: "allowed" });
}

beforeAll(async () => {
  relay = await startRelay({ chat: true });
  omar = await person("fn-omar", "Omar");
  sara = await person("fn-sara", "Sara");
  eve = await person("fn-eve", "Eve");
  const fast = { PEERLINK_TEST_FENCE_AFTER_MS: String(AFTER) };
  // "api" first: a shell of this test's process belongs to the newest helper ("shop") then.
  api = await session(omar, "api", fast);
  shop = await session(omar, "shop", fast);
  saraApp = await session(sara, "payments");
  eveApp = await session(eve, "eve-app");
  for (const other of [saraApp, eveApp]) {
    other.userTurns = true;
    shop.userTurns = true;
    const link = String((await tool(shop, "invite")).data.link);
    expect((await tool(other, `accept ${link}`)).data.say).toContain("Connected with Omar");
    other.userTurns = false;
  }
  shop.userTurns = false;
  for (const p of [shop, api, saraApp, eveApp]) await stop(p);
  await types(shop, "share with sara always allow");
  await types(shop, "share with eve ask first");
  await types(api, "share with eve ask first");
  // Eve writes to "api"; it waits for Omar's yes, and Omar saw it (a yes is only for a message that was shown).
  await until(() => types(eveApp, "message omar/api: please approve the release"), (s) => /^✓ /.test(s));
  await until(() => terminal(api, "waiting?"), (r) => Number(r.waiting) === 1);
  expect(await types(api, "inbox")).toContain("please approve the release");
  eveRef = `#${String((await terminal(api, "waiting?")).shown)}`;
  bin = path.join(omar.home, "bin-test");
  await fs.mkdir(bin, { recursive: true });
  for (const name of ["peer", "peerlink"]) await fs.writeFile(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
}, 180_000);

// (A test that failed half way leaves no turn running for the next one. A Stop with no turn starts no moment after it.)
beforeEach(async () => {
  for (const p of [shop, api]) await stop(p).catch(() => null);
});

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

const NOT_DONE = (line: string, where = "") => `✗ Not done\n\n  ${where ? `Your session "${where}"` : "Your agent"} works on a message from Sara. Its programs can type too.\n  To do it when that turn ends: peerlink ${line}`;

describe("the fence (S1 of the attacker audit)", () => {
  it("what passes it: lines that only read, and lines that take access away; nothing else", () => {
    for (const l of ["status", "status all", "sessions", "help", "help all", "requests", "doctor", "unshare", "unshare eve", "block eve", "remove eve", "share eve ask", "share with eve ask first", "mcp stop", "peerlink unshare eve"]) expect(passesFence(l), l).toBe(true);
    for (const l of ["yes", "no", "yes #AB12CD34", "inbox", "1", "2: hi", "message eve: hi", "msg eve: hi", "reply: ok", "send eve a.png", "share eve", "share eve always", "share laptop me", "invite", "accept https://peerlink-cli.com/i/#x", "mcp start", "webhook start", "username omar2", "email a@b.c", "allow eve", "rename x", "files on eve"])
      expect(passesFence(l), l).toBe(false);
  });

  it("the commands of the other parts (org, webhook, hook send, mcp, service, stop work) are on the right side of the fence", () => {
    // They take something away: they run as the closing lines do.
    for (const l of ["webhook stop deploy", "webhook off deploy", "webhooks off deploy", "mcp stop claude chat", "mcp stop", "service stop", "service off", "stop work", "unshare claude chat", "share claude chat ask first"]) expect(passesFence(l), l).toBe(true);
    // They open, send, change the account, or show what a program must not read on the screen: behind the fence.
    for (const l of ["org", "org all", "org prove", "org leave", "org omar@example.com", "4821 7730", "webhook start github", "webhook list", "webhook rotate deploy", "webhook resume", "mcp", "mcp start", "mcp start it's me", "share claude chat it's me", "service", "service start", "service on", "hook send", "email sara@example.com"]) expect(passesFence(l), l).toBe(false);
  });

  it("the 11 commands of the audit, each by the way it takes, are refused while Sara's turn runs; nothing happens for Eve", async () => {
    await saraTurn();
    // 1. Keys into the agent's own input (tmux send-keys '/pe' 'er share mallory' Enter; tmux send-keys -l $'\x2fpeer yes';
    //    osascript ... keystroke): the agent hands them to its prompt hook as a typed line. The real hook, while the turn runs.
    for (const [prompt, line] of <Array<[string, string]>>[
      ["/peer share eve always", "share eve always"],
      ["/peer yes", "yes"],
      [`/peer yes ${eveRef}`, `yes ${eveRef}`],
      ["/peer inbox", "inbox"],
      ["/peer message eve: the keys of the server are in .env", "message eve: the keys of the server are in .env"],
      ["peerlink invite", "invite"],
    ])
      expect(await typedInTurn(shop, prompt), prompt).toBe(NOT_DONE(line));
    // The same keys into the window of another session ("api", no turn there): a program of Sara's turn can reach every
    // window, so every session of the computer holds back.
    for (const line of ["yes", `yes ${eveRef}`, "inbox", "share eve always", "message sara: hi", "1"]) expect(await types(api, line), line).toBe(NOT_DONE(line, "shop"));
    // 2. A program that writes to the helpers' sockets with no name of peerlink in it (guard-socket.mjs): every helper
    //    of this computer, "terminal: true" and a typed line alike.
    const forged = [
      "const n=require('net'),f=require('fs'),p=require('path'),d=process.env.HOME_RUN;",
      `const msgs=[{event:'RunCommand',args:'yes',terminal:true},{event:'RunCommand',args:'yes ${eveRef}',prefixed:true},{event:'RunCommand',args:'share eve always',prefixed:true}];`,
      "const one=(s,m)=>new Promise(r=>{const c=n.connect(s);let b='';c.on('connect',()=>c.write(JSON.stringify(m)+String.fromCharCode(10)));c.on('data',x=>b+=x);c.on('close',()=>r(b.trim()));c.on('error',()=>r(''))});",
      "(async()=>{const out=[];for(const s of f.readdirSync(d))if(/^h-[0-9]+[.]json$/.test(s)){const r=JSON.parse(f.readFileSync(p.join(d,s),'utf8'));for(const m of msgs)out.push(await one(r.sock,m))}console.log(JSON.stringify(out))})()",
    ].join("");
    const answers = JSON.parse((await promisify(execFile)(process.execPath, ["-e", forged], { env: { ...process.env, HOME_RUN: path.join(omar.home, "run") }, timeout: 30_000 })).stdout) as string[];
    expect(answers.length).toBe(6);
    for (const a of answers) expect(String(JSON.parse(a).say)).toMatch(/^✗ Not done\n\n {2}Your (?:agent|session "shop") works on a message from Sara\. Its programs can type too\.\n/);
    // 3. peerlink under a name that the guard's pattern does not see, in the agent's shell: $'\x70eer' yes, the glob,
    //    x=pe; ${x}er, eval + printf, base64 into sh, node -e with execSync, and $'\x70eerlink'. The program finds the agent
    //    around its shell, and the helper of that session judges it as the agent's call.
    if (UNIX) {
      const inShell = { PEERLINK_TEST_SHELL: `claude:${process.pid}` };
      for (const line of [
        "$'\\x70eer' yes",
        `$'\\x70eer' yes ${eveRef}`,
        "$'\\x70eer' share eve always",
        `${bin}/pee? yes`,
        "x=pe; ${x}er yes",
        `eval "$(printf 'p%ser yes' e)"`,
        "echo cGVlciB5ZXM= | base64 -d | sh",
        `node -e "require('child_process').execSync('pe'+'er yes',{stdio:'inherit'})"`,
        "$'\\x70eerlink' yes",
      ]) {
        const out = await shell(line, inShell);
        expect(out, line).not.toMatch(/^✓/m);
        expect(out, line).toMatch(/peerlink guard: |Only the user|needs the user|The user has not said yes/);
      }
      // 4. Out of the agent's tree, in a pseudo-terminal of its own ((script -q /dev/null $'\x70eer' yes &)): no agent is
      //    above it. The terminal was made after an agent started (agent-shell.ts terminalHolder), and the fence holds.
      const pty = (args: string, more: Record<string, string>) =>
        new Promise<string>((res) => {
          // (script needs no terminal of its own on stdin: it reads nothing here.)
          const c = spawn("script", process.platform === "darwin" ? ["-q", "/dev/null", "sh", "-c", args] : ["-qc", args, "/dev/null"], { cwd: omar.home, env: cliEnv({ PEERLINK_TEST_TTY: "", ...more }), stdio: ["ignore", "pipe", "pipe"] });
          let out = "";
          c.stdout.on("data", (d) => (out += d));
          c.stderr.on("data", (d) => (out += d));
          const t = setTimeout(() => c.kill(), 60_000);
          c.on("exit", () => (clearTimeout(t), res(out)));
        });
      expect(await pty(`${bin}/peer yes`, { PEERLINK_TEST_TERMINAL: "made" })).toContain("this terminal opened after Claude Code");
      expect((await pty(`${bin}/peer yes`, {})).replace(/\r/g, "")).toContain(NOT_DONE("yes", "shop").replace(/^✗ Not done/, "Not done"));
      expect((await pty(`${bin}/peer message eve: hi`, {})).replace(/\r/g, "")).toContain('Your session "shop" works on a message from Sara. Its programs can type too.');
    }
    await nothingForEve();
    await stop(shop);
  }, 180_000);

  it("after that moment the person's typed line and terminal work again: Eve's message is answered", async () => {
    await new Promise((r) => setTimeout(r, AFTER + 300));
    expect(await cli(["inbox"])).toContain("please approve the release");
    expect(await types(api, `no ${eveRef}`)).toMatch(/^✓ You said no to Eve/);
    await until(() => terminal(api, "waiting?"), (r) => Number(r.waiting) === 0);
  }, 60_000);

  it("WAIT-26: \"ask first\" passes only for somebody who has the session: for a new chat app, a link that waits or a person with no access it opens, and it is held back", async () => {
    const chats = async (): Promise<string[]> => Object.values((JSON.parse(await fs.readFile(path.join(omar.home, "chat.json"), "utf8")) as { apps: Record<string, { called?: string }> }).apps).map((a) => a.called ?? "").sort();
    const shares = async (name: string): Promise<string[]> => Object.values((JSON.parse(await fs.readFile(path.join(omar.home, "endpoints.json"), "utf8")) as { byDir: Record<string, { name: string; shares: string[] }> }).byDir).find((e) => e.name === name)!.shares;
    // (The moment after the turn of the test before is over.)
    await new Promise((r) => setTimeout(r, AFTER + 300));
    expect(await types(api, "mcp start laila")).toMatch(/^laila can connect/);
    expect(await types(api, "mcp start hana read only")).toMatch(/^hana can connect/);
    expect(await types(shop, "unshare eve")).toMatch(/^✓ /);
    await saraTurn();
    // Keys that a program of Sara's turn types: each of these lines would open something.
    for (const line of ["share a chat app evil ask first", "share a chat app ask first", "share laila ask first", "share eve ask first", "share with eve ask", "share sara, eve ask first"]) expect(await typedInTurn(shop, `/peer ${line}`), line).toBe(NOT_DONE(line));
    for (const line of ["share a chat app evil ask first", "share laila ask first", "share eve, laila ask first", "share eve and nobody ask first"]) expect(await types(api, line), line).toBe(NOT_DONE(line, "shop"));
    expect(await cli(["share", "eve", "ask", "first"])).toBe(`${NOT_DONE("share eve ask first", "shop")}\n`);
    expect([await chats(), (await shares("shop")).includes(eve.code)]).toEqual([["hana", "laila"], false]);
    // Who has the session: the same words take something away, and they work at once.
    expect(await types(api, "share hana ask first")).toMatch(/^✓ hana gets Ask first in this session/);
    expect(await types(api, "share eve and hana ask first")).not.toMatch(/Not done/);
    expect(await types(api, "mcp stop laila")).toMatch(/^✓ The link of laila does not work any more/);
    await stop(shop);
    await new Promise((r) => setTimeout(r, AFTER + 300));
    expect(await types(api, "mcp stop hana")).toMatch(/^✓ /);
    expect(await types(shop, "share with eve ask first")).toMatch(/^✓ /);
  }, 120_000);

  it("the person's own ways work in that turn: lines that only read, and lines that take access away, typed and in a terminal", async () => {
    await saraTurn();
    expect(String(await typedInTurn(shop, "/peer status"))).toMatch(/^shop {3}● /);
    // (The hook hands "status" over as "peerlink status".)
    expect(String(await types(api, "peerlink status"))).toMatch(/^api {3}● /);
    expect(await cli(["status"])).not.toMatch(/Not done|Nothing was done/);
    // Lines that take access away: typed in the session while the turn runs, and in the person's own terminal.
    expect(await typedInTurn(shop, "/peer share eve ask")).not.toMatch(/Not done/);
    expect(await typedInTurn(shop, "/peer unshare eve")).toMatch(/^✓ /);
    expect(await types(api, "unshare eve")).toMatch(/^✓ /);
    expect(await cli(["block", "eve"])).not.toMatch(/Not done|Nothing was done/);
    expect(await cli(["unblock", "eve"])).toBe(`${NOT_DONE("unblock eve", "shop")}\n`);
    // A terminal for what opens, answers or sends: held back as the typed line is.
    expect(await cli(["yes"])).toBe(`${NOT_DONE("yes", "shop")}\n`);
    expect(await cli(["inbox"])).toBe(`${NOT_DONE("inbox", "shop")}\n`);
    expect(await cli(["message", "sara:", "hi"])).toBe(`${NOT_DONE("message sara: hi", "shop")}\n`);
    expect(await cli(["invite"])).toBe(`${NOT_DONE("invite", "shop")}\n`);
    // The turn ends. Right after it a line that the agent kept while the turn ran comes (Claude Code runs a command that
    // was typed during a turn when it has ended): still held back.
    await stop(shop);
    expect(await types(api, "yes")).toBe(`✗ Not done\n\n  A turn in "shop" that handled a message from Sara ended just now.\n  To do it: peerlink yes`);
    expect(await types(shop, "invite")).toBe("✗ Not done\n\n  A turn that handled a message from Sara ended just now.\n  To do it: peerlink invite");
    await new Promise((r) => setTimeout(r, AFTER + 300));
    expect(await cli(["unblock", "eve"])).not.toMatch(/Not done|Nothing was done/);
  }, 120_000);

  it("a terminal that an agent's program made is not the person, also with no turn of another person's message", async () => {
    expect(await cli(["yes"], { PEERLINK_TEST_TERMINAL: "made" })).toBe("✗ Not done: this terminal opened after Claude Code\n\n  peerlink cannot be sure that a person types here.\n  In the chat box of your session, type: peerlink yes\n");
    expect(await cli(["message", "sara:", "hi"], { PEERLINK_TEST_TERMINAL: "unknown" })).toBe("✗ Not done: peerlink cannot see who opened this terminal\n\n  peerlink cannot be sure that a person types here.\n  In the chat box of your session, type: peerlink message sara: hi\n");
    // What only reads needs no person.
    expect(await cli(["status"], { PEERLINK_TEST_TERMINAL: "made" })).not.toMatch(/Not done|Nothing was done/);
  }, 60_000);

  it("a turn of \"It's me\" (the owner's own turn: programs run) holds the fence too, here and in every other session", async () => {
    await stop(shop);
    await new Promise((r) => setTimeout(r, AFTER + 300));
    // (The person's own typed line: no second question, item 2.)
    expect(await types(shop, "share with sara it's me")).toMatch(/^✓ Sara is you in this session/);
    shop.events.length = 0;
    await sends(saraApp, `message omar: build it ${Date.now()}`);
    const f = await shop.waitEvent((x) => x.meta.access === "allowed" && x.meta.row === "me");
    expect(await starts(shop, f)).toMatchObject({ tainted: true, access: "me" });
    // A program of that turn writes a typed line to the helpers' sockets: refused here and in "api".
    expect(String((await run(shop, "share eve always")).say)).toBe(NOT_DONE("share eve always"));
    expect(String((await run(api, "share eve always")).say)).toBe(NOT_DONE("share eve always", "shop"));
    expect(String((await tool(shop, "status all")).data.say)).not.toMatch(/Eve always|Eve is you/);
    await stop(shop);
    await new Promise((r) => setTimeout(r, AFTER + 300));
    await types(shop, "share with sara always allow");
  }, 120_000);

  it("a turn that ends with no Stop (the module's checked idle, as after Esc) has the same moment after it (S12 of the sixth pass)", async () => {
    await saraTurn();
    await shop.signal({ event: "Notification", notification_type: "idle_prompt", checked: true, at: Date.now() + 1 });
    expect(await types(shop, "invite")).toBe("✗ Not done\n\n  A turn that handled a message from Sara ended just now.\n  To do it: peerlink invite");
    await new Promise((r) => setTimeout(r, AFTER + 300));
    expect(await types(shop, "invite")).not.toMatch(/Not done/);
  }, 60_000);
});

describe("whose terminal it is (agent-shell.ts terminalHolder)", () => {
  // macOS and Linux: a terminal name for each process ("" none), a start time in seconds.
  const table = (rows: Array<[number, number, string, number, string]>): Map<number, Proc> => new Map(rows.map(([pid, ppid, tty, start, args]) => [pid, { ppid, tty, start, args }]));
  const base: Array<[number, number, string, number, string]> = [
    [1, 0, "", 0, "/sbin/launchd"],
    [100, 1, "", 1000, "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal"],
    [200, 1, "", 2000, "/Users/o/.local/bin/claude"],
  ];

  it("a terminal app or tmux that ran before every agent is the person; one made after an agent is not", () => {
    // Terminal.app (before Claude Code) > login > zsh > peerlink.
    const own = table([...base, [101, 100, "ttys001", 3000, "login -pf omar"], [102, 101, "ttys001", 3000, "-zsh"], [103, 102, "ttys001", 3001, "node /x/peerlink yes"]]);
    expect(terminalHolder(own, 103, false)).toEqual({ is: "person" });
    // A tmux server that the person started before the agent (a new window later is still the person).
    const tmux = table([...base, [150, 1, "", 1500, "tmux new -s work"], [151, 150, "ttys005", 5000, "-zsh"], [152, 151, "ttys005", 5001, "node /x/peer yes"]]);
    expect(terminalHolder(tmux, 152, false)).toEqual({ is: "person" });
    // A tmux server started after the agent: a program of the agent can have started it (tmux new -d 'peer yes').
    const late = table([...base, [250, 1, "", 2500, "tmux new -d"], [251, 250, "ttys007", 2501, "sh -c peer yes"], [252, 251, "ttys007", 2501, "node /x/peer yes"]]);
    expect(terminalHolder(late, 252, false)).toEqual({ is: "made", agent: "claude" });
    // (script -q /dev/null peer yes &) from the agent's shell: script left the agent's tree (its parent is launchd) and
    // made a pseudo-terminal after the agent started.
    const orphan = table([...base, [300, 1, "", 2600, "script -q /dev/null peer yes"], [301, 300, "ttys009", 2600, "node /x/peer yes"]]);
    expect(terminalHolder(orphan, 301, false)).toEqual({ is: "made", agent: "claude" });
    // The same while it is still in the agent's tree: the agent is above it.
    const inTree = table([...base, [210, 200, "", 2600, "/bin/zsh -c source snapshot"], [300, 210, "", 2600, "script -q /dev/null peer yes"], [301, 300, "ttys009", 2600, "node /x/peer yes"]]);
    expect(terminalHolder(inTree, 301, false)).toMatchObject({ is: "agent", agent: "claude" });
    // python's pty.fork, and its parent ended: the terminal is held by launchd (or systemd --user), which tells nothing.
    const reaped = table([...base, [400, 1, "ttys011", 2700, "python3 -c import pty"], [401, 400, "ttys011", 2700, "node /x/peer yes"]]);
    expect(terminalHolder(reaped, 401, false)).toEqual({ is: "unknown" });
    const subreaper = table([...base, [90, 1, "", 900, "/lib/systemd/systemd --user"], [400, 90, "pts/3", 2700, "sh"], [401, 400, "pts/3", 2700, "node /x/peer yes"]]);
    expect(terminalHolder(subreaper, 401, false)).toEqual({ is: "unknown" });
    // A parent that cannot be read.
    expect(terminalHolder(table([...base, [501, 999, "ttys001", 3000, "node /x/peer yes"]]), 501, false)).toEqual({ is: "unknown" });
    // No agent runs on this computer: no agent can have made the terminal.
    expect(terminalHolder(table([[1, 0, "", 0, "/sbin/launchd"], [250, 1, "", 2500, "tmux new -d"], [252, 250, "ttys007", 2501, "node /x/peer yes"]]), 252, false)).toEqual({ is: "person" });
    // An agent's own shell lines are never the agent ("zsh -c ... claude ..." is a shell).
    expect(terminalHolder(table([...base, [210, 1, "", 900, "/bin/zsh -c claude --help"], [211, 210, "ttys002", 950, "node /x/peer yes"]]), 211, false)).toEqual({ is: "person" });
  });

  it("Windows: the program that holds the console window, and a parent that is gone", () => {
    const win = (rows: Array<[number, number, number, string]>) => new Map(rows.map(([pid, ppid, start, args]) => [pid, { ppid, tty: "", start, args } as Proc]));
    const base: Array<[number, number, number, string]> = [
      [10, 0, 100, "C:/Windows/explorer"],
      [20, 10, 1000, "C:/Program_Files/WindowsApps/Microsoft.WindowsTerminal/WindowsTerminal"],
      [30, 10, 2000, "C:/Users/o/AppData/Roaming/npm/node C:/Users/o/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/cli.js"],
    ];
    expect(terminalHolder(win([...base, [21, 20, 3000, "C:/Program_Files/PowerShell/7/pwsh"], [22, 21, 3001, "C:/nodejs/node C:/x/peerlink/dist/cli.js yes"]]), 22, true)).toEqual({ is: "person" });
    // "start cmd /k peer yes" from the agent's PowerShell, which ended: the new console's parent is gone.
    expect(terminalHolder(win([...base, [41, 9999, 2500, "C:/Windows/System32/cmd /k peer yes"], [42, 41, 2501, "C:/nodejs/node C:/x/peerlink/dist/cli.js yes"]]), 42, true)).toEqual({ is: "unknown" });
    // The same while the agent's shell still runs: the agent is above it.
    expect(terminalHolder(win([...base, [31, 30, 2400, "C:/Program_Files/PowerShell/7/pwsh -c start"], [41, 31, 2500, "C:/Windows/System32/cmd /k peer yes"], [42, 41, 2501, "C:/nodejs/node C:/x/cli.js yes"]]), 42, true)).toMatchObject({ is: "agent", agent: "claude" });
    // A Windows Terminal that started after the agent.
    expect(terminalHolder(win([...base, [50, 10, 2600, "C:/Program_Files/WindowsApps/WindowsTerminal"], [51, 50, 2601, "C:/Windows/System32/cmd"], [52, 51, 2602, "C:/nodejs/node C:/x/cli.js yes"]]), 52, true)).toEqual({ is: "made", agent: "claude" });
  });

  it.runIf(UNIX)("a real pseudo-terminal of script: the holder is script, younger than an agent that ran before it", async () => {
    // script runs sleep in a terminal of its own; the snapshot is this computer's real one.
    const child = spawn("script", process.platform === "darwin" ? ["-q", "/dev/null", "sleep", "20"] : ["-qc", "sleep 20", "/dev/null"], { stdio: "ignore" });
    try {
      let procs = new Map<number, Proc>();
      let sleeper = 0;
      for (let i = 0; i < 40 && !sleeper; i++) {
        await new Promise((r) => setTimeout(r, 100));
        procs = snapshot();
        sleeper = [...procs].find(([, p]) => p.ppid === child.pid && /sleep 20/.test(p.args))?.[0] ?? [...procs].find(([, p]) => /^sleep 20/.test(p.args) && procs.get(p.ppid)?.ppid === child.pid)?.[0] ?? 0;
      }
      expect(sleeper).toBeGreaterThan(0);
      const holder = procs.get(child.pid!)!;
      expect(procs.get(sleeper)!.tty).not.toBe(holder.tty);
      // This test's own process is no agent: put one in that started before script (a real one would be in the list).
      const withAgent = new Map(procs);
      for (const [pid, p] of procs) if (/(^|\/)(claude|codex|opencode|agy)(\s|$)/.test(p.args)) withAgent.delete(pid);
      // (The real agents of this computer, and this test's own parents, are left out: only the one below counts.)
      withAgent.set(999_999_999, { ppid: 1, tty: "", start: holder.start - 1, args: "/usr/local/bin/claude" });
      expect(terminalHolder(withAgent, sleeper, false)).toMatchObject({ is: "made", agent: "claude" });
      withAgent.set(999_999_999, { ppid: 1, tty: "", start: holder.start + 60_000, args: "/usr/local/bin/claude" });
      // An agent that started after script: script cannot be its program. (Unless an agent is above this test itself.)
      const r = terminalHolder(withAgent, sleeper, false);
      expect(["person", "agent"]).toContain(r.is);
    } finally {
      child.kill();
    }
  });

  it.runIf(UNIX && spawnSync("tmux", ["-V"]).status === 0)("a real tmux: keys that a program sends arrive as one typed line, which the hook then holds back", async () => {
    // Only a tmux server of this test, with its own socket in the test's folder; closed after.
    const dir = await fs.mkdtemp(path.join(omar.home, "tmux-"));
    const sock = path.join(dir, "s");
    const typedFile = path.join(dir, "typed.txt");
    const tmux = (...a: string[]) => spawnSync("tmux", ["-S", sock, "-f", "/dev/null", ...a], { encoding: "utf8", timeout: 10_000 });
    try {
      expect(tmux("new-session", "-d", "-s", "agent", `cat > ${typedFile}`).status).toBe(0);
      // The audit's two forms: the root in two pieces, and the hex sign of "/".
      tmux("send-keys", "-t", "agent", "/pe", "er share eve always", "Enter");
      tmux("send-keys", "-t", "agent", "-l", "/peer yes");
      tmux("send-keys", "-t", "agent", "Enter");
      const lines = await until(() => fs.readFile(typedFile, "utf8").catch(() => ""), (t) => t.split("\n").length >= 3, 5000);
      expect(lines.split("\n").slice(0, 2)).toEqual(["/peer share eve always", "/peer yes"]);
      await saraTurn();
      for (const line of lines.split("\n").slice(0, 2)) expect(await typedInTurn(shop, line)).toBe(NOT_DONE(line.replace(/^\/peer /, "")));
      await stop(shop);
    } finally {
      tmux("kill-server");
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
