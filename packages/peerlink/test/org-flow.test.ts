// Individual and Org, from the first line to a shared session (cases ORG-*): real helpers against a real local relay.
// The relay's mail company and DNS live in its own memory (packages/relay/test/with-mail.ts): no real mail is ever sent.
// Names: omar, sara, ali are colleagues at corp.example; lina is a person outside.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import os from "node:os";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI, barNotice, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { MIN_CODEX } from "../src/setup.ts";

const TTY = new URL("fixtures/tty.mjs", import.meta.url).href;
const kids: ChildProcess[] = [];
const QUESTION = /Username:|for ever\? \(yes or no\)|\(Enter: skip\):|\(Enter: later\):/;
/** The real program. `answers`: what a person types, one after the other, each after a question shows. */
function cli(args: string[], env: Record<string, string>, opts: { tty?: boolean; answers?: string[] } = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, ...args], { env: { ...(process.env as Record<string, string>), ...(opts.tty ? { TERM: "xterm", NO_COLOR: "1", NODE_OPTIONS: `--import=${TTY}`, PEERLINK_TEST_TTY: "1" } : {}), ...env } });
    kids.push(c);
    let out = "";
    const answers = [...(opts.answers ?? [])];
    let seen = 0;
    const on = (d: Buffer) => {
      out += d.toString();
      const n = out.split(QUESTION).length - 1;
      if (n > seen && answers.length) {
        seen = n;
        c.stdin.write(`${answers.shift()!}\n`);
        if (!answers.length) c.stdin.end();
      }
    };
    c.stdout.on("data", on);
    c.stderr.on("data", on);
    if (!opts.answers?.length) c.stdin.end();
    const late = setTimeout(() => c.kill("SIGKILL"), 40_000);
    c.on("close", (code) => {
      clearTimeout(late);
      // (A terminal folds long lines and moves the cursor: the words are what counts.)
      resolve({ code, out: out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\s+/g, " ") });
    });
  });
}

let relay: LocalRelay;
const homes: Record<string, string> = {};
const peers: Peer[] = [];
const D = "corp.example";

async function person(name: string): Promise<Peer> {
  const h = await newHome(name);
  homes[name] = h;
  initIdentity(h, relay.url, name);
  return session(name, "shop");
}
async function session(name: string, project: string): Promise<Peer> {
  const dir = path.join(homes[name]!, "projects", project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(homes[name]!, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
  peers.push(p);
  return p;
}
/** A line that the person typed: the prompt hook hands it over, with the id of this conversation. */
const typed = async (p: Peer, line: string): Promise<{ handled: boolean; say: string }> => {
  const r = (await p.signal({ event: "RunCommand", args: line, prefixed: true, session_id: p.conv })) as { handled?: boolean; say?: string } | null;
  await p.signal({ event: "Stop" });
  return { handled: r?.handled === true, say: String(r?.say ?? "") };
};
/** A typed line of only digits: the hook saw the marker of this conversation and says "this may be the code". */
const bare = async (p: Peer, digits: string, conv = p.conv): Promise<{ handled: boolean; say: string }> => {
  const r = (await p.signal({ event: "RunCommand", args: digits, bare_code: true, session_id: conv })) as { handled?: boolean; say?: string } | null;
  await p.signal({ event: "Stop" });
  return { handled: r?.handled === true, say: String(r?.say ?? "") };
};
/** What the agent calls by itself (a tool call): nobody typed it. */
const flat = (x: string): string => x.replace(/\s+/g, " ").trim();
/** (The answer of a tool call has the form for an agent: the same words, in other lines.) */
const agent = async (p: Peer, args: string) => {
  const r = await p.callInTurn(args);
  return flat(String(r.data?.say ?? r.text));
};
const mails = async (to: string): Promise<Array<{ text: string }>> => (await (await fetch(`${relay.url}/__test/?to=${encodeURIComponent(to)}`)).json()) as Array<{ text: string }>;
const codeOf = async (to: string): Promise<string> => /^Your code: (\d{4} \d{4})$/m.exec((await mails(to)).at(-1)!.text)![1]!;
const json = async <T>(name: string, file: string): Promise<T> => JSON.parse(await fs.readFile(path.join(homes[name]!, file), "utf8")) as T;
const contacts = async (name: string) => (await json<{ contacts: Array<{ name: string; code: string; verified: string; org?: string }> }>(name, "contacts.json").catch(() => ({ contacts: [] }))).contacts;
const marker = (name: string, conv: string) => path.join(homes[name]!, "run", `code-${conv}`);
/** The marker of the account: a code waits, in every conversation of this person. */
const accountMarker = (name: string) => path.join(homes[name]!, "run", "code-open");
/** Every file of a person's peerlink folder (not the keys), as one text. */
async function onDisk(name: string): Promise<string> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!/^(?:app|bin|projects|node_modules)$/.test(e.name)) await walk(f);
      } else if (e.isFile() && (await fs.stat(f)).size < 2_000_000) out.push(await fs.readFile(f, "utf8").catch(() => ""));
    }
  };
  await walk(homes[name]!);
  return out.join("\n");
}
async function join(p: Peer, address: string): Promise<string> {
  expect((await typed(p, `org ${address}`)).say).toContain("Look in your mail for a code");
  return (await bare(p, await codeOf(address))).say;
}
const FIRST = (me: string) => `✓ You are in the org ${D}\n\n  You are the first one here. A colleague who joins sees your username: ${me}\n  A colleague reaches no session of yours until you share one.\n  To leave the org: peerlink org leave`;
const NOT_TYPED = "For your privacy, the agent does not handle your address or its code, and nothing was changed Type the line yourself: peerlink org <your work mail address>";
const INDIVIDUAL = "You use peerlink as an individual\n\n  With a work mail address you see the usernames of your colleagues, and they see yours.\n  To join your org: peerlink org <your work mail address>";

