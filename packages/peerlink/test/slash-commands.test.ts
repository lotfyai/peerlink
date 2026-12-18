// Every slash command of the list (/peerlink-<name>, in Codex $peerlink-<name>) runs through the real hook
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

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];

async function session(label: string, display: string, project: string): Promise<Peer> {
  const home = await newHome(label);
  homes.push(home);
  initIdentity(home, relay.url, display);
  const dir = path.join(`${home}-projects`, project);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "a.md"), "# hello\n");
  const p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir }, { cwd: dir });
  peers.push(p);
  return p;
}
const cmd = async (p: Peer, args: string) => p.call("command", { args });

/** The typed line through the hook, as Claude Code runs it: peerlink's text for the person, or null when the line goes to the model. */
async function typed(p: Peer, prompt: string): Promise<string | null> {
  const raw = await hook(p, prompt);
  if (!raw.trim()) return null;
  const o = JSON.parse(raw) as { stopReason?: string; systemMessage?: string; reason?: string };
  return o.stopReason ?? o.systemMessage ?? o.reason ?? null;
}

/** Everything that the hook prints for a typed line (also what it hands to the model). */
async function hook(p: Peer, prompt: string): Promise<string> {
  await p.signal({ event: "Stop" });
  return new Promise<string>((res) => {
    const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "UserPromptSubmit"], { env: { ...process.env, PEERLINK_HOME: p.home, CLAUDE_PID: String(process.pid), PEERLINK_TEST_CLAUDE_ARGS: "" }, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stdin.end(JSON.stringify({ session_id: "s", hook_event_name: "UserPromptSubmit", prompt }));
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
    for (const name of Object.keys(SLASH)) {
      const say = await typed(ali, `/peerlink-${name}`);
      expect(say, `/peerlink-${name} went to the model`).not.toBeNull();
      expect(say!.trim().length, `/peerlink-${name}`).toBeGreaterThan(10);
      expect(say, `/peerlink-${name}`).not.toMatch(mistakes);
    }
    // What each of the commands that need more shows first.
    expect(await typed(ali, "/peerlink-message")).toMatch(/^Who gets the message\?\n\n +1 {2}sara\/payments/);
    expect(await typed(ali, "/peerlink-task")).toMatch(/^Who gets the task\?/);
    expect(await typed(ali, "/peerlink-send")).toBe("Send which file, and to whom?\n\n  To send one: peerlink send <name> the file <path>");
    expect(await typed(ali, "/peerlink-ask")).toBe("Ask whom for access?\n\n  To ask a contact for one of their sessions: peerlink ask <name>");
    expect(await typed(ali, "/peerlink-reply")).toMatch(/^✗ Nothing to answer\n\n {2}This session has no message that waits for an answer\./);
    expect(await typed(ali, "/peerlink-accept")).toMatch(/^Paste the invite link after the word accept/);
    expect(await typed(ali, "/peerlink-rename")).toMatch(/^This session is called ali-app/);
    expect(await typed(ali, "/peerlink-help")).toMatch(/^All commands, with the word peerlink before them/);
    expect(await typed(ali, "/peerlink-status")).toMatch(/^ali-app {3}● online/);
    expect(await typed(ali, "/peerlink-sessions")).toMatch(/^Sessions\n\n {2}Shared with you:\n {4}sara\/payments/);
    expect(await typed(ali, "/peerlink-share")).toMatch(/^Share "ali-app" with whom\?[\s\S]*A chat app \(Claude, ChatGPT\)[\s\S]*A service \(GitHub, Stripe, a script\)/);
  }, 240_000);

  it("with words, in the forms a person types: each one does its work", async () => {
    const forms: Array<[string, RegExp]> = [
      ["/peerlink-status all", /Contacts: +Sara/],
      ["/peerlink-help message", /^All commands/],
      ["/peerlink-sessions sara", /sara\/payments/],
      // Share with no row: one question with the three rows; the number chooses the row.
      ["/peerlink-share sara", /^How can Sara use "ali-app"\?\n\n +1 {2}Ask first: .*\n +2 {2}Always allow: .*\n +3 {2}It's me: /],
      ["peerlink 1", /^✓ Sara can write to this session\n\n {2}Ask first: each message waits for your yes\./],
      ["/peerlink-unshare sara", /^✓ Sara cannot write to this session any more/],
      ["/peerlink-share with sara", /^How can Sara use "ali-app"\?/],
      ["peerlink 2", /^✓ Sara is always allowed in this session/],
      // The row in the line: no question.
      ["/peerlink-share sara ask first", /^✓ Sara can write to this session\n\n {2}Ask first: each message waits for your yes\./],
      ["/peerlink-share with sara it's me", /^✓ Sara is you in this session/],
      ["/peerlink-share sara always allow", /^✓ Sara is always allowed in this session/],
      ["/peerlink-inbox", /^No message waits for your yes/],
      ["/peerlink-ask sara", /^✓ Sara is asked for access/],
      ["/peerlink-send sara the file a.md", /^✓ a\.md sent to Sara/],
      ["/peerlink-send a.md to sara", /^✓ a\.md sent to Sara/],
      ["/peerlink-send sara a.md", /^✓ a\.md sent to Sara/],
      ["/peerlink-message sara/payments: hi", /^✓ Sent to sara\/payments/],
      // No name: the one this conversation wrote to last, also for a long text.
      ["/peerlink-message good, please serve it to a local port for me and tell me the address", /^✓ Sent to sara\/payments/],
      ["peerlink message thanks", /^✓ Sent to sara\/payments/],
      ["/peerlink-task sara: say hi", /^✓ Task sent to sara\/payments/],
      ["/peerlink-webhook start", /^Which service sends the events\?/],
      // The share list has everybody who can get this session: a chat app and a service too.
      ["/peerlink-share with webhook", /^Which service sends the events\?/],
      ["/peerlink-share with mcp", /^How can your chat app use "/],
      ["/peerlink-mcp stop", /No chat app can ask this session/],
      ["/peerlink-webhook list", /^You have no webhooks/],
      ["/peerlink-mcp stop", /No chat app can ask this session/],
      ["/peerlink-invite omar", /^Send this line to one person/],
      ["/peerlink-uninvite", /does not work any more/],
      ["/peerlink-rename shop two", /^✓ This session is now called shop two/],
      ["/peerlink-accept https://peerlink-cli.com/i/#abc", /^That invite link is not complete/],
    ];
    for (const [line, want] of forms) expect(await typed(ali, line), line).toMatch(want);
    await sara.waitEvent((e) => e.content === "good, please serve it to a local port for me and tell me the address", 10_000);
    await sara.waitEvent((e) => e.content === "thanks", 10_000);
  }, 240_000);

  it("a message that waits: /peerlink-inbox shows it, and only the person's own line answers it (peerlink no, peerlink yes, peerlink 1)", async () => {
    expect(await typed(ali, "/peerlink-share sara ask first")).toMatch(/^✓ Sara can write to this session/);
    const asks = async (text: string): Promise<void> => {
      ali.events.length = 0;
      expect(await typed(sara, `/peerlink-message ali: ${text}`)).toMatch(/^✓ Sent to /);
      const w = await ali.waitEvent((e) => e.meta.access === "wait", 10_000);
      expect(w.content).not.toContain(text);
    };
    // No.
    await asks("please add a title");
    expect(await typed(ali, "/peerlink-inbox")).toMatch(/please add a title[\s\S]*peerlink 1/);
    expect(await typed(ali, "peerlink no")).toMatch(/^✓ You said no to Sara/);
    expect(await typed(ali, "/peerlink-inbox")).toMatch(/^No message waits for your yes/);
    // Yes, with the word: the line goes on to the model, and the hook hands the message over with it.
    await asks("please add a footer");
    expect(await typed(ali, "/peerlink-inbox")).toContain("please add a footer");
    const yes = await hook(ali, "peerlink yes");
    expect(yes).toContain("please add a footer");
    expect(yes).toContain("typed yes");
    // (That turn works on the message now. The next message waits for its end.)
    await ali.signal({ event: "Stop" });
    // Yes, with the number of the row.
    await asks("and a small logo");
    expect(await typed(ali, "/peerlink-inbox")).toContain("and a small logo");
    const one = await hook(ali, "peerlink 1");
    expect(one).toContain("and a small logo");
    expect(one).toContain("typed yes");
    expect(ali.events.some((e) => /title|footer|logo/.test(e.content))).toBe(false);
  }, 120_000);

  it("reply with no colon answers the newest message", async () => {
    expect(await typed(ali, "/peerlink-share with sara always allow")).toMatch(/^✓ Sara is always allowed in this session/);
    expect(await typed(sara, "/peerlink-message ali: are the tests green?")).toMatch(/^✓ Sent to /);
    await ali.waitEvent((e) => e.content === "are the tests green?", 10_000);
    expect(await typed(ali, "/peerlink-reply yes, all green")).toMatch(/^✓ /);
    await sara.waitEvent((e) => e.content === "yes, all green", 10_000);
  }, 60_000);
});
