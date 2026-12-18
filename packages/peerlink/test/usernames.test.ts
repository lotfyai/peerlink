// Usernames with real helpers, the real CLI and a relay that has them: choosing one, an invite with no name, the
// names on both sides, a change, and which contacts the server answers about a session.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sodiumReady } from "@peerlink/protocol/sodium";
import { SessionApp } from "../src/session-app.ts";
import { endpointForDir, updateEndpoint } from "../src/endpoints.ts";
import { MIN_CODEX } from "../src/setup.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI, initIdentity, newHome, nextBarNotice, shareBoth, startPeer, type Peer, helperOf } from "./fixtures/peer.ts";

const TTY = new URL("fixtures/tty.mjs", import.meta.url).href;
let relay: LocalRelay;
let tmp = "";
const homes: string[] = [];
const peers: Peer[] = [];
const kids: ChildProcess[] = [];

async function person(name: string): Promise<string> {
  const h = await newHome(name.toLowerCase());
  homes.push(h);
  initIdentity(h, relay.url, name);
  return h;
}
async function session(h: string, project: string, windowPid?: number): Promise<Peer> {
  const dir = path.join(h, "projects", project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(h, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, ...(windowPid ? { PEERLINK_TEST_AGENT_PID: String(windowPid), PEERLINK_TEST_CLAUDE_ARGS: "claude" } : {}) });
  peers.push(p);
  return p;
}
const cmd = async (p: Peer, args: string) => {
  const r = await p.call("command", { args });
  return { ...r, say: String(r.data?.say ?? r.text) };
};
/** Choose a username as a person does: the question, then their own yes. (A wrong form gets no question.) */
const take = async (p: Peer, name: string) => {
  const asked = await cmd(p, `username ${name}`);
  if (!asked.say.endsWith("To answer: peerlink yes   or   peerlink no")) return asked;
  await p.userSays();
  return cmd(p, "yes");
};
const linkIn = (say: string) => /https:\/\/\S+/.exec(say)![0];
const names = async (h: string) => (JSON.parse(await fs.readFile(path.join(h, "contacts.json"), "utf8")) as { contacts: Array<{ name: string }> }).contacts.map((c) => c.name).sort();
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
/** The real CLI. `answers`: what a person types, one after the other, each after the question shows. */
function cli(args: string[], env: Record<string, string>, opts: { tty?: boolean; answers?: string[]; ask?: string } = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, ...args], { env: { ...(process.env as Record<string, string>), ...(opts.tty ? { TERM: "xterm", NO_COLOR: "1", NODE_OPTIONS: `--import=${TTY}`, PEERLINK_TEST_TTY: "1" } : {}), ...env } });
    kids.push(c);
    let out = "";
    const answers = [...(opts.answers ?? [])];
    let seen = 0;
    const on = (d: Buffer) => {
      out += d.toString();
      const n = out.split(opts.ask ?? /Username:|for ever\? \(yes or no\)/).length - 1;
      if (n > seen && answers.length) {
        seen = n;
        c.stdin.write(`${answers.shift()!}\n`);
        if (!answers.length) c.stdin.end();
      }
    };
    c.stdout.on("data", on);
    c.stderr.on("data", on);
    if (!opts.answers?.length) c.stdin.end();
    const late = setTimeout(() => c.kill("SIGKILL"), 25_000);
    c.on("close", (code) => {
      clearTimeout(late);
      resolve({ code, out });
    });
  });
}