let omar: Peer, sara: Peer, ali: Peer, lina: Peer;

beforeAll(async () => {
  relay = await startRelay({ usernames: true, mail: true });
  [omar, sara, ali, lina] = [await person("omar"), await person("sara"), await person("ali"), await person("lina")];
  for (const [p, name] of [[omar, "omar"], [sara, "sara"], [ali, "ali-k"], [lina, "lina"]] as const) expect((await typed(p, `username ${name} yes`)).say).toContain(`You are ${name}, for ever`);
}, 120_000);
afterAll(async () => {
  for (const k of kids) k.kill("SIGKILL");
  for (const p of peers) await p.close();
  await relay?.dispose();
  for (const h of Object.values(homes)) await fs.rm(h, { recursive: true, force: true });
});

describe("joining, in a session of Claude Code", () => {
  it("ORG-051, an individual: what an org gives, and the line to join", async () => {
    expect((await typed(omar, "org")).say).toBe(INDIVIDUAL);
    expect(await agent(omar, "org")).toBe(flat(INDIVIDUAL));
  });

  it("ORG-010, not typed: the agent cannot give an address. ORG-206, 8 digits with no open code go to the model", async () => {
    expect(await agent(omar, `org omar@${D}`)).toBe(NOT_TYPED);
    expect(await mails(`omar@${D}`)).toEqual([]);
    // No code was asked in this conversation: peerlink does not start for a line of digits.
    expect(await bare(omar, "4821 7730")).toEqual({ handled: false, say: "" });
  });

  it("ORG-030/033: a public mail service and a school are refused before any mail, with the domain in the first line", async () => {
    expect((await typed(omar, "org omar@gmail.com")).say).toBe("✗ No org for gmail.com\n\n  gmail.com is a public mail service: its people are strangers.\n  To connect with a person: peerlink invite");
    expect((await typed(omar, "org omar@cs.example.edu")).say).toBe("✗ No org for cs.example.edu\n\n  A school or university has too many people for one list.\n  To connect with a person: peerlink invite");
    // ORG-014: a typing mistake of a public domain is that public domain, with no question.
    expect((await typed(omar, "org omar@gmial.com")).say).toContain("✗ No org for gmail.com");
    expect((await typed(omar, "org not-an-address")).say).toContain("This is not a mail address, so nothing was sent.");
    // None of them left a marker: this session waits for nothing.
    expect(existsSync(marker("omar", omar.conv))).toBe(false);
  });

  it("ORG-005, start in a session: one answer, and this session waits for the code. ORG-213, the marker has the end time and no code", async () => {
    const r = await typed(omar, `org omar@${D}`);
    expect(r).toEqual({ handled: true, say: "○ Look in your mail for a code\n\n  It comes when this address can be used. The sender is login@relay.test.\n  To join: type the 8 digits here, as your next line" });
    const m = await fs.readFile(marker("omar", omar.conv), "utf8");
    expect(Number(m)).toBeGreaterThan(Date.now() + 14 * 60_000);
    expect(Number(m)).toBeLessThan(Date.now() + 16 * 60_000);
    expect(m).toMatch(/^\d{13}$/);
    expect((await json<{ org: unknown }>("omar", "state.json")).org).toMatchObject({ domain: D, hint: `o···@${D}`, open: Number(m) });
    // F-O01: the marker of the account, with the same end time and no code.
    expect(await fs.readFile(accountMarker("omar"), "utf8")).toBe(m);
  });

  it("F-O01/ORG-207, another conversation of the same person takes the line of digits too (the code waits for the account); another person's does not. ORG-210, digits not typed by the person use no try", async () => {
    const code = await codeOf(`omar@${D}`);
    const wrong = code === "1111 1111" ? "2222 2222" : "1111 1111";
    // sara's session: no code waits for sara.
    expect(await bare(sara, code)).toEqual({ handled: false, say: "" });
    // A second conversation of omar: the line is taken there too, and never given to the model (here a wrong number).
    const second = await session("omar", "docs");
    expect(await bare(second, wrong)).toEqual({ handled: true, say: "peerlink took this line as the code from the mail, and it is not the code. 4 tries are left. For your agent, write the number in a sentence." });
    // The agent "types" the digits (a tool call), also the right ones: refused, and no try is used.
    expect(await agent(omar, code)).toBe(NOT_TYPED);
    expect(await agent(omar, `peerlink ${code}`)).toContain("the agent does not handle your address or its code");
    // A turn that another person's text started: never.
    await omar.peerTurn("sara");
    expect(await agent(omar, code)).toMatch(/the agent does not handle|works only in a turn the user started/);
    await omar.signal({ event: "Stop" });
    expect((await json<{ org?: { open?: number } }>("omar", "state.json")).org?.open).toBeGreaterThan(Date.now());
    await second.close();
  });

  it("ORG-209, a number for the agent in these minutes is taken as a code, and the answer says so. ORG-205, the next typed line is the code", async () => {
    const code = await codeOf(`omar@${D}`);
    const wrong = code === "1111 1111" ? "2222 2222" : "1111 1111";
    expect(await bare(omar, wrong)).toEqual({ handled: true, say: "peerlink took this line as the code from the mail, and it is not the code. 3 tries are left. For your agent, write the number in a sentence." });
    // (3 tries: one went in the other conversation; the agent's own tries before used none.) The markers stay: the next
    // line can be the right one.
    expect(existsSync(marker("omar", omar.conv))).toBe(true);
    expect(existsSync(accountMarker("omar"))).toBe(true);
    expect(await bare(omar, ` ${code.replace(" ", "-")} `)).toEqual({ handled: true, say: FIRST("omar") });
    // The markers are gone, and a line of digits goes to the model again.
    expect(existsSync(marker("omar", omar.conv))).toBe(false);
    expect(existsSync(accountMarker("omar"))).toBe(false);
    expect(await bare(omar, code)).toEqual({ handled: false, say: "" });
    // ORG-201: the same code a second time (the first answer was lost) gives the same good answer; nothing happens twice.
    expect((await typed(omar, code)).say).toBe(FIRST("omar"));
    expect((await json<{ org: unknown }>("omar", "state.json")).org).toEqual({ domain: D, hint: `o···@${D}`, since: expect.any(Number) });
  });

  it("ORG-118, no file has the address or the code: only the domain and the masked form stay on this computer", async () => {
    const all = await onDisk("omar");
    const code = (await codeOf(`omar@${D}`)).replace(" ", "");
    expect(all).not.toContain(`omar@${D}`);
    expect(all).not.toContain(code);
    expect(all).not.toContain(`${code.slice(0, 4)} ${code.slice(4)}`);
    expect(all).toContain(`o···@${D}`);
  });

  it("ORG-199, the later way: peerlink <8 digits> joins too. ORG-006, the result names who sees the username", async () => {
    expect((await typed(sara, `org sara@${D}`)).say).toContain("To join: type the 8 digits here, as your next line");
    expect((await typed(sara, await codeOf(`sara@${D}`))).say).toBe(`✓ You are in the org ${D}\n\n  omar sees your username now.\n  omar reaches no session of yours until you share one.\n  To leave the org: peerlink org leave`);
    expect(existsSync(marker("sara", sara.conv))).toBe(false);
    const third = await join(ali, `ali@${D}`);
    expect(third).toMatch(new RegExp(`^✓ You are in the org ${D.replace(".", "\\.")}\\n\\n  (?:omar and sara|sara and omar) see your username now\\.\\n  They reach no session of yours until you share one\\.\\n  To leave the org: peerlink org leave$`));
  });

  it("F-O01, the code of `peerlink email` waits for the account too: its 8 digits alone in a session are the code, never the model's", async () => {
    // (Another domain: lina is the person outside the org, and her files must hold nothing of it.)
    const address = "lina.mail@mail.example";
    expect((await typed(lina, `email ${address}`)).say).toContain("a mail with a code is on its way");
    expect(existsSync(accountMarker("lina"))).toBe(true);
    const r = await bare(lina, await codeOf(address));
    expect(r).toEqual({ handled: true, say: "Your email l···@mail.example is checked. A later version uses it to open your username on another computer." });
    expect(existsSync(accountMarker("lina"))).toBe(false);
  });

  it("ORG-016, one org for one account: the same address again, and an address of another domain", async () => {
    expect((await typed(omar, `org omar@${D}`)).say).toBe(`You are in the org ${D} already.`);
    expect((await typed(omar, "org omar@other.example")).say).toBe(`You are in the org ${D}. To change, leave it first: peerlink org leave`);
    expect(await mails("omar@other.example")).toEqual([]);
  });
});

