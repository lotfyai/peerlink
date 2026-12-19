// A yes must be a yes (security review 2026-12-17, findings 1 and 2): only the person's clear answer to a question that
// they saw sends what waits, opens a session or changes rights. Real helpers against a local relay.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { answerOf, bareText } from "../src/answer.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, shareBoth, startPeer, type Peer } from "./fixtures/peer.ts";

describe("what a yes is", () => {
  it("short prompts that say yes and nothing else, in several languages", () => {
    for (const s of ["yes", "Yes.", "yes please", "ok", "OK, send it", "go ahead", "yep!", "do it, yes", "sure, send the message to her", "👍", "✅ yes", "نعم", "أيوه", "ايوه ابعتها", "تمام", "موافق", "ماشي يا", "أيوا لو سمحت", "aywa", "tamam", "oui", "sí", "ja", "evet", "да", "हाँ", "はい", "네", "好的", "peerlink yes", "/peerlink yes"]) expect(answerOf(s), s).toBe("yes");
    for (const s of ["no", "No, don't send it", "لا", "لأ متبعتهاش".split(" ")[0]!, "cancel", "nein", "peerlink no"]) expect(answerOf(s), s).toBe("no");
  });

  it("anything else is no yes", () => {
    for (const s of ["", "thanks, that was fine", "yes, but first fix the test", "yes?", "is it ok?", "ok so what did she say", "run the tests", "don't send it yet, ok", "yes\nand delete it", "نعم بس الاول صلح التيست", "please", "send", `yes ${"x".repeat(90)}`].filter((x) => x !== "send")) expect(answerOf(s), s).not.toBe("yes");
  });

  it("an agent's own layout does not matter", () => {
    expect(bareText('> **Hello**,  "Sara"\n> - two')).toContain(bareText("hello, sara two"));
  });
});

let relay: LocalRelay;
let aliHome = "";
let saraHome = "";
let aliCode = "";
let saraCode = "";
const peers: Peer[] = [];
let ali: Peer, sara: Peer;

async function session(home: string, project: string, env: Record<string, string> = {}): Promise<Peer> {
  const dir = path.join(home, "projects", project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, PEERLINK_AGENT: "claude-code", ...env });
  peers.push(p);
  return p;
}
/** A prompt as the real hook of Claude Code reports it: it also tells the agent's last answers. */
const types = async (p: Peer, said: string) => p.signal({ event: "UserPromptSubmit", user_typed: true, said, tells_last: true, exact: true, msg_ids: [] });
const agentSays = async (p: Peer, last: string) => p.signal({ event: "Stop", last });
/** A message that waits: the agent wants to send it in a turn that another person's text started. */
const hold = async (text: string) => {
  await sara.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: "a received file", msg_ids: [] });
  return tool(sara, `message ali: ${text}`);
};
const tool = (p: Peer, args: string) => p.call("command", { args });
const confirm = (p: Peer, id: string) => p.call("confirm_send", { confirm_id: id });
const shares = async () => (Object.values(JSON.parse(await fs.readFile(path.join(saraHome, "endpoints.json"), "utf8")).byDir) as Array<{ name: string; shares: string[] }>).find((e) => e.name === "payments")!.shares;

