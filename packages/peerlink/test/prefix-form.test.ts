// In a session where peerlink is on, "peerlink invite" (the form for sessions where peerlink is not
// on yet) works the same as "invite omar", through the real plugin hook (this test process plays Claude
// Code). The word peerlink makes it clear, so "peerlink add zed" is an invite with no question.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
let relay: LocalRelay;
let home: string;
let ali: Peer;

async function hook(event: string, input: Record<string, unknown> = {}, codexArgs?: string): Promise<string> {
  // Codex runs its hooks as children of the Codex process (here: this test process), with no CLAUDE_PID.
  const env: Record<string, string | undefined> = { ...process.env, PEERLINK_HOME: home, PEERLINK_TEST_CLAUDE_ARGS: "" };
  if (codexArgs === undefined) env.CLAUDE_PID = String(process.pid);
  else {
    delete env.CLAUDE_PID;
    env.PEERLINK_TEST_CODEX_ARGS = codexArgs;
  }
  const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), event, ...(codexArgs === undefined ? [] : ["--codex"])], {
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stdin.end(JSON.stringify({ session_id: "s-prefix", ...input }));
  await new Promise((r) => child.on("exit", r));
  return out;
}

const reason = (out: string): string | null => {
  try {
    const v = JSON.parse(out) as { decision?: string; reason?: string; continue?: boolean; stopReason?: string };
    return v.continue === false ? (v.stopReason ?? "") : v.decision === "block" ? (v.reason ?? "") : null;
  } catch {
    return null;
  }
};

beforeAll(async () => {
  relay = await startRelay();
  home = await newHome("prefix");
  initIdentity(home, relay.url, "Ali");
  ali = await startPeer(home, "ali-app");
});

afterAll(async () => {
  await ali?.close();
  await relay?.dispose();
  await fs.rm(home, { recursive: true, force: true });
});