describe("the list, and a colleague as a contact", () => {
  it("ORG-050, the list: the usernames in one group with their marks, and one next step. ORG-063, the status row", async () => {
    expect((await typed(omar, "org")).say).toBe(`${D}   you and 2 others\n\n  In your org:\n    ali-k\n    sara\n\n  To share this session with one: peerlink share with ali-k`);
    expect((await typed(omar, "org all")).say).toContain("    ali-k\n    sara");
    expect((await typed(omar, "peerlink status all")).say).toMatch(new RegExp(`\\n  Org: +${D.replace(".", "\\.")}, you and 2 others\\n`));
    // ORG-058, the list is never written: no file of omar has a colleague's name or code.
    const all = await onDisk("omar");
    expect(all).not.toMatch(/ali-k|"sara"/);
  });

  it("ORG-057, a stranger's name: an individual gets the answer that it always got, also for a name that is in some org", async () => {
    expect((await typed(lina, "share with ali-k")).say).toBe("ali-k is not a contact yet. To connect with a person: peerlink invite");
    // (peer-commands-2: a name before the colon that names nobody gets the rows of who can get it, and this line.)
    expect((await typed(lina, "message sara: hi")).say).toBe('✗ Not sent\n\n  No contact is named "sara".\n  To connect with a person: peerlink invite');
    expect((await typed(lina, "ask omar for access")).say).toBe("omar is not a contact yet. To connect with a person: peerlink invite");
    expect((await typed(lina, "org")).say).toBe(INDIVIDUAL);
    expect(await contacts("lina")).toEqual([]);
  });

  it("the bare share list: the colleagues of my org come after the contacts, marked, Ask first only; nothing is saved", async () => {
    const r = (await typed(omar, "share")) as { choose?: { options: Array<{ label: string; then: string }> } };
    expect(r.choose?.options).toEqual([
      { label: "ali-k (colleague, Ask first)", then: "share ali-k" },
      { label: "sara (colleague, Ask first)", then: "share sara" },
      { label: "A chat app (Claude, ChatGPT)", then: "mcp start" },
      { label: "A service (GitHub, Stripe, a script)", then: "webhook start" },
    ]);
    expect(await contacts("omar")).toEqual([]);
    // An individual's list has no colleague.
    const l = (await typed(lina, "share")) as { choose?: { options: Array<{ label: string }> } };
    expect((l.choose?.options ?? []).map((o) => o.label).filter((x) => /colleague/.test(x))).toEqual([]);
  });

  it("ORG-072, share with a colleague: my own line makes the colleague a contact on my side, with Ask first and no three-row question. ORG-071, nothing is written on the other side", async () => {
    expect(await contacts("omar")).toEqual([]);
    // The agent by itself only gets the question (nothing is saved, nothing is shared).
    expect(await agent(omar, "share with ali-k")).toMatch(/Share this session \("shop"\) with ali-k\? Each message waits for your yes\./);
    await omar.signal({ event: "Stop" });
    expect(await contacts("omar")).toEqual([]);
    expect((await typed(omar, "share with ali-k")).say).toBe("✓ ali-k can write to this session\n\n  Ask first: each message waits for your yes.\n  To stop it: peerlink unshare ali-k");
    expect(await contacts("omar")).toMatchObject([{ name: "ali-k", verified: "unverified", org: D }]);
    expect(await contacts("ali")).toEqual([]);
  });

  it("ORG-073, the notice line: ali reads one line with the username and the domain; it starts no turn of ali's model", async () => {
    const line = await barNotice(homes.ali!, /shares a session with you/);
    expect(line).toBe(`omar (${D}) shares a session with you. To write to it: peerlink message omar: <text>`);
    expect(ali.events).toEqual([]);
    // Still no contact on ali's side: a notice saves nothing.
    expect(await contacts("ali")).toEqual([]);
  });

  it("ORG-077, no strong row with unchecked keys: the server gave the keys, and one link checks them", async () => {
    const no = "✗ Not changed\n\n  The server gave ali-k's keys, and nobody checked them yet.\n  Send ali-k one link, then choose the row again.\n  To make the link: peerlink invite";
    expect((await typed(omar, "share with ali-k always allow")).say).toBe(no);
    expect((await typed(omar, "share with ali-k it's me")).say).toBe(no);
  });

  it("ORG-074, the other side adds by its own line: ali's message makes omar a contact on ali's side and goes to the session that omar shared", async () => {
    const r = await typed(ali, "message omar: hi from ali");
    expect(r.say).toMatch(/omar|sent|delivered|waits/i);
    expect(r.say).not.toMatch(/not a contact|shares no session/);
    expect(await contacts("ali")).toMatchObject([{ name: "omar", verified: "unverified", org: D }]);
    // omar's session is shared with "Ask first": the message waits for omar's yes (the model gets no text of it).
    const ev = await omar.waitEvent((e) => e.meta.kind === "peer", 10_000);
    expect(ev.content).not.toContain("hi from ali");
    // omar reads it and says no (his own typed line).
    await omar.signal({ event: "Stop" });
    expect((await typed(omar, "no")).handled).toBe(true);
  });

  it("ORG-075, ask a colleague: the request line has the domain from sara's own list, and her allow makes omar her contact with Ask first", async () => {
    expect((await typed(omar, "ask sara for access")).say).toBe("✓ sara is asked\n\n  sara sees it when a session of sara is online.");
    const state = async () => (await json<{ requests_in?: Array<{ name: string; state: string }> }>("sara", "state.json")).requests_in ?? [];
    for (let i = 0; i < 80 && !(await state()).length; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await state()).toMatchObject([{ name: "omar", state: "pending" }]);
    expect(await contacts("sara")).toEqual([]);
    expect((await typed(sara, "allow omar")).say).toBe("✓ omar can write to this session\n\n  Ask first: each message waits for your yes.\n  To stop it: peerlink unshare omar");
    expect(await contacts("sara")).toMatchObject([{ name: "omar", verified: "unverified", org: D }]);
  });
});

