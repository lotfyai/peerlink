// The org lines in the four agents (cases ORG-130 to ORG-141, ORG-205 to ORG-214): the real prompt hook of Claude Code
// and Codex, the real prompt filter, and helpers that run as OpenCode and Antigravity. A real local relay whose mail
// company lives in its own memory: no real mail.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PREFIXED_COMMAND, PRIVATE_LINE, bareCode, codeWaits } from "../../../plugin/hooks/lib.mjs";
import { answers, secret } from "../../../plugin-anywhere/hooks/complete.mjs";
import { anywhereForm } from "../src/anywhere.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const HOOKS = path.join(ROOT, "plugin/hooks");
let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];
const D = "agents.example";

async function person(name: string, agent = "claude-code"): Promise<{ home: string; peer: Peer }> {
  const home = await newHome(name);
  homes.push(home);
  initIdentity(home, relay.url, name);
  const dir = path.join(home, "projects", "shop");
  await fs.mkdir(dir, { recursive: true });
  const peer = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, PEERLINK_AGENT: agent });
  peers.push(peer);
  return { home, peer };
}
/** The real prompt hook, as Claude Code runs it (or as Codex does: `codex`). */
async function hook(home: string, event: string, input: Record<string, unknown>, codex = false): Promise<string> {
  const env: Record<string, string | undefined> = { ...process.env, PEERLINK_HOME: home, PEERLINK_TEST_CLAUDE_ARGS: "" };
  if (!codex) env.CLAUDE_PID = String(process.pid);
  else {
    delete env.CLAUDE_PID;
    env.PEERLINK_TEST_CODEX_ARGS = "codex";
  }
  const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), event, ...(codex ? ["--codex"] : [])], { env, stdio: ["pipe", "pipe", "ignore"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stdin.end(JSON.stringify(input));
  await new Promise((r) => child.on("exit", r));
  return out;
}
type Out = { decision?: string; reason?: string; continue?: boolean; stopReason?: string; hookSpecificOutput?: { suppressOriginalPrompt?: boolean } };
const parsed = (out: string): Out | null => {
  try {
    return JSON.parse(out) as Out;
  } catch {
    return null;
  }
};
/** What the person reads, or null: the prompt went on to the model. */
const reason = (out: string): string | null => {
  const v = parsed(out);
  return !v ? null : v.continue === false ? (v.stopReason ?? "") : v.decision === "block" ? (v.reason ?? "") : null;
};
/** (An agent with no bar gets one more line with the state of its session, the bar's text "peer>● ...": not a part of the answer.) */
const typed = async (p: Peer, line: string, more: Record<string, unknown> = {}) => {
  const r = (await p.signal({ event: "RunCommand", args: line, prefixed: true, session_id: p.conv, ...more })) as { handled?: boolean; say?: string } | null;
  await p.signal({ event: "Stop" });
  return { handled: r?.handled === true, say: String(r?.say ?? "").replace(/\n\n(?:\S+ {3}[●○] [^\n]*|peer>[^\n]*)$/, "") };
};
const mails = async (to: string): Promise<Array<{ text: string }>> => (await (await fetch(`${relay.url}/__test/?to=${encodeURIComponent(to)}`)).json()) as Array<{ text: string }>;
const codeOf = async (to: string): Promise<string> => /^Your code: (\d{4} \d{4})$/m.exec((await mails(to)).at(-1)!.text)![1]!;
const marker = (home: string, conv: string) => path.join(home, "run", `code-${conv}`);
const JOINED = new RegExp(`^✓ You are in the org ${D.replace(".", "\\.")}\\n`);

let cc: { home: string; peer: Peer }, cx: { home: string; peer: Peer }, oc: { home: string; peer: Peer }, agy: { home: string; peer: Peer };

beforeAll(async () => {
  relay = await startRelay({ usernames: true, mail: true });
  [cc, cx, oc, agy] = [await person("omar"), await person("sara", "codex"), await person("ali", "opencode"), await person("lina", "antigravity")];
  for (const [p, name] of [[cc, "omar"], [cx, "sara"], [oc, "ali-k"], [agy, "lina"]] as const) expect((await typed(p.peer, `username ${name} yes`)).say).toContain(`You are ${name}`);
}, 120_000);
afterAll(async () => {
  for (const p of peers) await p.close();
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("which lines are private, and which are a command", () => {
  it("ORG-130/131: a line with a work mail address is a private line in the hooks, in the Claude Code module and in a plain session", () => {
    for (const w of [`org omar@${D}`, "org OMAR@Example.COM", "org omar+x@example.com", "org gmail", "org omar@", "org   omar@example.com  "]) {
      expect([PRIVATE_LINE.test(w.trim()), secret(w)], w).toEqual([true, true]);
      expect(anywhereForm(`peerlink ${w}`), w).toEqual({ kind: "email", words: w.trim() });
    }
    // The other org lines hold nothing private: they are commands that peerlink answers by itself.
    for (const w of ["org", "org all", "org leave", "org leave omar-old", "org prove"]) {
      expect([PRIVATE_LINE.test(w), secret(w), PREFIXED_COMMAND.test(w), answers(w)], w).toEqual([false, false, true, true]);
      expect(PREFIXED_COMMAND.test(`org omar@${D}`)).toBe(true);
      expect(anywhereForm(`peerlink ${w}`), w).toEqual({ kind: "email", words: w });
    }
    // A sentence about the org is for the model.
    for (const w of ["org is slow, find out why", "org leave is broken in this branch, look at it"]) expect([PRIVATE_LINE.test(w), PREFIXED_COMMAND.test(w), anywhereForm(`peerlink ${w}`)], w).toEqual([false, false, null]);
  });

  it("ORG-192, forms of a pasted code; ORG-208, a number in a sentence is no code: only a whole prompt of 8 digits", () => {
    for (const t of ["4821 7730", "4821-7730", "48217730", " 4821 7730 ", "4821 7730\n", "٤٨٢١٧٧٣٠", "۴۸۲۱ ۷۷۳۰", "4 8 2 1 7 7 3 0"]) expect(bareCode(t), JSON.stringify(t)).toBe(true);
    for (const t of ["my port is 48217730", "48217730 is my port", "482177301", "4821773", "4821 7730 1234 5678", "48-21-77-30", "4821.7730", "4821 7730?", "", "code 4821 7730", 48217730, null]) expect(bareCode(t), JSON.stringify(t)).toBe(false);
  });
});

describe("Claude Code and Codex: the address line, then the code as the next typed line", () => {
  it("ORG-206, 8 digits with no open code: the prompt goes to the model, in both agents", async () => {
    expect(reason(await hook(cc.home, "UserPromptSubmit", { prompt: "4821 7730", session_id: cc.peer.conv }))).toBeNull();
    await hook(cc.home, "Stop", { session_id: cc.peer.conv });
    expect(reason(await hook(cx.home, "UserPromptSubmit", { prompt: "4821 7730", session_id: cx.peer.conv, turn_id: "t" }, true))).toBeNull();
    await hook(cx.home, "Stop", { session_id: cx.peer.conv }, true);
  });

  it("ORG-130, Claude Code: private line. The hook runs it, and the prompt is blocked and left out of the history", async () => {
    const out = parsed(await hook(cc.home, "UserPromptSubmit", { prompt: `peerlink org omar@${D}`, session_id: cc.peer.conv }))!;
    expect(out.decision).toBe("block");
    expect(out.hookSpecificOutput?.suppressOriginalPrompt).toBe(true);
    expect(out.continue).toBeUndefined();
    expect(out.reason).toBe("○ Look in your mail for a code\n\n  It comes when this address can be used. The sender is login@relay.test.\n  It works for 15 minutes. No mail after a minute? Look in spam too.\n  Meanwhile a line of only 8 digits, in any session, is taken as the code.\n  To use the code: peerlink <the 8 digits>");
    expect(out.reason).not.toContain("omar@");
    // ORG-213, the marker: this conversation waits for a code now. The file has the end time and no code.
    expect(codeWaits(cc.peer.conv)).toBe(false); // (another peerlink home: this test process has none)
    expect(await fs.readFile(marker(cc.home, cc.peer.conv), "utf8")).toMatch(/^\d{13}$/);
  });

  it("ORG-208, while a code waits: a number in a sentence, 9 digits and two numbers go to the model", async () => {
    for (const prompt of ["my port is 48217730", "482177301", "4821 7730 and 1234 5678", "use 4821 7730"]) {
      expect(reason(await hook(cc.home, "UserPromptSubmit", { prompt, session_id: cc.peer.conv })), prompt).toBeNull();
      await hook(cc.home, "Stop", { session_id: cc.peer.conv });
    }
    expect(existsSync(marker(cc.home, cc.peer.conv))).toBe(true);
  });

  it("ORG-211, a scheduled line of digits: Claude Code noted the text that the agent scheduled, so it is not the person's typed line", async () => {
    const code = await codeOf(`omar@${D}`);
    await hook(cc.home, "Scheduled", { session_id: cc.peer.conv, tool_input: { prompt: code } });
    expect(reason(await hook(cc.home, "UserPromptSubmit", { prompt: code, session_id: cc.peer.conv }))).toBeNull();
    await hook(cc.home, "Stop", { session_id: cc.peer.conv });
    // No try was used, and the session still waits.
    expect(existsSync(marker(cc.home, cc.peer.conv))).toBe(true);
  });

  it("ORG-209/ORG-205, a line of 8 digits while a code waits (Claude Code): a wrong number says so; the code joins; the model sees neither", async () => {
    const code = await codeOf(`omar@${D}`);
    const wrong = parsed(await hook(cc.home, "UserPromptSubmit", { prompt: code === "1111 1111" ? "2222 2222" : "1111 1111", session_id: cc.peer.conv }))!;
    // (The hook gives the answer its one form: the same words, the next step in a line of its own.)
    expect(wrong.reason!.replace(/\s+/g, " ")).toMatch(/^peerlink took this line as the code from the mail, and it is not the code\. 4 tries are left\.? For your agent, write the number in a sentence\.$/);
    expect(wrong.hookSpecificOutput?.suppressOriginalPrompt).toBe(true);
    // (The scheduled text above is not the person's line for ever; the person types the code in another form.)
    const out = parsed(await hook(cc.home, "UserPromptSubmit", { prompt: code.replace(" ", "-"), session_id: cc.peer.conv }))!;
    expect(out.decision).toBe("block");
    expect(out.hookSpecificOutput?.suppressOriginalPrompt).toBe(true);
    expect(out.reason).toMatch(JOINED);
    expect(existsSync(marker(cc.home, cc.peer.conv))).toBe(false);
    // ORG-206 again: the code is used, so the next line of digits is a prompt for the model.
    expect(reason(await hook(cc.home, "UserPromptSubmit", { prompt: "1234 5678", session_id: cc.peer.conv }))).toBeNull();
    await hook(cc.home, "Stop", { session_id: cc.peer.conv });
  });

  it("ORG-131, Codex: private line, and ORG-205 in Codex: the digits alone are the code; both are stopped prompts (FORM-009: \"Hook stopped\", never \"Blocked by hook\")", async () => {
    const start = parsed(await hook(cx.home, "UserPromptSubmit", { prompt: `peerlink org sara@${D}`, session_id: cx.peer.conv, turn_id: "t1" }, true))!;
    // (Codex's answer form of ux-agent-forms; the words of the code screen of ux-yesno.)
    expect([start.continue, start.decision]).toEqual([false, undefined]);
    expect(start.stopReason).toContain("Meanwhile a line of only 8 digits, in any session, is taken as the code.");
    expect(JSON.stringify(start)).not.toContain("sara@");
    expect(existsSync(marker(cx.home, cx.peer.conv))).toBe(true);
    const out = parsed(await hook(cx.home, "UserPromptSubmit", { prompt: await codeOf(`sara@${D}`), session_id: cx.peer.conv, turn_id: "t2" }, true))!;
    expect([out.continue, out.decision]).toEqual([false, undefined]);
    expect(out.stopReason).toMatch(JOINED);
    expect(existsSync(marker(cx.home, cx.peer.conv))).toBe(false);
  });

  it("ORG-207, the older marker of ONE conversation takes nothing in another one; a broken or old marker takes nothing", async () => {
    await fs.writeFile(marker(cc.home, "another-conversation"), String(Date.now() + 600_000));
    expect(reason(await hook(cc.home, "UserPromptSubmit", { prompt: "4821 7730", session_id: cc.peer.conv }))).toBeNull();
    await hook(cc.home, "Stop", { session_id: cc.peer.conv });
    for (const bad of ["", "soon", String(Date.now() - 1000), String(Date.now() + 3 * 3_600_000), "48217730"]) {
      await fs.writeFile(marker(cc.home, cc.peer.conv), bad);
      expect(reason(await hook(cc.home, "UserPromptSubmit", { prompt: "4821 7730", session_id: cc.peer.conv })), bad).toBeNull();
      await hook(cc.home, "Stop", { session_id: cc.peer.conv });
    }
    await fs.rm(marker(cc.home, cc.peer.conv), { force: true });
  });
});

describe("F-O01, the code waits for the ACCOUNT: every conversation of Claude Code and Codex takes the line of digits", () => {
  const D2 = "second.example";
  const second = async (p: { home: string; peer: Peer }, agent: string) => {
    const dir = path.join(p.home, "projects", "docs");
    await fs.mkdir(dir, { recursive: true });
    const s = await startPeer(p.home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, PEERLINK_AGENT: agent });
    peers.push(s);
    return s;
  };

  it("Claude Code: the address in conversation 1, the digits alone in conversation 2: blocked, left out of the history, and joined", async () => {
    const p = await person("nour");
    expect((await typed(p.peer, "username nour yes")).say).toContain("You are nour");
    const asked = parsed(await hook(p.home, "UserPromptSubmit", { prompt: `peerlink org nour@${D2}`, session_id: p.peer.conv }))!;
    expect(asked.reason).toContain("Look in your mail for a code");
    expect(await fs.readFile(path.join(p.home, "run", "code-open"), "utf8")).toMatch(/^\d{13}$/);
    const other = await second(p, "claude-code");
    // A number for the agent in conversation 2 while the code waits: taken, and the person reads why.
    const wrong = parsed(await hook(p.home, "UserPromptSubmit", { prompt: "1111 1112", session_id: other.conv }))!;
    expect(wrong.hookSpecificOutput?.suppressOriginalPrompt).toBe(true);
    expect(wrong.reason!.replace(/\s+/g, " ")).toContain("For your agent, write the number in a sentence.");
    const out = parsed(await hook(p.home, "UserPromptSubmit", { prompt: await codeOf(`nour@${D2}`), session_id: other.conv }))!;
    expect(out.decision).toBe("block");
    expect(out.hookSpecificOutput?.suppressOriginalPrompt).toBe(true);
    expect(out.reason).toContain(`You are in the org ${D2}`);
    expect(existsSync(path.join(p.home, "run", "code-open"))).toBe(false);
    // Used: a line of digits goes to the model again, in both conversations.
    for (const conv of [p.peer.conv, other.conv]) {
      expect(reason(await hook(p.home, "UserPromptSubmit", { prompt: "1234 5678", session_id: conv }))).toBeNull();
      await hook(p.home, "Stop", { session_id: conv });
    }
  });

  it("Codex: the same in another conversation: a stopped prompt, never the model's", async () => {
    const p = await person("karim", "codex");
    expect((await typed(p.peer, "username karim yes")).say).toContain("You are karim");
    expect(parsed(await hook(p.home, "UserPromptSubmit", { prompt: `peerlink org karim@${D2}`, session_id: p.peer.conv, turn_id: "t1" }, true))!.stopReason).toContain("Look in your mail for a code");
    const other = await second(p, "codex");
    const out = parsed(await hook(p.home, "UserPromptSubmit", { prompt: await codeOf(`karim@${D2}`), session_id: other.conv, turn_id: "t2" }, true))!;
    expect([out.continue, out.decision]).toEqual([false, undefined]);
    expect(out.stopReason).toContain(`You are in the org ${D2}`);
  });

});

describe("OpenCode and Antigravity: a typed line stays in the conversation there", () => {
  it("F-O01, OpenCode: while a code waits, the person reads where to type it: once for the code, and again for a line of only digits", async () => {
    await fs.mkdir(path.join(oc.home, "run"), { recursive: true });
    await fs.writeFile(path.join(oc.home, "run", "code-open"), String(Date.now() + 600_000));
    const notices = async (said: string) => {
      await oc.peer.signal({ event: "UserPromptSubmit", user_typed: true, said, session_id: oc.peer.conv });
      await oc.peer.signal({ event: "Stop" });
      return ((await oc.peer.signal({ event: "TakeNotices" })) as { notices?: string[] }).notices ?? [];
    };
    const HERE = "A code from a mail waits. Type it in the terminal where you asked for it (or alone in a Claude Code or Codex session), not here: here the agent reads every typed line.";
    expect(await notices("fix the tests")).toContain(HERE);
    expect(await notices("and the docs")).not.toContain(HERE);
    expect(await notices("4821 7730")).toContain(HERE);
    await fs.rm(path.join(oc.home, "run", "code-open"), { force: true });
    expect(await notices("4821 7730")).not.toContain(HERE);
  });

  it.skipIf(process.platform === "win32")("F-O01, Antigravity: a line of only digits while a code waits ends the turn before the model's first step, and says where to type the code", async () => {
    // (A home of its own: the hook must not reach the helper of the window that the other tests use.)
    const home = await newHome("agyhook");
    homes.push(home);
    const data = await fs.mkdtemp(path.join(home, "agy-data-"));
    const conv = "11111111-2222-4333-8444-555555555555";
    const transcript = path.join(data, "brain", conv, ".system_generated", "logs", "transcript.jsonl");
    await fs.mkdir(path.dirname(transcript), { recursive: true });
    await fs.writeFile(transcript, `${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "4821 7730" })}\n`);
    const run = () =>
      JSON.parse(
        spawnSync(process.execPath, [path.join(ROOT, "packages/peerlink/dist/antigravity-hook.js"), "PreInvocation"], {
          input: JSON.stringify({ hookEventName: "PreInvocation", conversationId: conv, rootConversationId: conv, transcriptPath: transcript, invocationNum: 0, lastUserInput: "4821 7730" }),
          env: { ...process.env, PEERLINK_HOME: home, PEERLINK_TEST_AGENT_PID: String(process.pid), PEERLINK_TEST_AGY_ARGS: "agy", CLAUDE_PID: "1" },
          encoding: "utf8",
        }).stdout || "{}",
      ) as { injectSteps?: Array<{ errorMessage?: { userMessage: string }; systemMessage?: { systemMessage: string } }>; terminationBehavior?: string };
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    await fs.writeFile(path.join(home, "run", "code-open"), String(Date.now() + 600_000));
    const r = run();
    expect(r.terminationBehavior).toBe("terminate");
    expect(r.injectSteps?.map((x) => x.errorMessage?.userMessage).join("\n")).toContain("Type the code in the terminal where you asked for it");
    // The model is told that the line is handled, never the digits.
    expect(JSON.stringify(r.injectSteps?.map((x) => x.systemMessage))).not.toContain("4821");
    // No code waits: the line is the model's, as before.
    await fs.rm(path.join(home, "run", "code-open"), { force: true });
    expect(run().terminationBehavior).toBeUndefined();
  });

  it("ORG-132, OpenCode: the terminal line. ORG-133, Antigravity: the terminal line. No mail is sent", async () => {
    for (const p of [oc, agy]) {
      expect((await typed(p.peer, `org x@${D}`)).say).toBe("Type this line in a terminal: peerlink org <your work mail address>");
      expect(existsSync(marker(p.home, p.peer.conv))).toBe(false);
    }
    expect(await mails(`x@${D}`)).toEqual([]);
  });

  it("ORG-212, no bare digits in OpenCode and Antigravity: also with a marker, a line of only digits is never taken", async () => {
    for (const p of [oc, agy]) {
      await fs.mkdir(path.join(p.home, "run"), { recursive: true });
      await fs.writeFile(marker(p.home, p.peer.conv), String(Date.now() + 600_000));
      const r = (await p.peer.signal({ event: "RunCommand", args: "4821 7730", bare_code: true, session_id: p.peer.conv })) as { handled?: boolean };
      expect(r.handled).toBe(false);
      await fs.rm(marker(p.home, p.peer.conv), { force: true });
    }
  });

  it("ORG-134, the other org lines in four agents: the list, all, leave and the later way give the same texts", async () => {
    const individual = "You use peerlink as an individual\n\n  With a work mail address you see the usernames of your colleagues, and they see yours.\n  To join your org: peerlink org <your work mail address>";
    for (const p of [oc, agy]) {
      expect((await typed(p.peer, "org")).say).toBe(individual);
      expect((await typed(p.peer, "org all")).say).toBe(individual);
      expect((await typed(p.peer, "org leave")).say).toMatch(/You are in no org/);
      expect((await typed(p.peer, "4821 7730")).say).toMatch(/no open code|nothing was changed/);
    }
    // The two members, in Claude Code and in Codex: the same list form.
    expect((await typed(cc.peer, "org")).say).toBe(`${D}   you and 1 other\n\n  In your org:\n    sara\n\n  To share this session with one: peerlink share with sara`);
    expect((await typed(cx.peer, "org")).say).toBe(`${D}   you and 1 other\n\n  In your org:\n    omar\n\n  To share this session with one: peerlink share with omar`);
  });

  it("ORG-137, a list name in the agents: share with a colleague gives the same result in Claude Code and in Codex", async () => {
    const want = (name: string) => `✓ ${name} can write to this session\n\n  Ask first: each message waits for your yes.\n  To stop it: peerlink unshare ${name}`;
    expect((await typed(cc.peer, "share with sara")).say).toBe(want("sara"));
    expect((await typed(cx.peer, "share with omar")).say).toBe(want("omar"));
  });
});

describe("a session where peerlink is not loaded: the small prompt filter", () => {
  /** A peerlink home with the filter in its place, and a "node" that only notes that it was started. */
  async function filterHome(): Promise<{ home: string; ran: () => boolean; run: (input: Record<string, unknown>, args?: string[]) => string }> {
    const home = await newHome("filter");
    homes.push(home);
    await fs.mkdir(path.join(home, "bin"), { recursive: true });
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    await fs.mkdir(path.join(home, "app", "dist"), { recursive: true });
    await fs.writeFile(path.join(home, "app", "dist", "cli.js"), "");
    await fs.copyFile(path.join(ROOT, "plugin-anywhere/hooks/filter.sh"), path.join(home, "bin", "peerlink-filter"));
    const fake = path.join(home, "bin", "fake-node");
    await fs.writeFile(fake, `#!/bin/sh\ncat > /dev/null\necho started > "${path.join(home, "started")}"\n`, { mode: 0o755 });
    await fs.writeFile(path.join(home, "anywhere.env"), `PEERLINK_NODE='${fake}'\nPEERLINK_APP='${path.join(home, "app")}'\n`);
    return {
      home,
      ran: () => existsSync(path.join(home, "started")),
      run: (input, args = []) => spawnSync("sh", [path.join(home, "bin", "peerlink-filter"), ...args], { input: JSON.stringify(input), encoding: "utf8", env: { ...process.env, PEERLINK_HOME: home, CLAUDE_PID: "1", PEERLINK_LAUNCHER: "", CODEX_TOOL_CALL_ID: "" } }).stdout,
    };
  }

  it.skipIf(process.platform === "win32")("ORG-214, digits and the marker: the filter starts peerlink for a prompt of only digits only when this conversation waits for a code", async () => {
    const f = await filterHome();
    // No marker: nothing starts, for digits and for every other prompt.
    for (const prompt of ["4821 7730", "48217730", "fix the bug in line 4821 7730", "what is 2 + 2"]) expect(f.run({ session_id: "conv-1", prompt, hook_event_name: "UserPromptSubmit" }), prompt).toBe("");
    expect(f.ran()).toBe(false);
    await fs.writeFile(path.join(f.home, "run", "code-conv-1"), String(Date.now() + 600_000));
    // The marker of this conversation: not for a number in a sentence, not for 9 digits, not for another conversation.
    for (const [session_id, prompt] of [["conv-1", "my port is 48217730"], ["conv-1", "482177301"], ["conv-1", "4821 77"], ["conv-2", "4821 7730"], ["../conv-1", "4821 7730"]]) f.run({ session_id, prompt, hook_event_name: "UserPromptSubmit" });
    expect(f.ran()).toBe(false);
    f.run({ session_id: "conv-1", prompt: "4821-7730", hook_event_name: "UserPromptSubmit" });
    expect(f.ran()).toBe(true);
  });

  it.skipIf(process.platform === "win32")("F-O01, the account's marker: the filter starts peerlink for a line of only digits in EVERY conversation, also for Arabic-Indic digits; never for a sentence", async () => {
    const f = await filterHome();
    await fs.writeFile(path.join(f.home, "run", "code-open"), String(Date.now() + 600_000));
    for (const prompt of ["my port is 48217730", "fix the bug in line 4821 7730", "what is 2 + 2 in hex"]) f.run({ session_id: "conv-9", prompt, hook_event_name: "UserPromptSubmit" });
    expect(f.ran()).toBe(false);
    f.run({ session_id: "conv-9", prompt: "٤٨٢١ ٧٧٣٠", hook_event_name: "UserPromptSubmit" });
    expect(f.ran()).toBe(true);
    const g = await filterHome();
    await fs.writeFile(path.join(g.home, "run", "code-open"), String(Date.now() + 600_000));
    g.run({ session_id: "any-other-conversation", prompt: "4821-7730", hook_event_name: "UserPromptSubmit" });
    expect(g.ran()).toBe(true);
  });

  it.skipIf(process.platform === "win32")("the filter still starts peerlink for the org lines, as for every line that begins with the word peerlink", async () => {
    const f = await filterHome();
    f.run({ session_id: "conv-1", prompt: "peerlink org", hook_event_name: "UserPromptSubmit" });
    expect(f.ran()).toBe(true);
  });

  it("the filter of Windows has the same rule (its code runs on every system)", async () => {
    const home = await newHome("filterwin");
    homes.push(home);
    await fs.mkdir(path.join(home, "bin"), { recursive: true });
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    await fs.mkdir(path.join(home, "app", "dist"), { recursive: true });
    // The runner: a script that prints what it got as arguments.
    await fs.writeFile(path.join(home, "app", "dist", "cli.js"), 'process.stdout.write("ran " + process.argv.slice(2).join(" "));');
    await fs.copyFile(path.join(ROOT, "plugin-anywhere/hooks/filter.mjs"), path.join(home, "bin", "peerlink-filter.mjs"));
    await fs.writeFile(path.join(home, "anywhere.env"), `PEERLINK_NODE='${process.execPath}'\nPEERLINK_APP='${path.join(home, "app")}'\n`);
    const run = (input: Record<string, unknown>) => spawnSync(process.execPath, [path.join(home, "bin", "peerlink-filter.mjs")], { input: JSON.stringify(input), encoding: "utf8", env: { ...process.env, CLAUDE_PID: "", PEERLINK_LAUNCHER: "", CODEX_TOOL_CALL_ID: "" } }).stdout;
    expect(run({ session_id: "conv-1", prompt: "4821 7730" })).toBe("");
    await fs.writeFile(path.join(home, "run", "code-conv-1"), String(Date.now() + 600_000));
    expect(run({ session_id: "conv-1", prompt: "my port is 48217730" })).toBe("");
    expect(run({ session_id: "conv-2", prompt: "4821 7730" })).toBe("");
    expect(run({ session_id: "conv-1", prompt: "4821 7730" })).toBe("ran anywhere-hook");
    expect(run({ session_id: "conv-1", prompt: "peerlink org" })).toBe("ran anywhere-hook");
    // F-O01: the account's marker, for every conversation, also with Arabic-Indic digits.
    await fs.writeFile(path.join(home, "run", "code-open"), String(Date.now() + 600_000));
    expect(run({ session_id: "conv-2", prompt: "4821 7730" })).toBe("ran anywhere-hook");
    expect(run({ session_id: "conv-3", prompt: "٤٨٢١ ٧٧٣٠" })).toBe("ran anywhere-hook");
    expect(run({ session_id: "conv-3", prompt: "my port is 48217730" })).toBe("");
  });
});
