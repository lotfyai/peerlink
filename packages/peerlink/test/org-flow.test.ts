// Individual and Org, from the first line to a shared session (cases ORG-*): real helpers against a real local relay.
// The relay's mail company and DNS live in its own memory (packages/relay/test/with-mail.ts): no real mail is ever sent.
// Names: omar, sara, ali are colleagues at corp.example; lina is a person outside.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { barNotice, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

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
  });

  it("ORG-207, another session asked: the digits alone are not taken where no code was asked; ORG-210, digits not typed by the person use no try", async () => {
    const code = await codeOf(`omar@${D}`);
    // sara's session, and a second session of omar: neither waits for a code.
    expect(await bare(sara, code)).toEqual({ handled: false, say: "" });
    const second = await session("omar", "docs");
    expect(await bare(second, code)).toEqual({ handled: false, say: "" });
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
    expect(await bare(omar, wrong)).toEqual({ handled: true, say: "peerlink took this line as the code from the mail, and it is not the code. 4 tries are left. For your agent, write the number in a sentence." });
    // (4 tries: the agent's own tries before used none.) The marker stays: the next line can be the right one.
    expect(existsSync(marker("omar", omar.conv))).toBe(true);
    expect(await bare(omar, ` ${code.replace(" ", "-")} `)).toEqual({ handled: true, say: FIRST("omar") });
    // The marker is gone, and a line of digits goes to the model again.
    expect(existsSync(marker("omar", omar.conv))).toBe(false);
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
    expect((await typed(lina, "message sara: hi")).say).toBe("sara is not a contact yet. To connect with a person: peerlink invite");
    expect((await typed(lina, "ask omar for access")).say).toBe("omar is not a contact yet. To connect with a person: peerlink invite");
    expect((await typed(lina, "org")).say).toBe(INDIVIDUAL);
    expect(await contacts("lina")).toEqual([]);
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
    expect(got).toBe("✓ Connected with omar\n\n  No session is shared yet. Each of you shares their own.\n  To let omar write to this one: peerlink share with omar");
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
    for (const name of ["sara", "ali-k"]) expect((await typed(lina, `message ${name}: hi`)).say).toBe(`${name} is not a contact yet. To connect with a person: peerlink invite`);
  });

  it("ORG-234, an outside contact on a member's screens: lina is a contact with no mark, and she is not in the list", async () => {
    const list = (await typed(omar, "org")).say;
    expect(list).not.toContain("lina");
    expect(list).toMatch(/you and 2 others/);
    expect(list).toMatch(/\n {4}ali-k +contact\n/);
    // ORG-235: the other members find nothing of lina.
    expect((await typed(sara, "org")).say).not.toContain("lina");
    expect((await typed(sara, "message lina: hi")).say).toBe("lina is not a contact yet. To connect with a person: peerlink invite");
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