describe("an org member invites a person from outside", () => {
  it("ORG-220, an invite of an org member: omar and lina are contacts, and lina sees nothing of an org. ORG-231, no mark without both checks", async () => {
    const made = (await typed(omar, "invite")).say;
    expect(made).toMatch(/^Send this line to one person/);
    // ORG-221: the line and the link hold nothing of the org.
    expect(made).not.toMatch(new RegExp(`org|${D}|colleague|sara|ali-k`, "i"));
    const link = /https:\/\/\S+/.exec(made)![0];
    const got = (await typed(lina, `accept ${link}`)).say;
    expect(got).toBe("✓ Connected with omar\n\n  No session is shared yet. Each of you shares their own.\n  To let omar write to this one: peerlink share omar");
    const hers = await contacts("lina");
    expect(hers).toMatchObject([{ name: "omar", verified: "invite" }]);
    expect(hers[0]).not.toHaveProperty("org");
    for (let i = 0; i < 80 && !(await contacts("omar")).some((c) => c.name === "lina"); i++) await new Promise((r) => setTimeout(r, 100));
    const his = (await contacts("omar")).find((c) => c.name === "lina")!;
    expect(his).toMatchObject({ verified: "invite" });
    expect(his).not.toHaveProperty("org");
  });

  it("ORG-225/ORG-222: the link put nobody into the org; lina's own public address makes no org; she stays omar's contact", async () => {
    expect((await typed(lina, "org")).say).toBe(INDIVIDUAL);
    expect((await typed(lina, "org lina@gmail.com")).say).toContain("✗ No org for gmail.com");
    expect((await typed(lina, "org all")).say).toBe(INDIVIDUAL);
    expect(await contacts("lina")).toMatchObject([{ name: "omar" }]);
  });

  it("ORG-233, nothing of the org on an outsider's screens: status, status all, sessions, the files on her computer. ORG-230, guessing names", async () => {
    for (const line of ["peerlink status", "peerlink status all", "sessions", "message", "requests"]) expect((await typed(lina, line)).say, line).not.toMatch(new RegExp(`\\borg\\b|${D}|colleague|ali-k|sara`, "i"));
    expect(await onDisk("lina")).not.toMatch(new RegExp(`${D}|ali-k|"org"`, "i"));
    for (const name of ["sara", "ali-k"]) expect((await typed(lina, `message ${name}: hi`)).say).toBe(`✗ Not sent\n\n  No contact is named "${name}".\n  To connect with a person: peerlink invite`);
  });

  it("ORG-234, an outside contact on a member's screens: lina is a contact with no mark, and she is not in the list", async () => {
    const list = (await typed(omar, "org")).say;
    expect(list).not.toContain("lina");
    expect(list).toMatch(/you and 2 others/);
    expect(list).toMatch(/\n {4}ali-k +contact\n/);
    // ORG-235: the other members find nothing of lina.
    expect((await typed(sara, "org")).say).not.toContain("lina");
    expect((await typed(sara, "message lina: hi")).say).toBe('✗ Not sent\n\n  No contact is named "lina".\n  To connect with a person: peerlink invite');
  });

  it("ORG-236, omar shares a session with lina and chooses a row: the three rows come, as for every contact with checked keys", async () => {
    const r = await typed(omar, "share with lina");
    expect(r.say).toMatch(/How can lina use "shop"\?/);
    expect((await typed(omar, "share with lina always allow")).say).toMatch(/^✓ lina is always allowed in this session/);
    expect((await typed(omar, "unshare lina")).say).toMatch(/lina cannot write to this session any more/);
  });

  it("ORG-237, the list is not readable in a turn from outside. ORG-011, the hard rule: org lines only in the person's own turn", async () => {
    await omar.peerTurn("lina");
    // (A turn that a message of an "Ask first" sender started does nothing at all; a turn of a stronger sender gets the
    // one sentence. In both, no name of a colleague and no domain is in the answer.)
    for (const line of ["org", "org all", "status all"]) {
      const said = await agent(omar, line);
      expect(said, line).toMatch(/Your org is not shown here|peerlink does nothing in this turn|not shown here/);
      expect(said, line).not.toMatch(new RegExp(`${D}|sara|ali-k`));
    }
    for (const line of ["org leave", `org omar@${D}`, "share with sara", "org prove"]) expect(await agent(omar, line), line).toMatch(/works only in a turn the user started|the agent does not handle your address|peerlink does nothing in this turn|not shown here/);
    await omar.signal({ event: "Stop" });
    expect((await typed(omar, "org")).say).toMatch(/you and 2 others/);
  });

  it("ORG-078/ORG-082, a link checks a colleague: the keys are checked, the mark stays, and the three rows are open", async () => {
    const made = (await typed(omar, "invite ali-k")).say;
    expect(made).toMatch(/^Send this line to ali-k/);
    const link = /https:\/\/\S+/.exec(made)![0];
    expect((await typed(ali, `accept ${link}`)).say).toMatch(/Connected with omar/);
    for (let i = 0; i < 80 && (await contacts("omar")).find((c) => c.name === "ali-k")?.verified !== "invite"; i++) await new Promise((r) => setTimeout(r, 100));
    expect((await contacts("omar")).find((c) => c.name === "ali-k")).toMatchObject({ verified: "invite", org: D });
    expect((await contacts("ali")).find((c) => c.name === "omar")).toMatchObject({ verified: "invite", org: D });
    expect((await typed(omar, "share with ali-k always allow")).say).toMatch(/^✓ ali-k is always allowed in this session/);
  });
});