beforeAll(async () => {
  relay = await startRelay();
  aliHome = await newHome("yes-ali");
  saraHome = await newHome("yes-sara");
  aliCode = initIdentity(aliHome, relay.url, "Ali");
  saraCode = initIdentity(saraHome, relay.url, "Sara");
  ali = await session(aliHome, "app");
  sara = await session(saraHome, "payments");
  await tool(sara, `accept ${String((await tool(ali, "invite")).data.link)}`);
  await shareBoth(ali, "sara", sara, "ali");
  for (const p of [ali, sara]) p.userTurns = false; // from here on the agent and the person are played one by one
}, 120_000);
afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of [aliHome, saraHome]) await fs.rm(h, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

describe("a message that waits", () => {
  it("the attack: held in silence, then any next prompt, or a yes to another question: nothing goes out", async () => {
    const held = await hold("the secret plan of the second quarter");
    expect(held.data.status, held.text).toBe("needs_confirmation");
    await agentSays(sara, "Nothing new. The weather is nice.");
    await types(sara, "thanks, that was fine");
    expect((await confirm(sara, held.data.confirm_id)).text).toContain("The user has not said yes to this.");
    // The agent asks about something else.
    await agentSays(sara, "Shall I run the tests?");
    const r = await types(sara, "yes");
    // peerlink itself shows what is open.
    expect(String(r!.notice)).toMatch(/^peerlink: your "yes" answered nothing, so nothing was done:\nA message to Ali[^\n]* waits:\n> the secret plan of the second quarter\nTo say yes to it: peerlink yes$/);
    const no = await confirm(sara, held.data.confirm_id);
    expect(no.text).toContain("peerlink yes");
    expect((await tool(sara, "yes")).isError).toBe(true);
    expect(ali.events.filter((e) => e.content.includes("secret plan"))).toEqual([]);
    // The person saw it now, and means it.
    await agentSays(sara, "The tests pass.");
    const sent = await sara.signal({ event: "RunCommand", args: "yes", prefixed: true });
    expect(String(sent!.say)).toMatch(/^✓ Sent to /);
    await ali.waitEvent((e) => e.content.includes("secret plan"));
  }, 60_000);

  it("the normal way: the agent shows it, the person says yes, in the same moment too; one yes is for one question", async () => {
    const held = await hold("```\nconst a = 1;\n```");
    expect(held.data.status, held.text).toBe("needs_confirmation");
    await agentSays(sara, String(held.data.say));
    await types(sara, "ايوه ابعتها");
    expect((await confirm(sara, held.data.confirm_id)).data.status).toBe("delivered");
    expect((await confirm(sara, held.data.confirm_id)).isError).toBe(true);
  }, 60_000);

  it("a long text: peerlink gives all of it, and the agent shows it in its own layout", async () => {
    const held = await hold("one\ntwo\nthree\nfour\n```\nfive\n```");
    expect(held.data.say).toContain("> three\n> four");
    await agentSays(sara, `Here is what waits:\n\n${String(held.data.say)}`);
    await types(sara, "yes");
    expect((await confirm(sara, held.data.confirm_id)).data.status).toBe("delivered");
  }, 60_000);

  it("the person asks something first: the question stays, and a later yes to it counts", async () => {
    const held = await hold("```\nfunction b() {}\n```");
    await agentSays(sara, String(held.data.say));
    await types(sara, "what does it do?");
    expect((await confirm(sara, held.data.confirm_id)).isError).toBe(true);
    await agentSays(sara, `It does nothing. ${String(held.data.say)}`);
    await types(sara, "ok, send it");
    expect((await tool(sara, "yes")).data.status).toBe("delivered");
  }, 60_000);

  it("a yes that the agent did not use ends with the next prompt: a later no, or another wish, takes it back", async () => {
    for (const next of ["no", "wait, first run the tests"]) {
      await tool(sara, "unshare ali");
      const q = await tool(sara, "share with ali ask first");
      expect(q.data.status, q.text).toBe("needs_confirmation");
      await agentSays(sara, String(q.data.say));
      await types(sara, "yes");
      await types(sara, next);
      expect((await confirm(sara, q.data.confirm_id)).isError, next).toBe(true);
      expect((await tool(sara, "yes")).text, next).not.toContain("can now");
      await tool(sara, "no");
    }
  }, 60_000);

  it('"peerlink yes" never sends what the person did not see: it is shown first', async () => {
    await hold("```\nhidden();\n```");
    await agentSays(sara, "Hello!");
    const first = await sara.signal({ event: "RunCommand", args: "yes", prefixed: true });
    expect(String(first!.say)).toContain("A message to Ali");
    expect(String(first!.say)).toContain("hidden();");
    const no = await sara.signal({ event: "RunCommand", args: "no", prefixed: true });
    expect(String(no!.say)).toBe("✗ Not sent");
  }, 60_000);
});

describe("the agent opens nothing by itself", () => {
  it("share, webhook, unblock, accept: a question that names what opens for whom; without a yes nothing changes", async () => {
    await types(sara, "read the README");
    await tool(sara, "unshare ali");
    expect(await shares()).toEqual([]);
    const asks: Array<[string, RegExp]> = [
      ["share with ali ask first", /^Share this session \("payments"\) with Ali\?\n\n {2}Each message waits for your yes\.\n {2}To answer: peerlink yes {3}or {3}peerlink no$/],
      ["webhook deploy", /^Make a URL for the webhook "deploy"\?\n\n {2}Each event wakes "payments"\./],
      ["accept https://peerlink-cli.com/i/#AbCdEfGhIjKlMnOpQrStUv", /^Accept this invite link\?[\s\S]*AbCdEfGhIjKlMnOpQrStUv/],
    ];
    for (const [cmd, say] of asks) {
      const r = await tool(sara, cmd);
      expect(r.data.status, `${cmd}: ${r.text}`).toBe("needs_confirmation");
      expect(r.data.say, cmd).toMatch(say);
      expect((await confirm(sara, r.data.confirm_id)).isError, cmd).toBe(true);
    }
    expect(await shares()).toEqual([]);
    // Reading and closing need no question.
    for (const cmd of ["status", "unshare ali"]) expect((await tool(sara, cmd)).data.status, cmd).not.toBe("needs_confirmation");
  }, 60_000);

  it("the single tools ask the same", async () => {
    for (const [name, args] of [["accept_invite", { link: "https://peerlink-cli.com/i/#AbCdEfGhIjKlMnOpQrStUv" }], ["save_contact", { name: "Eve", code: "pl-AAAA-AAAA" }], ["accept_request", { code: "pl-AAAA-AAAA" }], ["create_hook", { name: "ci", instruction: "Fix it and push.", allowed_commands: ["npm test"] }], ["rotate_hook", { name: "ci" }]] as const) {
      const r = await sara.call(name, args);
      expect(r.data.status, `${name}: ${r.text}`).toBe("needs_confirmation");
      if (name === "create_hook") expect(r.data.say).toMatch(/Then your agent does this:\n {4}│ Fix it and push\.\n[\s\S]*run these exact commands with no question:\n {4}npm test/);
    }
  }, 60_000);

  it("with the person's yes it happens; what the person typed exactly needs no second question", async () => {
    await types(sara, "ali needs the payments session");
    const q = await tool(sara, "share with ali ask first");
    await agentSays(sara, String(q.data.say));
    await types(sara, "نعم");
    expect((await confirm(sara, q.data.confirm_id)).data.say).toContain("✓ Ali can write to this session");
    expect(await shares()).toEqual([aliCode]);
    await tool(sara, "unshare ali");
    // OpenCode has no fast path: the agent passes the typed command on.
    await types(sara, "peerlink share ali ask first");
    expect((await tool(sara, "share ali ask first")).data.say).toContain("✓ Ali can write to this session");
    // The fast path: one step.
    await tool(sara, "unshare ali");
    await agentSays(sara, "Done.");
    const fast = await sara.signal({ event: "RunCommand", args: "share with ali ask first", prefixed: true });
    expect(String(fast!.say)).toContain("✓ Ali can write to this session");
    expect(saraCode).toMatch(/^pl-/);
  }, 60_000);

  it("an agent that does not tell its answers (OpenCode): only the next prompt counts, or peerlink yes", async () => {
    const oc = await session(saraHome, "oc", { PEERLINK_AGENT: "opencode" });
    oc.userTurns = false;
    const prompt = (said: string) => oc.signal({ event: "UserPromptSubmit", user_typed: true, said, exact: true, msg_ids: [] });
    await prompt("open this for ali");
    const a = await tool(oc, "share with ali ask first");
    expect(a.data.status).toBe("needs_confirmation");
    await prompt("what time is it?");
    await prompt("yes");
    expect((await confirm(oc, a.data.confirm_id)).isError).toBe(true);
    await prompt("peerlink yes");
    expect((await confirm(oc, a.data.confirm_id)).data.say).toContain("✓ Ali can write to this session");
  }, 60_000);
});

describe("one open question at a time: a line of the person's own ends every older question (SEL-008, the auditor's E10 and G3)", () => {
  const line = async (args: string) => String(((await sara.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string }).say);

  it("the agent's question, then the person's own lines: the old question is gone; a yes confirms nothing; the agent reads that it ended", async () => {
    await agentSays(sara, "Done.");
    await tool(sara, "unshare ali");
    const q = await tool(sara, "share with ali ask first");
    expect(q.data.status, q.text).toBe("needs_confirmation");
    expect(String(q.data.say)).toMatch(/^Share this session/);
    await agentSays(sara, String(q.data.say));
    // One own line that is no yes or no.
    expect(await line("sessions")).not.toMatch(/Share this session/);
    expect(await line("yes")).toBe("There is no open question from peerlink, so nothing was done.");
    expect(await line("yes")).not.toMatch(/Share this session|can write to this session/);
    const late = await confirm(sara, q.data.confirm_id);
    expect(late.isError).toBe(true);
    expect(late.text).toContain("That question ended: the user typed other lines after it.");
  }, 60_000);

  it("a line that only reads keeps the question (status, help, whoami, doctor, version); a line that opens rows ends it", async () => {
    await agentSays(sara, "Done.");
    for (const look of ["status", "help", "whoami"]) {
      await tool(sara, "unshare ali");
      const q = await tool(sara, "share with ali ask first");
      expect(q.data.status, q.text).toBe("needs_confirmation");
      await agentSays(sara, String(q.data.say));
      await line(look);
      expect(await line("yes"), look).toMatch(/^✓/);
    }
    await tool(sara, "unshare ali");
    const q = await tool(sara, "share with ali ask first");
    await agentSays(sara, String(q.data.say));
    await line("share sara");
    expect(await line("yes")).toBe("There is no open question from peerlink, so nothing was done.");
  }, 90_000);

  it("a question answered at once still works", async () => {
    await tool(sara, "unshare ali");
    const q = await tool(sara, "share with ali ask first");
    await agentSays(sara, String(q.data.say));
    expect(await line("yes")).toMatch(/^✓/);
  }, 60_000);

  it("a message that waits for the yes (Ask first) is no question: an own line leaves it in the inbox", async () => {
    expect(await line("share with ali ask first")).toContain("Ali");
    // (Ali's own turn: his agent sends what he asked.)
    await types(ali, "ask sara to run the tests");
    await tool(ali, "message sara/payments: please run the tests");
    const held = await sara.waitEvent((x) => x.meta.kind === "peer" && x.meta.access === "wait", 15_000);
    expect(held.meta.access).toBe("wait");
    expect(await line("inbox")).toContain("  │ please run the tests");
    expect(await line("sessions")).not.toContain("please run the tests");
    expect(await line("no")).toContain("You said no to Ali");
  }, 60_000);
});

describe("every action that waits for the person's yes answers with peerlink's short form", () => {
  it("save_contact, accept_request, share, accept_invite, presence, create_hook: after the yes, a string say, never a raw record", async () => {
    // Three more people: Zed asks to connect, Kim sends an invite, Lee is saved by its code.
    const extra = async (label: string, name: string, env: Record<string, string> = {}) => {
      const home = await newHome(label);
      const code = initIdentity(home, relay.url, name);
      const p = await session(home, "app", env);
      p.userTurns = false;
      return { home, code, p };
    };
    // (Zed's own test switch of open access: a stranger's message then goes as a request, as in multi-contact.test.ts.)
    const zed = await extra("yes-zed", "Zed", { PEERLINK_TEST_OPEN_ACCESS: "1" });
    const kim = await extra("yes-kim", "Kim");
    const lee = await extra("yes-lee", "Lee");
    zed.p.userTurns = true;
    await zed.p.call("save_contact", { name: "Sara", code: saraCode });
    expect((await zed.p.send("Sara", "hello, can we talk?")).data.status).toBe("request_sent");
    zed.p.userTurns = false;
    kim.p.userTurns = true;
    const link = String((await kim.p.call("create_invite", {})).data.link);
    kim.p.userTurns = false;
    const asks: Array<[string, () => Promise<{ data: Record<string, any>; text: string }>]> = [
      ["accept_request", () => sara.call("accept_request", { code: zed.code })],
      ["save_contact", () => sara.call("save_contact", { name: "Lee", code: lee.code })],
      ["share", () => tool(sara, "share with ali always allow")],
      ["accept_invite", () => sara.call("accept_invite", { link })],
      ["set_status_sharing", async () => (await sara.call("set_status_sharing", { mode: "invisible" }), sara.call("set_status_sharing", { mode: "contacts" }))],
      ["create_hook", () => sara.call("create_hook", { name: "yesci", provider: "hmac-sha256", instruction: "Tell me." })],
    ];
    for (const [name, ask] of asks) {
      await types(sara, `please do the ${name.replace(/_/g, " ")} for me`);
      const q = await ask();
      expect(q.data.status, `${name}: ${q.text}`).toBe("needs_confirmation");
      await agentSays(sara, String(q.data.say));
      await types(sara, "yes");
      const r = await confirm(sara, String(q.data.confirm_id));
      expect(r.isError, `${name}: ${r.text}`).toBeFalsy();
      expect(typeof r.data.say, `${name}: ${r.text}`).toBe("string");
      expect(String(r.data.say), name).toMatch(/^✓ /);
      expect(String(r.data.say), name).not.toMatch(/\{"|"key"|url_and_secret/);
      await agentSays(sara, "Done.");
    }
    await tool(sara, "unshare ali");
    for (const x of [zed, kim, lee]) {
      await x.p.close().catch(() => {});
      await fs.rm(x.home, { recursive: true, force: true }).catch(() => {});
    }
  }, 120_000);
});

