// What the agent and its subagents can and cannot do, with real helpers: subagents of a guarded turn, words
// that are no names, Codex that does not take a line, approval levels that end with a block or a webhook.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI, initIdentity, newHome, nextBarNotice, startPeer, type Peer } from "./fixtures/peer.ts";

let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];
async function person(label: string, display: string, env: Record<string, string> = {}): Promise<{ p: Peer; home: string; code: string }> {
  const home = await newHome(label);
  homes.push(home);
  const code = initIdentity(home, relay.url, display);
  const p = await startPeer(home, `${label}-app`, env);
  peers.push(p);
  return { p, home, code };
}
const approval = (home: string) => JSON.parse(readFileSync(path.join(home, "approval.json"), "utf8")) as { contacts: Record<string, string>; hooks: Record<string, string>; ci: { hooks: Record<string, boolean> } };
const level = (home: string, ...args: string[]) => execFileSync(process.execPath, [CLI, "level", ...args], { env: { ...process.env, PEERLINK_HOME: home, PEERLINK_TEST_TTY: "1" }, encoding: "utf8", stdio: "pipe" });

let ali: Awaited<ReturnType<typeof person>>;
let sara: Awaited<ReturnType<typeof person>>;
beforeAll(async () => {
  relay = await startRelay();
  ali = await person("ac-ali", "Ali");
  sara = await person("ac-sara", "Sara");
  const inv = await ali.p.call("create_invite", { name: "Sara" });
  await sara.p.call("accept_invite", { link: inv.data.link, name: "Ali" });
  await nextBarNotice(ali.home);
}, 120_000);
afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("a subagent that a guarded turn started", () => {
  it("stays guarded after the user's next prompt, and its result guards the turn that gets it", async () => {
    await sara.p.signal({ event: "SessionStart", session_id: "s1", claude_pid: process.pid });
    await sara.p.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: "Ali", sources: [{ kind: "peer", code: ali.code }] });
    await sara.p.signal({ event: "SubagentStart", agent_id: "agentSub01", agent_type: "general-purpose" });
    const marker = path.join(sara.home, "run", `sub-${process.pid}-agentSub01.json`);
    expect(existsSync(marker)).toBe(true);
    const ask = () => sara.p.signal({ event: "TaskTurn", agent_id: "agentSub01", agent_type: "general-purpose", tool: "Bash", tool_input: { command: "npm test" } });
    expect(await ask()).toMatchObject({ task: false, guarded: true, from: "Ali", level: "ask" });
    await sara.p.signal({ event: "Stop" });
    await sara.p.userSays();
    expect(await sara.p.signal({ event: "TurnState" })).toMatchObject({ tainted: false });
    expect(await ask()).toMatchObject({ guarded: true, from: "Ali" });
    await sara.p.signal({ event: "SubagentStop", agent_id: "agentSub01", agent_type: "general-purpose" });
    expect(existsSync(marker)).toBe(false);
    expect(await sara.p.signal({ event: "UserPromptSubmit", user_typed: false, agent_ids: ["agentSub01"] })).toMatchObject({ tainted: true, from: "Ali" });
    await sara.p.signal({ event: "Stop" });
    await sara.p.userSays();
    // A subagent of the user's own turn is not guarded.
    await sara.p.signal({ event: "SubagentStart", agent_id: "agentSub02", agent_type: "general-purpose" });
    expect(await sara.p.signal({ event: "TaskTurn", agent_id: "agentSub02", agent_type: "general-purpose", tool: "Bash", tool_input: {} })).toEqual({ task: false });
    await sara.p.signal({ event: "Stop" });
  }, 30_000);
});

describe("words that are no names", () => {
  it("a question for a contact, a terminal command and a known word with extra words say what to type; nothing is sent", async () => {
    const say = async (args: string) => {
      const r = await ali.p.call("command", { args });
      return String(r.data?.say ?? r.text);
    };
    expect(await say("ask sara about the tests")).toBe("Nothing was sent. To ask Sara something, type: peerlink message sara: <text>\nTo ask for access to one of their sessions, type: peerlink ask sara for access");
    expect(await say("ask omar about the tests")).toBe("Omar is not a contact yet. To connect with a person, type: peerlink invite");
    expect(await say("uninstall")).toBe('"uninstall" works only in a terminal. Run there: peerlink uninstall');
    expect(await say("backup my keys")).toBe('"backup" works only in a terminal. Run there: peerlink backup');
    expect(await say("status sara")).toContain("Type: peerlink status");
  }, 30_000);
});