describe("leaving", () => {
  it("ORG-090, leave: at once, with no question. ORG-097, after a leave the contact stays, the mark goes, and no share changes", async () => {
    expect((await typed(ali, "org leave")).say).toBe(`✓ You left the org ${D}\n\n  Your username is off its list now. Your contacts and your shares stay as they are.`);
    expect((await json<{ org?: unknown }>("ali", "state.json")).org).toBeUndefined();
    expect((await typed(ali, "org")).say).toBe(INDIVIDUAL);
    expect((await typed(ali, "org leave")).say).toBe("You are in no org, so nothing was changed.");
    // omar's next look: ali is off the list; the contact stays without the mark; the share is as it was.
    const list = (await typed(omar, "org")).say;
    expect(list).toMatch(/you and 1 other\n/);
    expect(list).not.toContain("ali-k");
    const c = (await contacts("omar")).find((x) => x.name === "ali-k")!;
    expect(c).toMatchObject({ verified: "invite" });
    expect(c).not.toHaveProperty("org");
    expect((await typed(omar, "peerlink status")).say).toMatch(/ali-k/);
    // ali's own contact omar lost the mark too (ali has no list any more).
    expect((await contacts("ali")).find((x) => x.name === "omar")).not.toHaveProperty("org");
  });

  it("ORG-092, leave: own words yes, outside no. The agent leaves in the person's own turn; a turn from outside cannot", async () => {
    await sara.peerTurn("omar");
    expect(await agent(sara, "org leave")).toMatch(/works only in a turn the user started/);
    await sara.signal({ event: "Stop" });
    expect((await typed(sara, "org")).say).toMatch(new RegExp(`^${D.replace(".", "\\.")} `));
    await sara.userSays("leave my org");
    expect(await agent(sara, "org leave")).toBe(`✓ You left the org ${D} Your username is off its list now. Your contacts and your shares stay as they are.`);
    await sara.signal({ event: "Stop" });
  });

  it("ORG-100, back in: the same line as the first time, with a new mail", async () => {
    const before = (await mails(`sara@${D}`)).length;
    expect(await join(sara, `sara@${D}`)).toMatch(new RegExp(`^✓ You are in the org ${D.replace(".", "\\.")}\\n\\n  omar sees your username now\\.`));
    expect((await mails(`sara@${D}`)).length).toBe(before + 1);
  });
});