describe("the peerlink form in a session where peerlink is on", () => {
  it("every command of the help runs after the word peerlink, with no model; a sentence about peerlink goes to the model", async () => {
    await hook("Stop");
    const say = async (prompt: string) => {
      const r = reason(await hook("UserPromptSubmit", { prompt }));
      if (r === null) await hook("Stop");
      return r;
    };
    expect(await say("peerlink rename my app")).toContain("cannot be shared");
    expect(await say("peerlink webhook list")).toContain("You have no webhooks");
    expect(await say("peerlink requests")).not.toBeNull();
    expect(await say("peerlink whoami")).toContain("works only in a terminal");
    expect(await say("peerlink reply: yes, all green")).toContain("no message that waits for an answer");
    expect(await say("peerlink remove the plugin from this project")).toBeNull();
    expect(await say("peerlink share is broken, please find out why it does not work")).toBeNull();
  });

  it("a mail address and a mail code never stay in the model's history: the prompt is blocked and left out, in both agents; a server without mail says so", async () => {
    await hook("Stop");
    const no = "This peerlink server sends no mail\n\n  Your username works on this computer only.\n  To move it, in a terminal: peerlink backup";
    for (const prompt of ["peerlink email sara@mail.example", "/peer email sara@mail.example", "peerlink email off sara@mail.example", "peerlink 4821 7730", "peerlink 48217730"]) {
      const v = JSON.parse(await hook("UserPromptSubmit", { prompt }));
      expect(v, prompt).toMatchObject({ decision: "block", hookSpecificOutput: { suppressOriginalPrompt: true } });
      expect(v.continue, prompt).toBeUndefined();
      expect(JSON.stringify(v), prompt).not.toMatch(/sara@|4821/);
    }
    expect(reason(await hook("UserPromptSubmit", { prompt: "peerlink email" }))).toBe(no);
    expect(reason(await hook("UserPromptSubmit", { prompt: "peerlink email sara@mail.example" }))).toBe(no);
    const cx = JSON.parse(await hook("UserPromptSubmit", { prompt: "peerlink email sara@mail.example", turn_id: "t" }, "codex"));
    // (Codex: a stopped prompt, "Hook stopped", also for a mail line: Codex keeps it out of every history the same way. FORM-009.)
    expect(cx).toEqual({ continue: false, stopReason: no });
    // A sentence about mail, and a number in a message, are no such line.
    const m = reason(await hook("UserPromptSubmit", { prompt: "peerlink message nobody: call 4821 7730" }));
    expect(m).toContain('No contact is named "nobody".');
  });

  it("the agent gets a refusal for an address, a code and off, with no question that a yes could answer; in another person's turn not even the state", async () => {
    await ali.userSays();
    for (const args of ["email sara@mail.example", "4821 7730", "email off", "email off later"]) {
      const r = await ali.call("command", { args });
      expect(r.data.say, args).toContain("For your privacy, type this line yourself");
      expect(r.data.status, args).toBeUndefined();
    }
    await ali.signal({ event: "Stop" });
    await ali.peerTurn("Eve");
    ali.userTurns = false;
    expect((await ali.call("command", { args: "email" })).text).toContain("Your email is not shown here");
    expect((await ali.call("command", { args: "email off later" })).text).toContain("works only in a turn the user started");
    ali.userTurns = true;
    await ali.signal({ event: "Stop" });
    await hook("Stop");
  });

  it("peerlink invite and peerlink add make an invite link at once; peerlink yes answers only a question of peerlink", async () => {
    await hook("Stop"); // the fast path runs only between turns
    const inv = reason(await hook("UserPromptSubmit", { prompt: "peerlink invite" }));
    expect(inv).toMatch(/^Send this line to one person\b[\s\S]*https:\/\/peerlink-cli\.com\/i\//i);
    const add = reason(await hook("UserPromptSubmit", { prompt: "peerlink add zed" }));
    expect(add).toMatch(/^Send this line to one person\b[\s\S]*https:\/\/peerlink-cli\.com\/i\//i);
    expect(reason(await hook("UserPromptSubmit", { prompt: "peerlink yes" }))).toContain("There is no open question from peerlink");
    expect(reason(await hook("UserPromptSubmit", { prompt: "peerlink status" }))).toContain("● online");
  }, 60_000);

  it("a 300 KB paste through the real hook: handed over in a private file (gone after), answered with the prompt suppressed, never sent to the model", async () => {
    await hook("Stop");
    const paste = Array.from({ length: 6000 }, (_, i) => `line ${i}: the payment tests are green, and the build finished`).join("\n");
    expect(paste.length).toBeGreaterThan(256 * 1024);
    // (With no root the same paste is the person's text for the agent: peerlink takes nothing of it.)
    expect(await hook("UserPromptSubmit", { prompt: `message nobody: \n\n<pasted_content id="8590">\n${paste.slice(0, 2000)}\n</pasted_content id="8590">\n` })).not.toMatch(/"decision":"block"|"continue":false/);
    await hook("Stop");
    const out = await hook("UserPromptSubmit", { prompt: `peerlink message nobody: \n\n<pasted_content id="8590">\n${paste}\n</pasted_content id="8590">\n` });
    expect(JSON.parse(out)).toEqual({
      decision: "block",
      reason: "✗ nobody is not a contact yet\n\n  To connect with a person: peerlink invite",
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true },
    });
    expect((await fs.readdir(path.join(home, "run"))).filter((f) => f.startsWith("in-"))).toEqual([]);
  }, 60_000);

  it("Codex: the peerlink form runs in the plugin (a stopped prompt and its text only); never in codex exec; the short form goes to the model", async () => {
    await hook("Stop", {}, "codex");
    const out = await hook("UserPromptSubmit", { prompt: "peerlink invite kim", turn_id: "t-1" }, "codex");
    expect(JSON.parse(out)).toEqual({ continue: false, stopReason: expect.stringMatching(/^Send this line to one person\b[\s\S]*https:\/\/peerlink-cli\.com\/i\//i) });
    await hook("Stop", {}, "codex");
    expect(reason(await hook("UserPromptSubmit", { prompt: "peerlink invite lee", turn_id: "t-2" }, "codex exec peerlink invite lee"))).toBeNull();
    await hook("Stop", {}, "codex");
    expect(reason(await hook("UserPromptSubmit", { prompt: "invite lee", turn_id: "t-3" }, "codex"))).toBeNull();
  }, 60_000);
});