describe("Codex does not take the line", () => {
  it("the log never holds the message text, and the message stays for read_held", async () => {
    const home = await newHome("ac-codex");
    const fake = path.join(home, "codex.sh");
    await fs.writeFile(fake, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    homes.push(home);
    const code = initIdentity(home, relay.url, "Kim");
    const p = await startPeer(home, "kim-codex", { PEERLINK_AGENT: "codex", PEERLINK_CODEX_BIN: fake, PEERLINK_DELIVERY: "" });
    peers.push(p);
    await p.signal({ event: "UserPromptSubmit", session_id: "thread-9", user_typed: true, msg_ids: [] });
    await p.signal({ event: "Stop", session_id: "thread-9" });
    await p.call("save_contact", { name: "Ali", code: ali.code });
    await ali.p.call("save_contact", { name: "Kim", code });
    await ali.p.send("Kim", "purple elephant plan");
    for (let i = 0; i < 100 && !p.stderr.includes("codex queue failed"); i++) await new Promise((r) => setTimeout(r, 50));
    expect(p.stderr).toContain("codex queue failed: 3");
    expect(p.stderr).not.toContain("purple elephant");
    expect((await p.call("read_held")).text).toContain("purple elephant plan");
  }, 60_000);
});

describe("approval overrides", () => {
  it("--contact with --hook is refused; an unknown webhook is named; clear removes an override; a revoked webhook leaves none", async () => {
    expect(() => level(ali.home, "auto", "--contact", "Sara", "--hook", "deploy")).toThrow(/not both/);
    expect(level(ali.home, "auto", "--hook", "no-such")).toContain('There is no webhook named "no-such" on this computer');
    level(ali.home, "--hook", "no-such", "--clear");
    expect(approval(ali.home).hooks).toEqual({});
    const made = await ali.p.call("create_hook", { name: "deploy", provider: "none" });
    expect(made.isError, made.text).toBe(false);
    level(ali.home, "auto", "--hook", "deploy");
    level(ali.home, "--hook", "deploy", "--allow-ci");
    expect(approval(ali.home)).toMatchObject({ hooks: { deploy: "auto" }, ci: { hooks: { deploy: true } } });
    level(ali.home, "--hook", "deploy", "--block-ci");
    expect(approval(ali.home).ci.hooks).toEqual({});
    level(ali.home, "--hook", "deploy", "--allow-ci");
    expect((await ali.p.call("revoke_hook", { name: "deploy" })).isError).toBe(false);
    expect(approval(ali.home)).toMatchObject({ hooks: {}, ci: { hooks: {} } });
    expect(Object.keys(approval(ali.home).hooks)).toHaveLength(0);
  }, 60_000);

  it("a blocked contact keeps no level of its own", async () => {
    const eve = await person("ac-eve", "Eve");
    await ali.p.call("save_contact", { name: "Eve", code: eve.code });
    level(ali.home, "auto", "--contact", "Eve");
    expect(approval(ali.home).contacts).toEqual({ [eve.code]: "auto" });
    expect((await ali.p.call("block", { code: eve.code })).isError).toBe(false);
    expect(approval(ali.home).contacts).toEqual({});
  }, 60_000);
});

describe("an invite link that names a server on this computer", () => {
  it("is refused when peerlink does not use such a server already", async () => {
    const home = await newHome("ac-local");
    homes.push(home);
    execFileSync(process.execPath, [CLI, "init", "--name", "Zed"], { env: { ...process.env, PEERLINK_HOME: home }, encoding: "utf8" });
    const p = await startPeer(home, "zed-app", {}, { waitOnline: false });
    peers.push(p);
    const r = await p.client.callTool({ name: "accept_invite", arguments: { link: "https://peerlink-cli.com/i/#AbCdEfGhIjKlMnOpQrStUv&r=http%3A%2F%2Flocalhost%3A8787" } });
    expect(JSON.stringify(r.content)).toContain("names a peerlink server on your own computer");
  }, 60_000);
});

describe("the level command in a terminal", () => {
  it("for <name> and --contact=<name> change one contact; a word it does not know changes nothing", () => {
    const general = () => (JSON.parse(readFileSync(path.join(sara.home, "approval.json"), "utf8")) as { level: string }).level;
    level(sara.home, "ask");
    expect(level(sara.home, "auto", "for", "ali")).toMatch(/^Saved for Ali\./);
    expect(approval(sara.home).contacts[ali.code]).toBe("auto");
    expect(general()).toBe("ask");
    level(sara.home, "trusted", "--contact=Ali");
    expect(approval(sara.home).contacts[ali.code]).toBe("trusted");
    for (const bad of [["auto", "ali"], ["auto", "--contact"], ["auto", "for"], ["auto", "ask"], ["auto", "--contakt", "ali"], ["auto", "for", "nobody"]]) expect(() => level(sara.home, ...bad)).toThrow();
    expect(general()).toBe("ask");
    expect(level(sara.home, "trusted")).toMatch(/^Saved for everyone\./);
    level(sara.home, "ask");
    level(sara.home, "--clear", "--contact", "Ali");
  });
});