describe("more people: another org, the same org later, a block by a list name", () => {
  const O = "other.example";
  const hasMark = async (who: string, name: string) => (await contacts(who)).find((c) => c.name === name)?.org;

  it("ORG-223, invited, another org: contacts with no mark on either side, and neither sees the other's org", async () => {
    expect(await join(lina, `lina@${O}`)).toContain(`You are in the org ${O}`);
    expect((await typed(lina, "org")).say).toBe(`${O}   only you yet\n\n  A colleague who joins sees your username, and you see theirs.\n  You stay in this org until you leave it or delete the account.\n  To leave the org: peerlink org leave`);
    expect((await typed(omar, "org")).say).not.toMatch(/lina|other\.example/);
    expect(await hasMark("lina", "omar")).toBeUndefined();
    expect(await hasMark("omar", "lina")).toBeUndefined();
    expect((await typed(lina, "peerlink status all")).say).not.toContain(D);
    expect((await typed(omar, "peerlink status all")).say).not.toContain(O);
    // A colleague of omar is still a stranger for lina.
    // (peer-commands-2: a name before the colon that names nobody gets the rows of who can get it, and this line.)
    expect((await typed(lina, "message sara: hi")).say).toBe('✗ Not sent\n\n  No contact is named "sara".\n  To connect with a person: peerlink invite');
  });

  it("ORG-224, invited, then a colleague: lina enters the list only by her own check; then both have the mark, and the keys stay checked by the link", async () => {
    expect((await typed(lina, "org leave")).say).toContain(`You left the org ${O}`);
    expect(await join(lina, `lina@${D}`)).toContain(`You are in the org ${D}`);
    // Each side sets the mark at its own next look at its own list (by the code in it).
    expect((await typed(lina, "org")).say).toMatch(/\n {4}omar +contact\n/);
    expect((await typed(omar, "org")).say).toMatch(/\n {4}lina +contact\n/);
    expect((await contacts("lina")).find((c) => c.name === "omar")).toMatchObject({ verified: "invite", org: D });
    expect((await contacts("omar")).find((c) => c.name === "lina")).toMatchObject({ verified: "invite", org: D });
    // The three rows are open: her keys were checked by the link.
    expect((await typed(omar, "share with lina always allow")).say).toMatch(/^✓ lina is always allowed in this session/);
    expect((await typed(omar, "unshare lina")).say).toMatch(/lina cannot write to this session any more/);
  });

  it("ORG-085, block by a list name, before the colleague ever wrote: a colleague who is no contact is blocked by its code", async () => {
    // sara has lina in her list and not as a contact. She blocks the name.
    expect((await contacts("sara")).some((c) => c.name === "lina")).toBe(false);
    const blocked = (await typed(sara, "block lina")).say;
    expect(blocked).not.toMatch(/No contact is named|not a contact/);
  });

  it("ORG-138, own words: the person asks the agent to share with a list name, and the share runs with Ask first", async () => {
    // lina never named sara: sara is a name of her list, and no contact.
    expect((await contacts("lina")).some((c) => c.name === "sara")).toBe(false);
    await lina.userSays("share this session with sara");
    expect(await agent(lina, "share with sara")).toBe("✓ sara can write to this session Ask first: each message waits for your yes. To stop it: peerlink unshare sara");
    await lina.signal({ event: "Stop" });
    expect((await contacts("lina")).find((c) => c.name === "sara")).toMatchObject({ verified: "unverified", org: D });
    // sara blocked lina: she reads no notice line, and lina's answer above was the same as with no block.
    await new Promise((r) => setTimeout(r, 800));
    expect(await barNotice(homes.sara!, /lina \(/, 300).catch(() => null)).toBeNull();
    expect(await contacts("sara").then((l) => l.filter((c) => c.name === "lina" && !("blocked" in c)))).toEqual([]);
  });

  it("ORG-086, remove: the contact goes on this side; the colleague stays in the list", async () => {
    expect((await typed(lina, "remove sara")).say).toMatch(/sara is not a contact any more/);
    expect((await typed(lina, "org")).say).toMatch(/\n {4}sara\n/);
    expect((await contacts("lina")).some((c) => c.name === "sara")).toBe(false);
  });

  it("ORG-226, the inviter leaves: nothing changes between omar and lina but the mark", async () => {
    expect((await typed(omar, "org leave")).say).toContain(`You left the org ${D}`);
    const his = (await contacts("omar")).find((c) => c.name === "lina")!;
    expect(his).toMatchObject({ verified: "invite" });
    expect(his).not.toHaveProperty("org");
    // lina's side at her next look: omar is off the list, the contact stays, the mark goes.
    expect((await typed(lina, "org")).say).not.toMatch(/\n {4}omar\b/);
    const hers = (await contacts("lina")).find((c) => c.name === "omar")!;
    expect(hers).toMatchObject({ verified: "invite" });
    expect(hers).not.toHaveProperty("org");
  });
});

describe("the real program in a terminal", () => {
  // (Setup adds the short name "peer" in its own bin folder, which is first on PATH here: a line to type in a terminal is
  // "peer <words>" then, root.mjs shownInTerminal.)
  const envFor = async (name: string): Promise<Record<string, string>> => {
    const d = await fs.mkdtemp(path.join(os.tmpdir(), `pl-term-${name}-`));
    homes[`term-${name}`] = d;
    const codex = path.join(d, "codex");
    await fs.writeFile(codex, `#!/bin/sh\n[ "$1" = "--version" ] && { echo "codex-cli ${MIN_CODEX}"; exit 0; }\nexit 1\n`, { mode: 0o755 });
    return {
      PEERLINK_HOME: path.join(d, ".peerlink"), PEERLINK_BIN_DIR: path.join(d, "bin"), PEERLINK_CLAUDE_BIN: path.join(d, "no-claude"), CLAUDE_CONFIG_DIR: path.join(d, "claude"),
      PEERLINK_CODEX_BIN: codex, CODEX_HOME: path.join(d, "codex-home"), XDG_CONFIG_HOME: path.join(d, "xdg"), XDG_DATA_HOME: path.join(d, "data"), PEERLINK_ZSH_DIRS: path.join(d, "zsh"), GEMINI_CLI_HOME: path.join(d, "gem"),
      PEERLINK_OPENCODE_BIN: path.join(d, "no-oc"), PEERLINK_DEFAULT_RELAY: relay.url, SHELL: "/bin/sh", PATH: `${path.join(d, "bin")}:${process.env.PATH}`,
    };
  };
  const SETUP_D = "setup.example";
  let env: Record<string, string>;

  it.skipIf(process.platform === "win32")("ORG-002/ORG-197, setup: one new line after the username; the address, then the open question; Enter means later, and setup ends as before", async () => {
    env = await envFor("setup");
    const r = await cli(["setup"], env, { tty: true, answers: ["nour", "yes", `nour@${SETUP_D}`, ""] });
    expect(r.code, r.out).toBe(0);
    const out = r.out;
    // The order of the page: the username, the one new line, the mail, the question for the code.
    const at = (t: string) => out.indexOf(t);
    expect(at("Take \"nour\" for ever? (yes or no)")).toBeGreaterThan(0);
    expect(at("Work mail address, to see your colleagues (Enter: skip):")).toBeGreaterThan(at("Take \"nour\" for ever?"));
    expect(at(`A mail with a code is on its way to n···@${SETUP_D}. It can take a minute. Look in spam too.`)).toBeGreaterThan(at("(Enter: skip):"));
    expect(at("Code from the mail (Enter: later):")).toBeGreaterThan(at("A mail with a code is on its way"));
    expect(at("You can finish in the next 15 minutes: peer <the 8 digits>")).toBeGreaterThan(at("(Enter: later):"));
    // Setup itself is complete, and the account is an individual until the code is used.
    expect(at("✓ Ready, nour")).toBeGreaterThan(at("You can finish in the next 15 minutes"));
    expect((await mails(`nour@${SETUP_D}`)).length).toBe(1);
  }, 90_000);

  it.skipIf(process.platform === "win32")("ORG-199, the later way in a terminal joins; ORG-003, a second setup does not ask again; ORG-135, every org line works with no agent", async () => {
    const code = await codeOf(`nour@${SETUP_D}`);
    const joined = await cli(code.split(" "), env, { tty: true });
    expect(joined.out).toContain(`You are in the org ${SETUP_D}`);
    expect(joined.out).toContain("You are the first one here. A colleague who joins sees your username: nour");
    const again = await cli(["setup"], env, { tty: true, answers: [] });
    expect(again.out).not.toContain("Work mail address");
    expect(again.out).toContain("Ready, nour");
    const list = await cli(["org"], env, { tty: true });
    expect(list.out).toContain(`${SETUP_D} only you yet`);
    // No address and no code are in a file of this computer.
    const state = await fs.readFile(path.join(env.PEERLINK_HOME!, "state.json"), "utf8");
    expect(state).toContain(`n···@${SETUP_D}`);
    expect(state).not.toContain(`nour@${SETUP_D}`);
    expect(state).not.toContain(code.replace(" ", ""));
    // ORG-094: the question of `uninstall --local` names the line for this account.
    const local = await cli(["uninstall", "--local"], env, { tty: true, answers: [] });
    expect(local.out).toContain("This account stays in the list of your org. To take it off, type with another account of the same mail address: peer org leave nour");
    const left = await cli(["org", "leave"], env, { tty: true });
    expect(left.out).toContain(`You left the org ${SETUP_D}`);
    expect((await cli(["org", "leave"], env, { tty: true })).out).toContain("You are in no org");
  }, 90_000);

  it.skipIf(process.platform === "win32")("ORG-190, `peerlink org` in a terminal asks the two questions; a public domain at the first one, then Enter: Individual. ORG-202: from a script nothing is asked and nothing is sent", async () => {
    const r = await cli(["org"], env, { tty: true, answers: ["nour@gmail.com", ""] });
    expect(r.out).toContain("With a work mail address you see the usernames of your colleagues, and they see yours.");
    expect(r.out).toContain("No org for gmail.com");
    expect(r.out.split("Work mail address, to see your colleagues (Enter: skip):").length - 1).toBe(2);
    // With the address in the line: only the question for the code.
    const one = await cli(["org", `nour2@${SETUP_D}`], env, { tty: true, answers: [""] });
    expect(one.out).not.toContain("(Enter: skip):");
    expect(one.out).toContain(`A mail with a code is on its way to n···@${SETUP_D}.`);
    expect(one.out).toContain("You can finish in the next 15 minutes: peer <the 8 digits>");
    // A script, a pipe, an agent's shell: an address needs a person. The line is said without the address.
    const before = (await mails(`nour3@${SETUP_D}`)).length;
    const script = await cli(["org", `nour3@${SETUP_D}`], env);
    expect(script.code).toBe(2);
    expect(script.out).toContain("type: peerlink org <your work mail address>");
    expect(script.out).not.toContain("nour3@");
    expect((await mails(`nour3@${SETUP_D}`)).length).toBe(before);
    // Reading the own state is fine from a script.
    expect((await cli(["org"], env)).out).toContain("You use peerlink as an individual");
  }, 90_000);

  it.skipIf(process.platform === "win32")("F-O01/ORG-207: the address was typed in a terminal (Enter: later); the 8 digits alone in a Claude Code session are the code, and the model gets neither", async () => {
    // (The test before asked a code for nour2 and pressed Enter: the code waits for this account.)
    const until = Number(await fs.readFile(path.join(env.PEERLINK_HOME!, "run", "code-open"), "utf8"));
    expect(until).toBeGreaterThan(Date.now());
    const s = await startPeer(env.PEERLINK_HOME!, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0" });
    peers.push(s);
    // No conversation of this person asked: the account's marker is enough.
    expect(existsSync(path.join(env.PEERLINK_HOME!, "run", `code-${s.conv}`))).toBe(false);
    const r = await bare(s, await codeOf(`nour2@${SETUP_D}`));
    expect(r.handled).toBe(true);
    expect(r.say).toContain(`✓ You are in the org ${SETUP_D}`);
    expect(existsSync(path.join(env.PEERLINK_HOME!, "run", "code-open"))).toBe(false);
    expect(await bare(s, "4821 7730")).toEqual({ handled: false, say: "" });
  }, 60_000);

  it.skipIf(process.platform === "win32")("ORG-193/194/196/198, the open code question in setup: not 8 digits, a wrong code, new before a minute, then Ctrl+C: later, and setup ends", async () => {
    const e = await envFor("question");
    const r = await cli(["setup"], e, { tty: true, answers: ["kira", "yes", `kira@${SETUP_D}`, "my code", "1111 1111", "new", "\x03"] });
    expect(r.code, r.out).toBe(0);
    const out = r.out;
    const at = (t: string, from = 0) => out.indexOf(t, from);
    const q = at("Code from the mail (Enter: later):");
    expect(q).toBeGreaterThan(0);
    // Not 8 digits: no try, the question again.
    const notCode = at("A code has 8 digits.", q);
    expect(notCode).toBeGreaterThan(q);
    // A wrong code (if 1111 1111 is not the code by chance): 4 tries are left, the question again.
    const code = await codeOf(`kira@${SETUP_D}`);
    if (code !== "1111 1111") expect(at("This is not the code from the newest mail. 4 tries are left.", notCode)).toBeGreaterThan(notCode);
    // new, less than a minute after the mail: the wait, and the question again.
    expect(out).toMatch(/A code was sent less than a minute ago\. Look in your mail, or type new again in \d+ seconds\./);
    // Ctrl+C at the question (not a word: "A code has 8 digits." came one time only): later. Nothing is half done, and
    // setup ends as before.
    expect(out.split("A code has 8 digits.").length - 1).toBe(1);
    const later = at("You can finish in the next 15 minutes: peer <the 8 digits>");
    expect(later).toBeGreaterThan(at("less than a minute ago"));
    expect(at("✓ Ready, kira")).toBeGreaterThan(later);
    expect((await mails(`kira@${SETUP_D}`)).length).toBe(1);
    // The code waits for the account: the later way in a terminal joins.
    const joined = await cli(code.split(" "), e, { tty: true });
    expect(joined.out).toContain(`You are in the org ${SETUP_D}`);
  }, 90_000);
});

describe("the operator's commands, at a real relay", () => {
  it.skipIf(process.platform === "win32")("close, open, remove, reset and sweep: the operator's code only; one clear line each", async () => {
    // The operator's account first (its code is the relay's OPERATOR_CODE), then a relay of its own with mail.
    const opHome = await newHome("operator");
    homes.operator = opHome;
    const made = execFileSync(process.execPath, [CLI, "init", "--name", "operator"], { env: { ...process.env, PEERLINK_HOME: opHome }, encoding: "utf8" });
    const opCode = /code:\s+(pl-\S+)/.exec(made)![1]!;
    const own = await startRelay({ usernames: true, mail: true, operator: opCode });
    try {
      execFileSync(process.execPath, [CLI, "init", "--relay", own.url], { env: { ...process.env, PEERLINK_HOME: opHome }, encoding: "utf8" });
      const run = (home: string, ...words: string[]) => {
        const r = spawnSync(process.execPath, [CLI, "operator", "org", ...words], { env: { ...process.env, PEERLINK_HOME: home }, encoding: "utf8" });
        return { code: r.status, out: (r.stdout + r.stderr).trim() };
      };
      // A member at a domain of this relay.
      const d = "opcorp.example";
      const mh = await newHome("opmember");
      homes.opmember = mh;
      initIdentity(mh, own.url, "zaid");
      const m = await startPeer(mh, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0" });
      peers.push(m);
      expect((await typed(m, "username zaid yes")).say).toContain("You are zaid, for ever");
      expect((await typed(m, `org zaid@${d}`)).say).toContain("Look in your mail for a code");
      const code = /^Your code: (\d{4} \d{4})$/m.exec(((await (await fetch(`${own.url}/__test/?to=${encodeURIComponent(`zaid@${d}`)}`)).json()) as Array<{ text: string }>).at(-1)!.text)![1]!;
      expect((await bare(m, code)).say).toContain(`You are in the org ${d}`);
      // Somebody who is not the operator: refused, and nothing changed.
      expect(run(mh, "close", d)).toEqual({ code: 1, out: "Only the operator of this peerlink server can do this (the code of OPERATOR_CODE)." });
      expect(run(opHome, "close", d)).toEqual({ code: 0, out: `The org ${d} is paused: its list is hidden, and nobody can join. Its 1 rows stay.` });
      expect((await typed(m, "org")).say).toContain(`The org ${d} is paused`);
      expect(run(opHome, "close", d).out).toBe(`The org ${d} was paused already, or it has no members.`);
      expect(run(opHome, "open", d)).toEqual({ code: 0, out: `The org ${d} is open again, with its 1 members.` });
      expect(run(opHome, "remove", d, "nobody-here")).toEqual({ code: 0, out: `nobody-here is not in the list of ${d}, so nothing was changed.` });
      expect(run(opHome, "remove", d, "zaid")).toEqual({ code: 0, out: `zaid is off the list of ${d}.` });
      expect((await typed(m, "org")).say).toBe(INDIVIDUAL);
      expect(run(opHome, "reset", d)).toEqual({ code: 0, out: `The org ${d} is empty and open. 0 members were removed.` });
      expect(run(opHome, "sweep")).toEqual({ code: 0, out: "Checked 0 members. Removed 0 whose account does not exist any more." });
      expect(run(opHome, "close").out).toBe("Type the mail domain: peerlink operator org close <domain>");
    } finally {
      await own.dispose();
    }
  }, 120_000);
});