beforeAll(async () => {
  relay = await startRelay({ usernames: true });
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pl-user-")));
}, 60_000);
afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  for (const k of kids) k.kill("SIGKILL");
  await relay?.dispose().catch(() => {});
  for (const h of [...homes, tmp]) if (h) await fs.rm(h, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

describe("an invite with usernames", () => {
  let lotfyHome = "";
  let saraHome = "";
  let lotfy: Peer;
  let sara: Peer;

  it("no username yet: invite and accept say the one step, and the link still works after it", async () => {
    lotfyHome = await person("Lotfy Login");
    saraHome = await person("Sara Login");
    [lotfy, sara] = [await session(lotfyHome, "shop"), await session(saraHome, "web")];
    const step = "To choose your username: peerlink username <name>";
    expect((await cmd(lotfy, "invite")).say).toBe(`First choose your username: the other person sees it\n\n  Then type this again.\n  ${step}`);
    expect((await cmd(lotfy, "username")).say).toBe(`You have no username yet\n\n  ${step}`);
    expect((await cmd(lotfy, "status")).say).toContain(step);
    for (const [typed, want] of [
      ["Lotfy Ali", "A username has letters a-z, numbers and single hyphens\n\n  Type: peerlink username lotfy-ali"],
      ["José", "A username has only the letters a-z, numbers and single hyphens\n\n  Type: peerlink username jose"],
      ["لطفي", "A username has only the letters a-z, numbers and single hyphens\n\n  Type: peerlink username <name>"],
      ["al", "Too short: a username has 4 to 20 characters\n\n  Type: peerlink username <name>"],
      ["a-very-long-username-for-me", "Too long: a username has 4 to 20 characters\n\n  Type: peerlink username a-very-long-username"],
      ["5sara", "A username starts with a letter\n\n  It has no hyphen at the end and no two hyphens together.\n  Type: peerlink username sara"],
      ["me@example.com", "That is an email address\n\n  A username is a short word, for example: sara\n  Type: peerlink username <name>"],
      ["lot\u200bfy", "A username has only the letters a-z, numbers and single hyphens\n\n  Type: peerlink username lot-fy"],
    ] as const) expect((await cmd(lotfy, `username ${typed}`)).say, typed).toBe(want);
    // A typing mistake would stay for ever: one question, and no takes nothing.
    const question = "Take the username lotfy?\n\n  You can never change it, and nobody else can get it.\n  To answer: peerlink yes   or   peerlink no";
    expect((await cmd(lotfy, "username @Lotfy")).say).toBe(question);
    expect((await cmd(lotfy, "no")).say).toBe("✗ Nothing changed");
    expect((await cmd(lotfy, "username")).say).toBe(`You have no username yet\n\n  ${step}`);
    expect((await cmd(lotfy, "username @Lotfy")).say).toBe(question);
    await lotfy.userSays();
    expect((await cmd(lotfy, "yes")).say).toBe("✓ You are lotfy, for ever\n\n  To connect with a person: peerlink invite");
    const inv = await cmd(lotfy, "invite");
    expect(inv.say).toMatch(/^Send this line to one person(?: {3}✓ copied)?\n\n {2}peer accept https:\S+\n\n {2}It works one time, for 24 hours, and shares no session\.\n {2}New to peerlink\? The link shows the first steps\.$/);
    const line = `accept ${linkIn(inv.say)}`;
    expect((await cmd(sara, line)).say).toBe(`First choose your username: the other person sees it\n\n  The link still works: accept it again after that.\n  ${step}`);
    await take(sara, "sara");
    // Each side gets the other one's username, never the computer's login name. Nothing is shared.
    expect((await cmd(sara, line)).say).toBe("✓ Connected with lotfy\n\n  No session is shared yet. Each of you shares their own.\n  To let lotfy write to this one: peerlink share lotfy");
    expect(await nextBarNotice(lotfyHome)).toBe("sara accepted your invite");
    expect([await names(saraHome), await names(lotfyHome)]).toEqual([["lotfy"], ["sara"]]);
    expect((await cmd(lotfy, "message sara: hi")).say).toContain("sara shares no session with you yet");
    await shareBoth(lotfy, "sara", sara, "lotfy");
    await until(() => cmd(lotfy, "status"), (r) => /You can write to: +sara\/web/.test(r.say));
    const sent = await lotfy.send("sara", "hi");
    expect(sent.data.status, sent.text).toBe("delivered");
    expect((await sara.waitEvent((e) => e.content === "hi")).meta.from_name).toBe("lotfy");
  }, 60_000);

  it("a word after invite is no name; a contact and an own agent answer as before", async () => {
    const r = await cmd(lotfy, "invite omar");
    expect(r.say).toMatch(/peer accept https:/);
    expect(r.say).toContain('"omar" is not saved: each person has their own username.');
    expect((await cmd(lotfy, "invite sara")).say).toMatch(/^sara is already a contact\n/);
    expect((await cmd(lotfy, "invite codex")).say).toMatch(/^Codex is your own agent/);
    expect((await cmd(lotfy, "status")).say).toContain("1 not used yet");
  }, 30_000);

  it("a contact has no other name: rename changes only the session", async () => {
    expect((await cmd(lotfy, "rename sara to boss")).say).toContain("✗ Nothing changed\n\n  sara is a contact, and a contact has its own username, so you cannot change it.");
    expect((await cmd(lotfy, "rename boss")).say).toBe("✓ This session is now called boss");
    expect(await names(lotfyHome)).toEqual(["sara"]);
  }, 30_000);

  it("the same name or one that looks the same: not available, and it does not say why", async () => {
    const other = await session(await person("Other"), "x");
    for (const n of ["sara", "s-ara", "codex", "playmaker1", "pl-abcd-efgh", "again"]) expect((await take(other, n)).say).toBe(`${n} is not available\n\n  Choose another name.\n  Type: peerlink username <name>`);
    expect((await cmd(other, "username")).say).toContain("You have no username yet");
  }, 30_000);

  it("another contact has that name here already: the new one is sara-2, and peerlink says so", async () => {
    const h = await person("Mona");
    const mona = await session(h, "m");
    await take(mona, "mona");
    // A contact with a name from before usernames.
    const file = path.join(h, "contacts.json");
    await fs.writeFile(file, JSON.stringify({ v: 1, contacts: [{ name: "Lotfy", code: "pl-0000-0000", relay: relay.url, sign_pk: "", box_pk: "", added_at: 1, verified: "invite" }] }));
    const inv = await cmd(lotfy, "invite");
    const r = await cmd(mona, `accept ${linkIn(inv.say)}`);
    expect(r.say).toMatch(/^✓ Connected with lotfy-2\n\n {2}You have another contact named lotfy, so this one is lotfy-2 here\.\n {2}No session is shared yet\./);
    expect(await names(h)).toEqual(["Lotfy", "lotfy-2"]);
    expect(await nextBarNotice(lotfyHome)).toBe("mona accepted your invite");
  }, 30_000);

  it("a username never changes: no other name, no way to give it up, and no question that could open one", async () => {
    for (const a of ["username sara-ali", "username sara-ali yes", "username off", "username off yes"]) expect((await cmd(sara, a)).say, a).toBe("You are sara\n\n  A username never changes, so nothing was changed.");
    for (const a of ["username", "username Sara"]) expect((await cmd(sara, a)).say, a).toBe("You are sara\n\n  A username never changes.");
    // The contacts stay connected, with the same name.
    await lotfy.send("sara", "still there?");
    await sara.waitEvent((e) => e.content === "still there?");
    const r = await cmd(lotfy, `accept ${linkIn((await cmd(sara, "invite")).say)}`);
    expect(r.say).toMatch(/^✓ Connected with sara\n\n {2}The sessions that were shared before stay shared\./);
    expect((await names(lotfyHome)).filter((n) => n.startsWith("sara"))).toEqual(["sara"]);
  }, 30_000);

  it("a turn that another person started cannot choose the username", async () => {
    const fresh = await session(await person("Fresh Login"), "f");
    await sara.peerTurn("lotfy");
    for (const a of ["username hacked", "username hacked yes"]) expect((await sara.callInTurn(a)).isError, a).toBe(true);
    await sara.signal({ event: "Stop" });
    // The agent alone cannot take one either: it gets the question, and its own "yes" counts for nothing.
    expect((await cmd(fresh, "username")).say).toMatch(/^You have no username yet\n/);
  }, 30_000);
});

describe("the server answers about a session only to the people it is shared with", () => {
  const status = async (p: Peer, who: string) => {
    const r = await p.call("get_status", { contact: who });
    return (r.data.sessions as Array<{ status: string }>).map((s) => s.status);
  };

  it("share: the live state; unshare, block or remove, also from a terminal: hidden at once", async () => {
    const [ah, bh] = [await person("Ann"), await person("Ben")];
    const [a, b] = [await session(ah, "one"), await session(bh, "two")];
    await take(a, "annika");
    await take(b, "benno");
    await cmd(b, `accept ${linkIn((await cmd(a, "invite")).say)}`);
    await nextBarNotice(ah);
    await shareBoth(a, "benno", b, "annika");
    await until(() => status(a, "benno"), (s) => s.join() === "idle");
    const id = (JSON.parse(await fs.readFile(path.join(ah, "state.json"), "utf8")) as { reachable: Array<{ endpoint: string }> }).reachable[0]!.endpoint;
    const raw = async () => ((await a.call("get_status", { contact: "benno", session: id })).data.sessions as Array<{ status: string }>)[0]!.status;
    expect(await raw()).toBe("idle");
    await cmd(b, "unshare annika");
    expect(await raw()).toBe("unknown");
    await cmd(b, "share with annika always allow");
    expect(await raw()).toBe("idle");
    // Removed in a terminal: the list of the open session changes too.
    const r = await cli(["remove", "annika"], { PEERLINK_HOME: bh, PEERLINK_NAME: "" }, { tty: true });
    expect(r.out, r.out).toContain("annika is not a contact any more");
    expect(await raw()).toBe("unknown");
  }, 60_000);

  it("a further window closes: its session is nobody's any more, also when its helper could not say goodbye", async () => {
    const [ah, bh] = [await person("Cleo"), await person("Dora")];
    const win = async () => {
      const c = spawn("sleep", ["300"], { stdio: "ignore" });
      kids.push(c);
      await new Promise((r) => c.once("spawn", r));
      return c;
    };
    const [w1, w2] = [await win(), await win()];
    const first = await session(ah, "shop", w1.pid);
    const second = await session(ah, "shop", w2.pid);
    const b = await session(bh, "two");
    await take(first, "cleo-c");
    await take(b, "dora-d");
    await cmd(b, `accept ${linkIn((await cmd(first, "invite")).say)}`);
    await nextBarNotice(ah);
    await until(() => cmd(second, "share with dora-d always allow"), (r) => /dora-d is always allowed in this session/.test(r.say));
    const id = (await until(async () => (JSON.parse(await fs.readFile(path.join(bh, "state.json"), "utf8")) as { reachable?: Array<{ endpoint: string }> }).reachable ?? [], (x) => x.length > 0))[0]!.endpoint;
    const raw = async () => ((await b.call("get_status", { contact: "cleo-c", session: id })).data.sessions as Array<{ status: string }>)[0]!.status;
    expect(await raw()).toBe("idle");
    // The window and its helper are killed: nobody said goodbye.
    // (The helper first: one that outlives its keeper sees that the window is gone, and says goodbye.)
    await new Promise((r) => (w2.once("exit", r), w2.kill("SIGKILL")));
    process.kill(helperOf(second), "SIGKILL");
    process.kill(second.pid!, "SIGKILL");
    await until(raw, (s) => s === "lost");
    // The next start of any session of this person tells the server.
    await session(ah, "shop", w1.pid);
    await until(raw, (s) => s === "unknown");
    // (The server said yes; a moment later the session is off the list here too.)
    await until(async () => (JSON.parse(await fs.readFile(path.join(ah, "state.json"), "utf8")) as { shares_ended?: string[] }).shares_ended, (x) => x === undefined);
  }, 60_000);

  it("an older server does not know share lists: nothing is shown, and it is asked one time for each login", async () => {
    await sodiumReady();
    const old = process.env.PEERLINK_HOME;
    process.env.PEERLINK_HOME = await fs.mkdtemp(path.join(tmp, "old-"));
    try {
      const logs: string[] = [];
      const app = new SessionApp({ notify: async () => {}, bridge: false, log: (l: string) => void logs.push(l) } as never);
      const asked: Array<{ session: string; codes: string[] }> = [];
      const ids: string[] = [];
      for (const d of ["a", "b", "c"]) {
        const dir = path.join(tmp, `p-${d}`);
        await fs.mkdir(dir, { recursive: true });
        ids.push((await endpointForDir(dir, null)).id);
      }
      await updateEndpoint(ids[1]!, (e) => void (e.shares = ["pl-AAAA-AAAA"]));
      app.session = ids[0]!;
      let answer = async (_a: unknown): Promise<unknown> => ({ ok: true });
      const inner = app as unknown as { conn: unknown; sayShares(ids?: string[]): Promise<void> };
      inner.conn = { state: "online", request: async (_op: string, args: { session: string; codes: string[] }) => (asked.push(args), answer(args)) };
      // A login: this session (also with nobody on its list) and the one that is shared; not the one nobody ever shared.
      await inner.sayShares();
      expect(asked.sort((x, y) => x.codes.length - y.codes.length)).toEqual([{ session: ids[0], codes: [] }, { session: ids[1], codes: ["pl-AAAA-AAAA"] }]);
      asked.length = 0;
      answer = async () => {
        throw new Error("the peerlink server (relay.test) is older than this peerlink and does not know this request. The person who runs that server must update it.");
      };
      await inner.sayShares();
      await inner.sayShares([ids[1]!]);
      expect(asked).toHaveLength(1);
      expect(logs).toEqual([]);
    } finally {
      if (old === undefined) delete process.env.PEERLINK_HOME;
      else process.env.PEERLINK_HOME = old;
    }
  });
});

describe("the terminal", () => {
  const envFor = async (name: string) => {
    const codex = path.join(tmp, "codex");
    await fs.writeFile(codex, `#!/bin/sh\n[ "$1" = "--version" ] && { echo "codex-cli ${MIN_CODEX}"; exit 0; }\nexit 1\n`, { mode: 0o755 });
    const d = path.join(tmp, name);
    return {
      PEERLINK_HOME: path.join(d, ".peerlink"), PEERLINK_BIN_DIR: path.join(d, "bin"), PEERLINK_CLAUDE_BIN: path.join(d, "no-claude"), CLAUDE_CONFIG_DIR: path.join(d, "claude"),
      PEERLINK_CODEX_BIN: codex, CODEX_HOME: path.join(d, "codex-home"), XDG_CONFIG_HOME: path.join(d, "xdg"), XDG_DATA_HOME: path.join(d, "data"), PEERLINK_ZSH_DIRS: path.join(d, "zsh"), GEMINI_CLI_HOME: path.join(d, "gem"),
      PEERLINK_OPENCODE_BIN: path.join(d, "no-oc"), PEERLINK_DEFAULT_RELAY: relay.url, SHELL: "/bin/sh", PATH: `${path.join(d, "bin")}:${process.env.PATH}`,
    };
  };

  it("setup in a terminal asks one question until a name is free, and never again; the last screen shows the name", async () => {
    const env = await envFor("ask");
    const r = await cli(["setup"], env, { tty: true, answers: ["codex", "yes", "Zeina K", "zeinna", "no", "zeina", "yes"] });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("Choose your username. People see it when you invite them.");
    expect(r.out).toContain("codex is not available. Choose another name.");
    expect(r.out).toContain("(Enter: zeina-k)");
    expect(r.out).toContain("✓ Ready, zeina");
    const again = await cli(["setup"], env, { tty: true, answers: [] });
    expect(again.out).not.toContain("Choose your username");
    expect(again.out).toContain("Ready, zeina");
    // A lost local file with the keys still there: the server knows the name, so nothing is asked.
    await fs.rm(path.join(env.PEERLINK_HOME, "state.json"), { force: true });
    const keys = await cli(["setup"], env, { tty: true, answers: [] });
    expect(keys.out).not.toContain("Choose your username");
    expect(keys.out).toContain("Ready, zeina");
    // The terminal's own commands.
    expect((await cli(["username"], env)).out).toMatch(/^You are zeina\n/);
    expect((await cli(["whoami"], env)).out).toMatch(/username: +zeina\n/);
    const inv = await cli(["invite"], env, { tty: true });
    expect(inv.out).toMatch(/Send this line to one person\n\n {2}peer accept https:\S+\n/);
    // Uninstall names it in its question.
    const un = await cli(["uninstall"], env, { tty: true, answers: ["n"], ask: "Remove peerlink?" });
    expect(un.out.replace(/\s+/g, " ")).toContain("Nobody can use the name zeina again, also not you.");
  }, 90_000);

  it("setup: Enter at \"Take X for ever?\" is No: the name is not taken, and the question for a name comes again (audit B-B2)", async () => {
    const env = await envFor("enter-no");
    const r = await cli(["setup"], env, { tty: true, answers: ["omar-zz", "", "omar-yy", "yes"] });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('Take "omar-zz" for ever? (yes or no) (Enter: no)');
    expect(r.out).not.toContain("Ready, omar-zz");
    expect(r.out).toContain("✓ Ready, omar-yy");
  }, 90_000);

  it("F-05: a busy network: the claim does its proof of work and gets the name; at the last guard the sentence says when and names another network", async () => {
    // 1 name with no work, then work that grows by one bit for each name, the last guard at 3 names (one network: 127.0.0.1).
    const busy = await startRelay({ usernames: true, limits: { newUsernamesPerIpDay: 1, usernamesPerExtraPowBit: 1, maxUsernamesPerIpDay: 3 } });
    try {
      const outs: string[] = [];
      for (const n of ["busy-anna", "busy-bilal", "busy-carla", "busy-dina"]) {
        const env = { ...(await envFor(n)), PEERLINK_DEFAULT_RELAY: busy.url };
        const r = await cli(["setup", "--username", n], env);
        outs.push(`${r.code}: ${r.out.replace(/\s+/g, " ")}`);
      }
      for (const o of outs.slice(0, 3)) expect(o).toMatch(/^0: /);
      expect(outs[3]).toMatch(/^1: .*Too many usernames came from this network today\. Nothing was changed\. It works again at 00:00 UTC \(in \d+ hours?\)\. Or try from another network, for example a phone hotspot\./);
    } finally {
      await busy.dispose().catch(() => {});
    }
  }, 120_000);

  it("a script: --username chooses it, a wrong or taken one is said, and with no flag nothing is asked", async () => {
    const env = await envFor("script");
    const bad = await cli(["setup", "--username", "No Good"], env);
    expect([bad.code, bad.out]).toEqual([1, "A username has letters a-z, numbers and single hyphens. Use: --username no-good. Nothing was changed.\n"]);
    const none = await cli(["setup"], env);
    expect(none.code, none.out).toBe(0);
    // (A line for a terminal has the short name of the program, which this setup added.)
    expect(none.out).toContain("You have no username yet. Before your first invite, type: peer username <name>");
    const taken = await cli(["setup", "--username", "zeina"], env);
    expect(taken.code).toBe(1);
    expect(taken.out).toContain('zeina is not available. Choose another name. To choose your username, run: peer username <name>');
    const ok = await cli(["setup", "--username", "karim-s"], env);
    expect(ok.code, ok.out).toBe(0);
    expect(ok.out).not.toContain("no username");
    expect((await cli(["username"], env)).out).toMatch(/^You are karim-s\n\n {2}A username never changes\./);
    // A second --username changes nothing, and says it.
    const other = await cli(["setup", "--username", "karim-t"], env);
    expect([other.code, /You are karim-s\. A username never changes, so nothing was changed\./.test(other.out)], other.out).toEqual([0, true]);
    // An agent's shell cannot change it.
    const agent = await cli(["username", "other-name"], env);
    expect(agent.code).toBe(2);
    expect(agent.out).toContain("it needs a person.\nIn your own terminal, or in the chat box of Claude Code or Codex, type: peerlink username other-name");
    // A session where peerlink is not loaded: the same commands.
    const plain = await new Promise<string>((resolve) => {
      const c = spawn(process.execPath, [CLI, "anywhere-hook"], { env: { ...(process.env as Record<string, string>), ...env, PEERLINK_TEST_CLAUDE_ARGS: "claude" } });
      let out = "";
      c.stdout.on("data", (d: Buffer) => (out += d.toString()));
      c.on("close", () => resolve(out));
      c.stdin.end(JSON.stringify({ session_id: "s-1", cwd: tmp, hook_event_name: "UserPromptSubmit", prompt: "peerlink username" }));
    });
    expect(plain).toContain("You are karim-s\\n");
  }, 90_000);
});
