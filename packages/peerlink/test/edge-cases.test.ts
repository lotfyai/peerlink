// Edge cases of sessions, invites, contacts and sharing, in this process: real state files in a temporary
// folder, and a fake server connection (no relay, no agent).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalProblem } from "../src/fsutil.ts";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { inviteCheck, keyFingerprint, keysFromB64, toB64, toB64url, ulid, utf8 } from "@peerlink/protocol";
import { deriveKey, randomBuf, secretSeal, sodiumReady } from "@peerlink/protocol/sodium";
import { INVITE_BASE } from "../src/app.ts";
import { runCommand } from "../src/command.ts";
import { allEndpoints, endpointForDir, nameEndpoint, updateEndpoint, type Endpoint } from "../src/endpoints.ts";
import { loadOrCreateIdentity, type Identity } from "../src/identity.ts";
import { RelayCallError } from "../src/relay-client.ts";
import { SessionApp, hooksOff } from "../src/session-app.ts";
import { stableSessionName } from "../src/session-name.ts";
import { REQUEST_NOTE, addReachable, loadContacts, loadState, updateContacts, updateState, type StateFile } from "../src/store.ts";
import { SETUP_LINE } from "../src/version.ts";

const RELAY = "https://relay.test";
const DAY = 24 * 3_600_000;
const tmp: string[] = [];
const savedEnv = { home: process.env.PEERLINK_HOME };
let home = "";
let me: Identity;
let ops: Array<[string, Record<string, unknown>]> = [];
/** Answers of the fake server, by operation (the default answer is {}). */
let answers: Record<string, (a: Record<string, unknown>) => unknown> = {};
let online = true;

async function newIdentity(name: string): Promise<Identity> {
  const h = await fs.mkdtemp(path.join(os.tmpdir(), "pl-edge-"));
  tmp.push(h);
  process.env.PEERLINK_HOME = h;
  const id = (await loadOrCreateIdentity({ relay: RELAY, displayName: name })).identity;
  process.env.PEERLINK_HOME = home;
  return id;
}

/** A helper with a fake server connection. `session`: an endpoint id, or "terminal". */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function appFor(session: string, bridge = false): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const a: any = new SessionApp({ session, notify: async () => {}, log: () => {}, bridge });
  a.identity = me;
  a.session = session;
  a.connectedAs = session;
  a.sessionLabel = session;
  a.conn = {
    get state() {
      return online ? "online" : "offline";
    },
    lastError: null,
    ack: () => {},
    sendFrame: () => online,
    waitOnline: async () => {
      if (!online) throw new RelayCallError(0, "offline", "no connection");
    },
    stop: async () => {},
    request: async (op: string, args: Record<string, unknown>) => {
      if (!online) throw new RelayCallError(0, "offline", "no connection");
      ops.push([op, args]);
      const answer = answers[op];
      if (answer) return answer(args);
      if (op === "create_invite") return { token: args.token, expires: Date.now() + DAY };
      if (op === "send") return { status: "delivered", id: (args.env as { id: string }).id, session: (args.env as { session: string }).session };
      return {};
    },
  };
  a.relayFor = () => ({ register: async () => ({ created: false }), postSigned: async () => ({}) });
  return a;
}

async function project(name: string): Promise<Endpoint> {
  const dir = path.join(home, "projects", name);
  await fs.mkdir(dir, { recursive: true });
  return endpointForDir(dir, null);
}

async function contact(name: string, extra: Record<string, unknown> = {}): Promise<Identity> {
  const id = await newIdentity(name);
  await updateContacts((l) => void l.push({ name, code: id.code, relay: RELAY, ...id.publicKeysB64, added_at: 1, verified: "invite", ...extra } as never));
  return id;
}

const say = async (app: unknown, words: string): Promise<string> => String((await runCommand(app as SessionApp, words, true)).say);
const sends = () => ops.filter(([op]) => op === "send").length;

beforeAll(async () => {
  await sodiumReady();
  // The real path: macOS names its temp folder through a link.
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pl-edge-home-")));
  tmp.push(home);
  process.env.PEERLINK_HOME = home;
  me = (await loadOrCreateIdentity({ relay: RELAY, displayName: "Me" })).identity;
});

beforeEach(async () => {
  for (const f of ["contacts.json", "state.json", "endpoints.json", "notify.log", "projects", "run"]) await fs.rm(path.join(home, f), { recursive: true, force: true });
  await updateState((s) => void (s.relays[RELAY] = { registered_at: 1 }));
  ops = [];
  answers = {};
  online = true;
});

afterAll(async () => {
  if (savedEnv.home === undefined) delete process.env.PEERLINK_HOME;
  else process.env.PEERLINK_HOME = savedEnv.home;
  for (const d of tmp) await fs.rm(d, { recursive: true, force: true });
});

describe("the session of a folder", () => {
  it("a moved or renamed folder keeps its session and shares; a new folder with the old name is a new, private session", async () => {
    const e = await project("app");
    await updateEndpoint(e.id, (x) => void x.shares.push("pl-AAAA-AAAA"));
    const shop = path.join(home, "projects", "shop");
    await fs.rename(e.dir, shop);
    const moved = await endpointForDir(shop, null);
    expect(moved).toMatchObject({ id: e.id, dir: shop, shares: ["pl-AAAA-AAAA"] });
    const fresh = await project("app");
    expect(fresh.id).not.toBe(e.id);
    expect(fresh.shares).toEqual([]);
    // Through a link: the same session. Another agent in the same folder: its own session.
    const link = path.join(home, "projects", "shop-link");
    await fs.symlink(shop, link);
    expect(await endpointForDir(link, null)).toMatchObject({ id: e.id, dir: shop });
    const codex = await endpointForDir(shop, "codex");
    expect(codex.id).not.toBe(e.id);
    expect(codex.shares).toEqual([]);
  });

  it("the root folder has a name; x-control can never be a session's name", async () => {
    expect((await endpointForDir("/", null)).name).toBe("session");
    const before = process.env.PEERLINK_NAME;
    process.env.PEERLINK_NAME = "x-control";
    try {
      await expect(stableSessionName()).rejects.toThrow(/is not valid/);
    } finally {
      if (before === undefined) delete process.env.PEERLINK_NAME;
      else process.env.PEERLINK_NAME = before;
    }
  });
});

describe("my own invite link from the terminal", () => {
  it("accepted in two sessions at the same time: only one uses it, and it keeps its own name", async () => {
    const link = String((await appFor("terminal").createInvite()).link);
    const apps = [appFor((await project("one")).id), appFor((await project("two")).id)];
    const r = await Promise.allSettled(apps.map((a) => a.acceptInvite(link)));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(String((r.find((x) => x.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/used/);
    const named = (await allEndpoints()).filter((e) => e.named);
    expect(named).toHaveLength(1);
    // The same link again: said so there, refused in the other one.
    const won = apps.find((a) => a.session === named[0]!.id)!;
    expect(["one", "two"]).toContain(named[0]!.name);
    expect((await won.acceptInvite(link)).say).toContain("You accepted this link in this session already");
    await expect(apps.find((a) => a !== won)!.acceptInvite(link)).rejects.toThrow(/already used/);
  });

  it("a session with the name of a contact: the name means the contact; a name that the person gave to both sends nothing", async () => {
    await contact("Sara");
    const term = appFor("terminal");
    const one = appFor((await project("one")).id);
    const same = await project("sara");
    expect((await appFor(same.id).acceptInvite(String((await term.createInvite()).link))).named).toBe("sara");
    expect((await allEndpoints()).some((e) => e.named)).toBe(false);
    // The contact came later than the session's name.
    expect(await nameEndpoint(one.session, "omar")).toBe("ok");
    await contact("Omar");
    // Rows (SEL-020): the person by the code, with the same text; or nothing. Nothing is sent before a row.
    const omar = (await loadContacts()).find((c) => c.name === "Omar")!;
    const two = (await runCommand(term, "message omar: hi")) as { say: string; choose: { options: Array<{ then: string }> } };
    expect(two.say).toMatch(/^"omar" is a contact and also your own session\.\n/);
    expect(two.choose.options.map((o) => o.then)).toEqual(["not now", `message ${omar.code}: hi`]);
    expect(sends()).toBe(0);
  });

  it("the folder of a named session is gone: a message says so, and another session can take the name", async () => {
    const one = await project("one");
    const two = await project("two");
    expect(await nameEndpoint(one.id, "my-codex")).toBe("ok");
    expect(await nameEndpoint(two.id, "My-Codex")).toBe("taken");
    await fs.rm(one.dir, { recursive: true });
    await expect(runCommand(appFor("terminal"), "message my-codex: hi")).rejects.toThrow(/The folder of my-codex's session is gone/);
    expect(await nameEndpoint(two.id, "my-codex")).toBe("ok");
    expect((await allEndpoints()).filter((e) => e.named).map((e) => e.id)).toEqual([two.id]);
  });
});

describe("names", () => {
  it("rename: a session in all its windows, and never a contact", async () => {
    await contact("Sara");
    const e = await project("one");
    const [w1, w2] = [appFor(e.id), appFor(e.id)];
    expect(await say(w1, "rename this session to api")).toBe("✓ This session is now called api");
    expect(await say(w2, "name")).toContain("This session is called api");
    await expect(runCommand(w1, "rename sara to Sara Ali")).rejects.toThrow(/Sara is a contact: its name cannot change/);
    expect((await loadContacts()).map((c) => c.name)).toEqual(["Sara"]);
    await expect(runCommand(w1, "rename nobody to x")).rejects.toThrow(/This session is not called "nobody"/);
    expect(await say(w1, "rename api to web")).toBe("✓ This session is now called web");
    await expect(w1.renameSession("🎉")).rejects.toThrow(/Type the new name/);
    expect(await w1.renameSession("a".repeat(50))).toBe("a".repeat(40));
    // A named session never takes the name of a contact or of another named session.
    await nameEndpoint(e.id, "main");
    await nameEndpoint((await project("two")).id, "other");
    await expect(w1.renameSession("other")).rejects.toThrow(/already named "other"/);
    await expect(w1.renameSession("sara")).rejects.toThrow(/contact named "Sara"/);
  });

  it("SEL-035: a row word with no name: the question names the row as the rows do", async () => {
    await contact("Sara");
    const a = appFor((await project("one")).id);
    expect(await say(a, "share always")).toBe('Share "one" with whom, as Always allow?');
    expect(await say(a, "share it's me")).toBe('Share "one" with whom, as It\'s me?');
    expect(await say(a, "share ask first")).toBe('Share "one" with whom, as Ask first?');
  });

  it("SEL-017: a reply to a message from a terminal, and the person shares two sessions: rows with the text, and Not now", async () => {
    const sara = await contact("Sara");
    await updateState((s) => {
      addReachable(s, sara.code, `e${"a".repeat(19)}`, "api");
      addReachable(s, sara.code, `e${"b".repeat(19)}`, "web");
    });
    const a = appFor((await project("one")).id);
    await updateState((s) => {
      s.sessions[a.session] ??= { last_seq: 0, seen: {}, inbox: {} };
      s.sessions[a.session]!.inbox[ulid()] = { from: sara.code, relay: RELAY, from_session: "terminal", thread: ulid(), hop: 0, received_at: Date.now() };
    });
    const r = (await runCommand(a, "reply sara: thanks, it works", true)) as { say: string; choose: { options: Array<{ label: string; then: string }> } };
    expect(r.say).toBe("Sara wrote from a terminal, where no answer can arrive.\nWhich of Sara's sessions should get it?");
    expect(r.choose.options).toEqual([
      { label: "Not now", then: "not now" },
      { label: "sara/api", then: "message sara/api: thanks, it works" },
      { label: "sara/web", then: "message sara/web: thanks, it works" },
    ]);
    expect(sends()).toBe(0);
  });

  it("hints name a contact with the whole name, and that form works, also with a session after it", async () => {
    const sara = await contact("Sara Ali");
    await updateState((s) => addReachable(s, sara.code, `e${"a".repeat(19)}`, "My App"));
    const a = appFor((await project("one")).id);
    expect(await say(a, "status")).toMatch(/You can write to: +sara ali\/My App/);
    expect(await say(a, "message sara ali/my app: hi")).toMatch(/^✓ Sent to /);
    expect(await say(a, "message sara ali: hi again")).toMatch(/^✓ Sent to /);
    // A row with the whole name and the same text (SEL-020): nothing is sent before it.
    const rows = (await runCommand(a, "message sara: hi")) as { say: string; choose: { options: Array<{ label: string; then: string }> } };
    expect(rows.say).toBe('No contact is named exactly "sara". Did you mean this one?');
    expect(rows.choose.options).toEqual([{ label: "None of them", then: "not now" }, { label: `Sara Ali   ${sara.code}, shares My App`, then: `message ${sara.code}: hi` }]);
    expect(sends()).toBe(2);
  });

  it("share: a name with 'and' in it, several names; no name shows the contacts to choose; a terminal says where to type it", async () => {
    const [x, y] = [await contact("Ali and Sons"), await contact("Omar")];
    const e = await project("one");
    const a = appFor(e.id);
    const choose = (await runCommand(a, "share")) as { choose: { options: Array<{ then: string }> } };
    // The contacts, then a chat app and a webhook: one list for everybody who can get the session.
    expect(choose.choose.options.map((o) => o.then)).toEqual(["share ali and sons", "share omar", "share a chat app", "webhook start"]);
    expect(await say(a, "share with ali and sons, omar always allow")).toContain("✓ Ali and Sons, Omar are always allowed in this session");
    expect((await allEndpoints()).find((z) => z.id === e.id)!.shares.sort()).toEqual([x.code, y.code].sort());
    expect(await say(appFor("terminal"), "share with omar always allow")).toContain("A terminal is not a session");
  });

  it("two sessions of one contact with the same name get two names, and keep them", async () => {
    await updateState((s) => {
      addReachable(s, "pl-AAAA-AAAA", "e1", "web");
      addReachable(s, "pl-AAAA-AAAA", "e2", "Web");
      addReachable(s, "pl-BBBB-BBBB", "e3", "web");
      addReachable(s, "pl-AAAA-AAAA", "e2", "Web");
      addReachable(s, "pl-AAAA-AAAA", "e1", "web");
    });
    expect(Object.fromEntries((await loadState()).reachable!.map((r) => [r.endpoint, r.name]))).toEqual({ e1: "web", e2: "Web-2", e3: "web" });
  });

  it.skipIf(process.platform === "win32")("invite: the copied text works for a person who has nothing yet: setup first, the line for a coding session, the terminal line with the long name", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-copy-"));
    const saved = { PATH: process.env.PATH, NO: process.env.PEERLINK_NO_CLIPBOARD, SSH: process.env.SSH_CONNECTION, TTY: process.env.SSH_TTY };
    delete process.env.SSH_CONNECTION;
    delete process.env.SSH_TTY;
    try {
      for (const name of ["pbcopy", "wl-copy", "xclip", "xsel"]) await fs.writeFile(path.join(dir, name), `#!/bin/sh\ncat > "${dir}/copied.txt"\n`, { mode: 0o755 });
      process.env.PATH = `${dir}${path.delimiter}${saved.PATH}`;
      delete process.env.PEERLINK_NO_CLIPBOARD;
      const r = (await runCommand(appFor((await project("one")).id), "invite", true)) as { line: string; link: string };
      expect(await fs.readFile(path.join(dir, "copied.txt"), "utf8")).toBe(`Join me on peerlink:\n1. New to peerlink? In a terminal: ${SETUP_LINE}\n2. Paste this line in your coding session:\n${r.line}\n(In a terminal: peerlink accept ${r.link})`);
      expect(r.line).toBe(`peer accept ${r.link}`);
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.NO === undefined) delete process.env.PEERLINK_NO_CLIPBOARD;
      else process.env.PEERLINK_NO_CLIPBOARD = saved.NO;
      if (saved.SSH !== undefined) process.env.SSH_CONNECTION = saved.SSH;
      if (saved.TTY !== undefined) process.env.SSH_TTY = saved.TTY;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("invite: no name is needed; a coding word makes no invite", async () => {
    const a = appFor((await project("one")).id);
    expect(await say(a, "add logging")).toContain("looks like a coding task");
    expect(ops.filter(([op]) => op === "create_invite")).toHaveLength(0);
    expect(await say(a, "add")).toContain("Send this line to one person");
    // (The words are not saved: the contact keeps its own username. GUIDE.md says it; the invite does not.)
    expect(await say(a, "add pl-ABCD-EFGH")).toContain("Send this line to one person");
    // The word peerlink makes it clear.
    expect(await say(a, "peerlink add logging")).toContain("Send this line to one person");
  });
});

describe("accepting a link", () => {
  /** The server's answer for a link made by `who`, and that link in the long form of older versions. */
  function linkOf(who: Identity, keys = who.publicKeysB64): { link: string; relay: Record<string, unknown> } {
    const secret = randomBuf(16);
    // (0.3.0: the server has a check value of the inviter's code and keys, and the display name sealed with the link's secret.)
    const key = deriveKey(secret, "invite");
    const payload = inviteCheck(key, who.code, who.fingerprint());
    const name = toB64(secretSeal(utf8(who.displayName), key));
    return {
      link: `${INVITE_BASE}/i/${"t".repeat(22)}#k=${who.fingerprint()}.${toB64url(secret)}&r=relay.test`,
      relay: { register: async () => ({ created: false }), postSigned: async () => ({ code: who.code, ...keys, payload, name }) },
    };
  }

  it("an old long link works, with marks around it (the name after "as" does not count); in a terminal the answer says how to share a session", async () => {
    const omar = await newIdentity("Omar");
    const { link, relay } = linkOf(omar);
    const term = appFor("terminal");
    term.relayFor = () => relay;
    const text = await say(term, `accept <${link}>. as Boss`);
    expect(text).toContain("✓ Connected with Omar\n");
    expect(text).toContain("To share a session, type in it: peerlink share omar");
    expect((await loadContacts()).map((c) => [c.name, c.code, c.verified])).toEqual([["Omar", omar.code, "invite"]]);
  });

  it("other keys from the server are refused, and a server that does not answer is named", async () => {
    const { link, relay } = linkOf(await newIdentity("Omar"), (await newIdentity("Eve")).publicKeysB64);
    const a = appFor((await project("one")).id);
    a.relayFor = () => relay;
    await expect(a.acceptInvite(link)).rejects.toThrow(/does not match the keys/);
    const down = async () => {
      throw new Error("fetch failed");
    };
    a.relayFor = () => ({ ...relay, postSigned: down });
    await expect(a.acceptInvite(link)).rejects.toThrow(/\(relay\.test\) cannot be reached/);
    // A server this computer never used: the sign-up fails first, with the same words.
    await updateState((s) => void (s.relays = {}));
    a.relayFor = () => ({ ...relay, register: down });
    await expect(a.acceptInvite(link)).rejects.toThrow(/\(relay\.test\) cannot be reached/);
    expect(await loadContacts()).toEqual([]);
  });

  it("a link to a server that I never used: the question names the server; only a line of its own that names it is the yes, never a yes in the line of the link, never the model's; never a private address", async () => {
    const omar = await newIdentity("Omar");
    const { link, relay } = linkOf(omar);
    const a = appFor((await project("one")).id);
    const asked: string[] = [];
    a.relayFor = (b: string) => (asked.push(b), relay);
    const other = link.replace("r=relay.test", "r=evil.example");
    const question = /^This link uses another peerlink server: evil\.example\n[\s\S]*\nIf you know this server, type: peerlink yes evil\.example$/;
    await expect(runCommand(a, `accept ${other}`, true)).rejects.toThrow(question);
    // A "yes" in the line of the link (as an inviter can write it), typed or pasted: the question again, nothing connects.
    for (const line of [`accept ${other} yes`, `peerlink accept ${other} yes`, `peer accept ${other} yes`]) await expect(runCommand(a, line, true), line).rejects.toThrow(question);
    // The agent passes it on: the person is asked, and that yes is no yes to the other server.
    const q = await runCommand(a, `accept ${other} yes`);
    expect(q).toMatchObject({ status: "needs_confirmation", opens: true });
    expect(String(q.say)).toMatch(/r=evil\.example\n/);
    a.lastUserPromptAt = Date.now();
    a.notePrompt("yes");
    await expect(a.confirmSend(String(q.confirm_id))).rejects.toThrow(question);
    await expect(a.acceptInvite(other)).rejects.toThrow(question);
    // The model cannot say the yes; a yes at once with the question (two lines pasted together) is not the person's.
    expect((await runCommand(a, "yes evil.example")).say).toMatch(/^✗ Not accepted\n\n {2}Only you can say yes to another peerlink server, in a line of your own\./);
    await expect(runCommand(a, "yes evil.example", true)).rejects.toThrow(/^Not accepted\. This yes came at once with the question/);
    await expect(runCommand(a, "yes other.example", true)).rejects.toThrow(/^No question about the server other\.example is open, so nothing was done\./);
    expect(asked).toEqual([]);
    for (const inside of ["192.168.1.10", "10.0.0.5:8443", "169.254.169.254", "nas.local", "https://[fd00::1]"])
      await expect(runCommand(a, `accept ${link.replace("r=relay.test", `r=${encodeURIComponent(inside)}`)} yes`, true), inside).rejects.toThrow(/in a private network/);
    expect(asked).toEqual([]);
    // The person read the question, and types the yes with the name of the server: then it connects. A contact from
    // another server has that server in the name.
    await new Promise((r) => setTimeout(r, 2100));
    expect((await runCommand(a, "yes evil.example", true)).say).toContain("✓ Connected with Omar@evil.example\n");
    expect(new Set(asked)).toEqual(new Set(["https://evil.example"]));
    // The question is answered: the same yes again finds none.
    await expect(runCommand(a, "yes evil.example", true)).rejects.toThrow(/^No question about the server evil\.example is open/);
  });

  it("the forms of a link: the long form with \",\" (made now) and with \"&\" (older), split in two words by PowerShell; a cut link is not complete", async () => {
    for (const [n, change] of [["comma", (l: string) => l.replace("&r=", ",r=")], ["powershell", (l: string) => l.replace("&r=", " r=")]] as const) {
      const { link, relay } = linkOf(await newIdentity("Omar"));
      const a = appFor((await project(n)).id);
      a.relayFor = () => relay;
      expect(await say(a, `accept ${change(link)}`), n).toContain("✓ Connected with Omar");
      // (The test links share one token: the next one is a new link again.)
      await updateState((s) => void (s.accepted_invites = []));
    }
    const { link, relay } = linkOf(await newIdentity("Omar"));
    const a = appFor((await project("cut")).id);
    a.relayFor = () => relay;
    for (const cut of [link.replace("r=relay.test", "r=http%3A%2"), `${INVITE_BASE}/i/#KEOZVtoKvdLzP1pD2P_ezA,r=http%3A%2`, link.slice(0, link.indexOf("&"))])
      await expect(runCommand(a, `accept ${cut}`, true), cut).rejects.toThrow(/^✗ That invite link is not complete\n\n {2}Ask for the whole link again/);
  });

  it("a person accepts my link: the notice has their own name, goes to the session of the invite, and nothing is shared", async () => {
    const e = await project("one");
    const a = appFor(e.id);
    await a.createInvite();
    const [hash, inv] = Object.entries((await loadState()).invites)[0]!;
    const omar = await newIdentity("Omar");
    const ikey = deriveKey(new Uint8Array(Buffer.from(inv.secret!, "base64")), "invite");
    const payload = inviteCheck(ikey, omar.code, keyFingerprint(keysFromB64(omar.publicKeysB64)));
    const name = toB64(secretSeal(utf8("Omar"), ikey));
    const r = await a.onInviteAccepted({ event: "invite_accepted", data: { token_hash: hash, code: omar.code, relay: RELAY, ...omar.publicKeysB64, payload, name } });
    expect(r.text).toMatch(/^Omar \(pl-\S+\) accepted your invite\. No session is shared yet\./);
    expect(r.meta).toEqual({ for_session: e.id });
    expect((await allEndpoints()).find((x) => x.id === e.id)!.shares).toEqual([]);
  });

  /** Omar uses my newest link; the notice carries the time of the accept. */
  async function accepted(a: any, ts: number) {
    const [hash, inv] = Object.entries((await loadState()).invites)[0]!;
    const omar = await newIdentity("Omar");
    const ikey = deriveKey(new Uint8Array(Buffer.from(inv.secret!, "base64")), "invite");
    const payload = inviteCheck(ikey, omar.code, keyFingerprint(keysFromB64(omar.publicKeysB64)));
    const name = toB64(secretSeal(utf8("Omar"), ikey));
    const notice = { ts, event: "invite_accepted", data: { token_hash: hash, code: omar.code, relay: RELAY, ...omar.publicKeysB64, payload, name } };
    return { notice, omar, run: () => a.onInviteAccepted(notice) };
  }

  it("a name that the person wrote proves nothing: no username on my server is their code, and another server is in the name", async () => {
    const a = appFor((await project("one")).id);
    const name = async (data: Record<string, unknown>, mine: string | null | undefined): Promise<string> => {
      await fs.rm(path.join(home, "contacts.json"), { force: true });
      await a.createInvite();
      const { notice, omar } = await accepted(a, Date.now());
      a.username = mine;
      await a.onInviteAccepted({ ...notice, data: { ...notice.data, ...data } });
      return (await loadContacts()).map((c) => c.name.replace(omar.code, "<code>")).join();
    };
    // "Omar" is what the changed client wrote into the link.
    expect(await name({ username: "omar-h" }, "lotfy")).toBe("omar-h");
    expect(await name({ username: null }, "lotfy")).toBe("<code>");
    expect(await name({}, "lotfy")).toBe("<code>");
    expect(await name({}, undefined)).toBe("Omar"); // a server with no usernames: the old way
    expect(await name({ relay: "https://relay.evil.example", username: null }, "lotfy")).toBe("<code>@relay.evil.example");
    expect(await name({ relay: "https://relay.evil.example" }, "lotfy")).toBe("Omar@relay.evil.example");
  });

  it("a person who names a server on my own computer is not connected, and no request goes there", async () => {
    const a = appFor((await project("one")).id);
    await a.createInvite();
    const { notice } = await accepted(a, Date.now());
    const asked: string[] = [];
    a.relayFor = (r: string) => (asked.push(r), { register: async () => ({}), postSigned: async () => ({}) });
    for (const relay of ["http://127.0.0.1:6379", "http://localhost:80", "https://localhost.:9200", "https://db.localhost", "https://[::1]:9200", "https://[::ffff:127.0.0.1]", "https://0.0.0.0"]) {
      const r = await a.connectAccepter({ ...notice, data: { ...notice.data, relay } }, Object.values((await loadState()).invites)[0]);
      expect(r, relay).toContain("named a peerlink server on your own computer");
    }
    expect([await loadContacts(), asked]).toEqual([[], []]);
    expect(ops.some(([op]) => op === "block")).toBe(true);
  });

  it("accepted in time, read days later (the computer was off): connected", async () => {
    const a = appFor((await project("one")).id);
    await a.createInvite();
    const { run, omar } = await accepted(a, Date.now() - 50 * 3_600_000);
    await updateState((s) => void (Object.values(s.invites)[0]!.expires = Date.now() - 40 * 3_600_000));
    expect((await run()).text).toContain("Omar");
    expect((await loadContacts()).map((c) => c.code)).toEqual([omar.code]);
  });

  it("uninvite: the one open link at once, several with a list; who uses it later is not connected, also when the server was away", async () => {
    const a = appFor((await project("one")).id);
    expect(await say(a, "invite off")).toBe("✗ No open invite link");
    // The old word: the same answer, and its new name (CMD-064).
    expect(await say(a, "uninvite")).toBe("✗ No open invite link\n\n  New name: peerlink invite off");
    await a.createInvite();
    const { notice, omar } = await accepted(a, Date.now());
    answers.cancel_invite = () => ({ cancelled: true });
    expect(await say(a, "invite off")).toBe("✓ The invite link does not work any more");
    const hash = notice.data.token_hash;
    expect(ops.at(-1)).toEqual(["cancel_invite", { hash }]);
    expect((await loadState()).invites[hash]!.secret).toBeUndefined();
    expect(await a.onInviteAccepted(notice)).toBe("Someone used an invite link that you took back, so peerlink did not connect them.");
    // (Then the helper says that it took the row: invite_seen, 0.3.0.)
    expect(ops.slice(-2)).toEqual([["block", { code: omar.code }], ["invite_seen", { hash }]]);
    expect(await loadContacts()).toEqual([]);
    // Two links: a list, with one row for all.
    await a.createInvite();
    await a.createInvite();
    // Each row tells itself apart (the time with seconds; "1st", "2nd" in the same second), and no line stands between the
    // question and the rows (the "New name" line goes only with an answer that is no list).
    const r = (await runCommand(a, "uninvite", true)) as { say: string; choose: { options: Array<{ label: string; then: string }> } };
    expect(r.say).toBe("Which invite link do you take back?");
    const labels = r.choose.options.map((o) => o.label);
    expect(new Set(labels).size).toBe(3);
    expect(labels.at(-1)).toBe("all of them");
    for (const l of labels.slice(0, 2)) expect(l).toMatch(/^made 1 minute ago in "one", at \d\d:\d\d:\d\d(?: \((?:1st|2nd)\))?$/);
    expect(await say(a, r.choose.options[0]!.then)).toContain("does not work any more");
    delete answers.cancel_invite;
    online = false;
    expect(await say(a, "uninvite all")).toContain("does not work any more");
    online = true;
    expect(await say(a, "status")).not.toContain("nobody used yet");
    // Somebody was faster.
    await a.createInvite();
    answers.cancel_invite = () => ({ cancelled: false });
    expect(await say(a, "uninvite")).toMatch(/^✗ This link was used already, or ended/);
    delete answers.cancel_invite;
  });

  it("made-up files in a message for a session that is not shared: one request to the server, not hundreds", async () => {
    const e = await project("one");
    await updateEndpoint(e.id, (x) => void (x.unshared = { "pl-AAAA-AAAA": 1 }));
    const a = appFor(e.id);
    const files = Array.from({ length: 200 }, (_, i) => ({ id: i % 2 ? ulid() : `fake${i}` }));
    await a.onNotShared({ id: ulid() }, { code: "pl-AAAA-AAAA" }, { files });
    // (Live from helper to helper: the server keeps no file, so the sender hears it with one request.)
    const sent = ops.filter(([op]) => op === "file_news");
    expect(sent).toHaveLength(1);
    expect(sent[0]![1]).toMatchObject({ to: "pl-AAAA-AAAA", outcome: "refused" });
    expect((sent[0]![1].ids as string[]).length).toBe(25);
  });

  it("accepted after the end: not connected, and the sentence reaches the person whole", async () => {
    const a = appFor((await project("one")).id);
    await a.createInvite();
    const { run } = await accepted(a, Date.now());
    await updateState((s) => void (Object.values(s.invites)[0]!.expires = Date.now() - 1000));
    expect(await run()).toMatch(/after it expired, so peerlink did not connect them\. Make a new link/);
    expect(await loadContacts()).toEqual([]);
  });

  it("the helper stops in the middle of an accepted invite: the notice works again", async () => {
    const a = appFor((await project("one")).id);
    await a.createInvite();
    const { run, omar } = await accepted(a, Date.now());
    const store = a.storeContact;
    a.storeContact = async () => {
      throw new LocalProblem("could not lock contacts");
    };
    await expect(run()).rejects.toThrow(/could not lock/);
    a.storeContact = store;
    expect((await run()).text).toContain("accepted your invite");
    expect((await loadContacts()).map((c) => c.code)).toEqual([omar.code]);
    expect(await run()).toBe(false);
  });

  it("one share notice that cannot go does not stop the others; a person who left gets none", async () => {
    const gone = await contact("Gone");
    const sara = await contact("Sara");
    const a = appFor((await project("one")).id);
    await updateState((s) => void (s.control_out = [gone, sara].map((c, i) => ({ code: c.code, op: "unshare" as const, endpoint: `e${String(i).repeat(19)}`, at: Date.now() }))));
    const told: string[] = [];
    a.sendControl = async (c: { code: string }) => {
      if (c.code === gone.code) throw new RelayCallError(0, "unknown_code", "this code is not registered");
      told.push(c.code);
      return { id: "x", status: "delivered" };
    };
    await a.sendWaitingControls();
    expect(told).toEqual([sara.code]);
    expect((await loadState()).control_out).toEqual([]);
  });

  it("a notice that only a terminal command saw is shown by the next session that starts, once", async () => {
    const out = { content: "Sara (pl-AAAA-AAAA) accepted your invite. To send Sara a message, type: x", meta: { kind: "system", event: "invite_accepted" } };
    await appFor("terminal").deliverToClaude({ kind: "system" }, out);
    expect((await loadState()).notices).toHaveLength(1);
    const a = appFor((await project("one")).id);
    a.agentNow = "codex";
    await a.takeSavedNotices();
    expect(a.takeUserNotices()).toEqual(["Sara accepted your invite"]);
    expect((await loadState()).notices).toBeUndefined();
  });

  it("a message that waits for the accepted notice is not passed over by later ones", () => {
    const a = appFor("terminal");
    a.early = [{ seq: 7 }, { seq: 5 }];
    expect(a.heldBack(9)).toBe(4);
    a.early = [];
    expect(a.heldBack(9)).toBe(9);
  });
});

describe("a message while there is no connection", () => {
  const ready = async (name: string, sara: Identity) => {
    const a = appFor((await project(name)).id);
    await updateState((s) => void (s.reachable = [{ code: sara.code, endpoint: "etheirs00000000000a", name: "web", at: 1 }]));
    return a;
  };
  const sentIds = () => ops.filter(([op]) => op === "send").map(([, x]) => (x.env as { id: string }).id);

  it("waits on this computer, says so, and goes out in order when the connection is back; nothing readable is saved", async () => {
    const sara = await contact("Sara");
    const a = await ready("one", sara);
    online = false;
    expect(await say(a, "message sara: the first words")).toBe(
      "○ Your message to Sara waits on this computer\n\n  It goes out by itself when the connection is back. Do not send it again.",
    );
    expect(await say(a, "message sara: the second words")).toContain("waits on this computer");
    await a.sendsSaved();
    expect(await say(a, "status")).toMatch(/Not read yet: +sara[^\n]*: waits on this computer until you are connected/);
    const kept = (await loadState()).waiting_out!;
    expect(kept).toHaveLength(2);
    expect(await fs.readFile(path.join(home, "state.json"), "utf8")).not.toContain("words");
    // Still no connection: nothing is lost.
    await a.sendKept();
    expect((await loadState()).waiting_out).toHaveLength(2);
    online = true;
    await a.sendKept();
    expect(sentIds()).toEqual(kept.map((x) => x.env.id));
    expect((await loadState()).waiting_out).toBeUndefined();
    expect((await loadState()).outgoing!.map((o) => o.timeline!.map((t) => t.state))).toEqual([["waiting_connection", "sent"], ["waiting_connection", "sent"]]);
    await a.sendKept();
    expect(sentIds()).toHaveLength(2);
  });

  it("a busy server: the same, and the session tries again by itself", async () => {
    const sara = await contact("Sara");
    const a = await ready("one", sara);
    answers.send = async () => {
      throw new RelayCallError(0, "busy", "the peerlink server is busy at this moment");
    };
    expect(await say(a, "message sara: hi")).toContain("waits on this computer");
    expect(a.againTimer).toBeDefined();
    delete answers.send;
    await a.sendKept();
    expect((await loadState()).waiting_out).toBeUndefined();
  }, 20_000);

  it("the server says no later, the person is blocked, or a day is over: it is not sent, and the person hears why", async () => {
    const sara = await contact("Sara");
    const a = await ready("one", sara);
    const told: string[] = [];
    a.noticeFor = async (_s: string, t: string) => void told.push(t);
    const wait = async (text: string) => {
      online = false;
      await say(a, `message sara: ${text}`);
      await a.sendsSaved();
      online = true;
    };
    await wait("one");
    answers.send = async () => {
      throw new RelayCallError(0, "unknown_code", "this code is not registered");
    };
    await a.sendKept();
    delete answers.send;
    await wait("two");
    await updateState((s) => void (s.waiting_out![0]!.at -= 25 * 3600_000));
    await a.sendKept();
    expect(told).toEqual([expect.stringMatching(/^your message to Sara from \d\d:\d\d was not sent: Sara is not on the peerlink server any more$/), expect.stringMatching(/was not sent: no connection for 24 hours$/)]);
    await wait("three");
    const before = sentIds().length;
    await updateContacts((l) => void (l[0]!.blocked = true));
    await a.sendKept();
    expect(sentIds()).toHaveLength(before);
    expect((await loadState()).waiting_out).toBeUndefined();
    expect((await loadState()).outgoing!.map((o) => o.timeline!.at(-1)!.state)).toEqual(["refused", "refused", "refused"]);
  });

  it("the session closed before the connection came back: another session of this person sends it after some minutes", async () => {
    const sara = await contact("Sara");
    const a = await ready("one", sara);
    online = false;
    await say(a, "message sara: hi");
    online = true;
    const b = appFor((await project("two")).id);
    await b.sendKept();
    expect(sentIds()).toHaveLength(0);
    await updateState((s) => void (s.waiting_out![0]!.at -= 11 * 60_000));
    await b.sendKept();
    expect(sentIds()).toHaveLength(1);
  });
});

describe("sharing", () => {
  it("offline: share and unshare apply here at once; the contact hears what is true when the connection is back", async () => {
    const sara = await contact("Sara");
    const e = await project("one");
    const a = appFor(e.id);
    online = false;
    expect(await say(a, "share with sara always allow")).toContain("Sara is always allowed in this session");
    expect((await allEndpoints()).find((x) => x.id === e.id)!.shares).toEqual([sara.code]);
    expect(await say(a, "unshare sara")).toContain("when the connection is back");
    expect((await loadState()).control_out).toHaveLength(1);
    online = true;
    const told: unknown[] = [];
    a.sendControl = async (c: { code: string }, op: string, extra: unknown) => (told.push([c.code, op, extra]), { id: "x", status: "delivered" });
    await a.sendWaitingControls();
    expect(told).toEqual([[sara.code, "unshare", { endpoint: e.id }]]);
    expect((await loadState()).control_out).toEqual([]);
  });

  it("their keys changed: the share notice waits until the new safety number is confirmed", async () => {
    await contact("Sara", { key_confirm: { since: 1, kind: "rotated" } });
    const a = appFor((await project("one")).id);
    // (A strong row is not given while the keys wait for a check; "Ask first" is.)
    await runCommand(a, "share with sara ask first", true);
    expect(sends()).toBe(0);
    await a.sendWaitingControls();
    expect(sends()).toBe(0);
    await updateContacts((l) => void delete l[0]!.key_confirm);
    await a.sendWaitingControls();
    expect(sends()).toBe(1);
  });

  it("after unshare, an answer to an older message does not enter the session; an answer to a newer one does", async () => {
    const sara = await contact("Sara");
    const a = appFor((await project("one")).id);
    await runCommand(a, "share with sara always allow", true);
    const sent = async () => {
      const id = ulid();
      await updateState((s) => void (s.outgoing = [...(s.outgoing ?? []), { id, to: sara.code, name: "Sara", relay: RELAY, session: "etheirs", from: a.session, sent_at: Date.now() }]));
      return id;
    };
    const reaches = (id: string) => a.mayReachThisSession({ name: "Sara", code: sara.code }, { session: a.session }, { reply_to: id, from_session: "etheirs" });
    const old = await sent();
    await new Promise((r) => setTimeout(r, 5));
    await runCommand(a, "unshare sara");
    expect(await reaches(old)).toBe(false);
    await new Promise((r) => setTimeout(r, 5));
    expect(await reaches(await sent())).toBe(true);
  });

  it("block, unblock, remove: no share stays, and every answer names the next command", async () => {
    const sara = await contact("Sara");
    const [one, two] = [await project("one"), await project("two")];
    const a = appFor(one.id);
    for (const e of [one, two]) await updateEndpoint(e.id, (x) => void x.shares.push(sara.code));
    expect(await say(a, "block sara")).toContain("To undo it: peerlink unblock sara");
    expect((await allEndpoints()).flatMap((e) => e.shares)).toEqual([]);
    const st = await say(a, "status");
    expect(st).not.toMatch(/Sara|Contacts/);
    expect(await say(a, "status all")).toMatch(/Blocked: +Sara/);
    await expect(runCommand(a, "message sara: hi")).rejects.toThrow(/✗ Sara is blocked\n\n {2}To unblock: peerlink unblock sara/);
    expect(await say(a, "unblock sara")).toContain("Sara is not blocked any more");
    expect((await loadContacts())[0]!.blocked).toBe(false);
    ops = [];
    expect(await say(a, "remove sara")).toContain("Sara is not a contact any more");
    expect(await loadContacts()).toEqual([]);
    expect(ops.map(([op]) => op)).toEqual(["block", "unblock"]);
    await expect(runCommand(a, "remove sara")).rejects.toThrow(/No contact is named "sara"/);
  });

  it("access requests: shown once, not again in the day after a deny, and an end after 7 days on both sides", async () => {
    const sara = await contact("Sara");
    const c = (await loadContacts())[0]!;
    const a = appFor((await project("one")).id);
    const asks = () => a.onControl(c, { op: "access_request" }, { id: ulid() });
    a.agentNow = "codex";
    const told = () => a.userNotices.filter((l: string) => l.includes("Sara asks for access")).length;
    await asks();
    await asks();
    expect(told()).toBe(1);
    expect(await say(a, "deny sara")).toContain("Sara gets no access");
    await asks();
    expect(told()).toBe(1);
    expect((await loadState()).requests_in!.at(-1)).toMatchObject({ state: "pending", quiet: true });
    // In the inbox now: who asks, and the rows are the answers (CMD-059, SEL-009). The old word "requests" gives the same
    // list, with no line between its question and its rows (SEL-018).
    a.promptRun = true;
    expect(await say(a, "inbox")).toBe('Sara asks for access. Share "one" with Sara?');
    expect(await say(a, "requests")).toBe('Sara asks for access. Share "one" with Sara?');
    expect(((await runCommand(a, "inbox", true)) as { choose: { options: Array<{ label: string; then: string }> } }).choose.options.map((o) => o.then)).toEqual(["not now inbox", "share sara ask first", "share sara read only", "share sara always allow", "share sara it's me", "deny sara"]);
    await updateState((s) => {
      for (const r of s.requests_in!) r.at -= 8 * DAY;
      s.requests_out = [{ to: sara.code, name: "Sara", at: Date.now() - 8 * DAY, state: "sent" }];
    });
    const st = await say(a, "status");
    expect(st).not.toContain("Ask for access");
    expect(await say(a, "status all")).toMatch(/You asked: +Sara: no answer in 7 days/);
  });

  it("a message that a slow session refuses: its sender reads the refusal, not \"Sent\" (the answer came after 1.2 seconds)", async () => {
    const sara = await contact("Sara");
    const a = appFor((await project("one")).id);
    const id = ulid();
    const line = (state: "sent" | "refused") => ({ state, at: Date.now(), ...(state === "refused" ? { note: "too many unread messages waited there" } : {}) });
    await updateState((s) => void (s.outgoing = [{ id, to: sara.code, name: "Sara", session: "shop", at: Date.now(), timeline: [line("sent")] }] as unknown as typeof s.outgoing));
    setTimeout(() => void updateState((s) => void s.outgoing!.find((o) => o.id === id)!.timeline!.push(line("refused") as never)), 1200);
    expect(await a.firstReceipt(id, true)).toBe("refused");
    // "delivered" came at once from the server, and the refusal 0.7 seconds later (a busy computer): who is asked first
    // always answers, so the sender waits for it. For another row "delivered" is the answer after a short moment.
    const late = async (asks: boolean) => {
      const m = ulid();
      await updateState((s) => void (s.outgoing = [{ id: m, to: sara.code, name: "Sara", session: "shop", at: Date.now(), timeline: [line("sent"), { state: "delivered", at: Date.now() }] }] as unknown as typeof s.outgoing));
      const t = setTimeout(() => void updateState((s) => void s.outgoing!.find((o) => o.id === m)?.timeline!.push(line("refused") as never)), 700);
      const got = await a.firstReceipt(m, true, asks);
      clearTimeout(t);
      return got;
    };
    expect([await late(true), await late(false)]).toEqual(["refused", "delivered"]);
    // Not sure that it is open: the short wait, as before.
    const from = Date.now();
    expect(await a.firstReceipt(ulid())).toBeNull();
    expect(Date.now() - from).toBeLessThan(5000);
  });

  it("a contact request: listed, denied, accepted with a name; a code that did not ask is not saved", async () => {
    const kim = await newIdentity("Kim");
    answers.list_requests = () => ({ requests: [{ from_code: kim.code, n: 1, first: 1 }] });
    answers.accept_request = () => ({ moved: 1 });
    const a = appFor((await project("one")).id);
    a.relayFor = () => ({ getKeys: async () => ({ code: kim.code, ...kim.publicKeysB64 }) });
    // In the inbox: the code, and two rows; the first one gives the line to type with a name (CMD-060).
    a.promptRun = true;
    expect(await say(a, "inbox")).toBe(`${kim.code} wrote to you and is not a contact`);
    // (The row says that the code becomes the contact's name: SEL-040.)
    expect(((await runCommand(a, "inbox", true)) as { choose: { options: Array<{ label: string; then: string }> } }).choose.options).toEqual([
      { label: `Take as a contact, with the name ${kim.code}`, then: `accept ${kim.code}` },
      { label: "No", then: `deny ${kim.code}` },
    ]);
    expect(await say(a, `accept ${kim.code}`)).toBe(`A contact needs a name\n\n  To give one: peerlink accept ${kim.code} as <name>`);
    expect(await say(a, `deny ${kim.code}`)).toContain("To stop new tries: peerlink block");
    expect(await say(a, "accept pl-AAAA-AAAA as Eve")).toContain("did not ask to write to you");
    expect(await loadContacts()).toEqual([]);
    expect(await say(a, `accept ${kim.code} as Kim`)).toContain("is a contact now\n\n  Safety number:");
    expect((await loadContacts()).map((c) => [c.name, c.verified])).toEqual([["Kim", "unverified"]]);
  });

  it("a session that refused my message leaves my list, unless it was shared again after I sent it", () => {
    const a = appFor("terminal");
    const s = { reachable: [{ code: "c", endpoint: "e", name: "web", at: 10 }] } as unknown as StateFile;
    a.forgetReachable(s, { to: "c", session: "e", sent_at: 9 });
    expect(s.reachable).toHaveLength(1);
    a.forgetReachable(s, { to: "c", session: "e", sent_at: 11 });
    expect(s.reachable).toEqual([]);
  });

  it("a contact who removed peerlink: the send says so, with the two commands to connect again", async () => {
    const sara = await contact("Sara");
    await updateState((s) => addReachable(s, sara.code, `e${"a".repeat(19)}`, "web"));
    answers.send = () => {
      throw new RelayCallError(0, "unknown_code", "this code is not registered");
    };
    await expect(runCommand(appFor((await project("one")).id), "message sara: hi")).rejects.toThrow(/: peerlink remove sara$/);
  });
});

describe("status and notices", () => {
  it("status with no contacts and with many; a subfolder says that the project's own session is another one", async () => {
    const a = appFor((await project("one")).id);
    expect(await say(a, "status")).toBe(
      "one   ● online   shared with nobody\n\n  To connect with a person: peerlink invite",
    );
    await updateContacts((l) => void l.push(...(Array.from({ length: 25 }, (_, i) => ({ name: `P${i}`, code: `pl-AAAA-00${String(i).padStart(2, "0")}`, relay: RELAY, sign_pk: "x", box_pk: "y", added_at: 1, verified: "invite" })) as never[])));
    expect(await say(a, "status")).toMatch(/Contacts: +P0, P1, P2, \+22\n/);
    expect(await say(a, "status all")).toMatch(/Contacts: +P0, .*P\d+, \+\d+/);
    await updateEndpoint(a.session, (e) => void e.shares.push("pl-AAAA-0000"));
    const sub = appFor((await project("one/packages/api")).id);
    expect(await say(sub, "status all")).toMatch(/Near this folder: +one is shared with P0/);
  });

  it("get_status shows a contact's sessions by name and asks for each shared one", async () => {
    const sara = await contact("Sara");
    const id = `e${"a".repeat(19)}`;
    await updateState((s) => addReachable(s, sara.code, id, "web"));
    answers.get_status = (a) => ({ sessions: [{ session: a.session, target: a.session, status: "busy", since: null }] });
    const a = appFor((await project("one")).id);
    for (const args of [["Sara"], ["Sara", "web"]]) expect(await a.getStatus(...args)).toEqual({ contact: "Sara", sessions: [{ session: "web", status: "busy", since: null }] });
    expect(ops.map(([, x]) => x.session)).toEqual([id, id]);
  });

  it("Claude Code never started the monitor: one notice at a prompt after a minute", async () => {
    const a = appFor((await project("one")).id, true);
    a.agentNow = "claude-code";
    const prompt = () => a.onHookSignal({ event: "UserPromptSubmit", user_typed: true, exact: true, msg_ids: [] }) as { notice?: string };
    expect(prompt().notice).toBeFalsy();
    a.startedAt = 0;
    expect(prompt().notice).toContain('New messages do not wake this window by themselves');
    expect(prompt().notice).toBeFalsy();
  });

  it("a turn stopped with Esc (no Stop hook) ends at Claude Code's idle notice; /clear drops peerlink's open questions", async () => {
    const a = appFor((await project("one")).id, true);
    a.onHookSignal({ event: "UserPromptSubmit", user_typed: true, exact: true, msg_ids: [] });
    expect(a.status).toBe("busy");
    // (access-rows 848e235: with no Stop and no record to read, Claude Code's idle notice changes only the status; a guarded
    // turn keeps its guard until a proof.)
    a.onHookSignal({ event: "Notification", notification_type: "idle_prompt" });
    expect(a.status).toBe("idle");
    a.pending.set("cf_1", { id: "cf_1", created_at: Date.now() });
    await a.onHookSignal({ event: "SessionStart", source: "resume" });
    expect(a.pending.size).toBe(0);
    a.pending.set("cf_2", { id: "cf_2", created_at: Date.now() });
    await a.onHookSignal({ event: "SessionStart", source: "clear" });
    expect((await a.answerOpenQuestion(true)).say).toContain("There is no open question from peerlink");
  });

  it("two windows of one project: a message that an open window took is not announced by the other", async () => {
    const a = appFor((await project("one")).id);
    const run = path.join(home, "run");
    await fs.mkdir(run, { recursive: true });
    const other = { by: process.ppid };
    expect(a.heldByOther(other)).toBe(false); // that process is no peerlink helper
    await fs.writeFile(path.join(run, `h-${process.ppid}.json`), "{}");
    expect(a.heldByOther(other)).toBe(true);
    expect(a.heldByOther({ by: process.pid })).toBe(false);
    expect(a.heldByOther({})).toBe(false);
  });
});

describe("shared files", () => {
  it("many writers at the same time lose nothing", async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => updateState((s) => void (s.shown = [...(s.shown ?? []), { id: String(i) } as never]))));
    expect((await loadState()).shown).toHaveLength(20);
  });

  it("a damaged file is named, with what to do, and stays as it is", async () => {
    const f = path.join(home, "contacts.json");
    await fs.writeFile(f, '{"v":1,"contacts":[');
    await expect(loadContacts()).rejects.toThrow(`${f} is damaged (it is not valid JSON).`);
    await expect(updateContacts(() => {})).rejects.toThrow(/is damaged/);
    expect(await fs.readFile(f, "utf8")).toBe('{"v":1,"contacts":[');
  });

  it("a contact request that nobody accepted in 7 days shows as expired", async () => {
    const o = (id: string, sent_at: number) => ({ id, to: "pl-AAAA-AAAA", name: "Sara", relay: RELAY, session: null, sent_at, timeline: [{ state: "sent" as const, at: sent_at, note: REQUEST_NOTE }] });
    await updateState((s) => void (s.outgoing = [o("old", Date.now() - 8 * DAY), o("new", Date.now() - DAY)]));
    expect((await loadState()).outgoing!.map((x) => x.timeline!.at(-1)!.state)).toEqual(["expired", "sent"]);
  });
});

describe("steps that a lost connection must not leave half done", () => {
  it("block without a connection works here at once, and the server hears it later; unblock always tells the server", async () => {
    const sara = await contact("Sara");
    const a = appFor((await project("one")).id);
    online = false;
    expect(await say(a, "block sara")).toContain("Sara is blocked");
    expect((await loadContacts())[0]!.blocked).toBe(true);
    online = true;
    await a.serverTodo();
    expect(ops.filter(([op]) => op === "block")).toEqual([["block", { code: sara.code }]]);
    expect((await loadState()).server_todo).toBeUndefined();
    // Not blocked here, but the server has an old block (a stop in the middle): unblock repairs it.
    await updateContacts((l) => void (l[0]!.blocked = false));
    expect(await say(a, "unblock sara")).toBe("Sara is not blocked.");
    expect(ops.at(-1)).toEqual(["allow", { code: sara.code }]);
  });

  it("the server hears about a downloaded file at the next connection", async () => {
    const a = appFor((await project("one")).id);
    await updateState((s) => void (s.files_in = [{ id: "F1", from: "pl-AAAA-AAAA", session: a.session, name: "a.png", state: "downloaded", told: false, manifest: { via: "live" } } as never]));
    online = false;
    await a.tellDownloads();
    expect((await loadState()).files_in![0]!.told).toBe(false);
    online = true;
    await a.tellDownloads();
    await a.tellDownloads();
    // (Live: the sender's helper hears it and drops its copy; the server keeps nothing to delete.)
    expect(ops.filter(([op]) => op === "file_news")).toHaveLength(1);
  });

  it("files off (a word of an earlier version) in a terminal changes nothing and names the new way", async () => {
    expect(String((await runCommand(appFor("terminal"), "files off")).say)).toMatch(/^Files come with their message now/);
    expect((await loadState()).files_off).toBeUndefined();
  });
});

describe("a contact with new keys", () => {
  it("nothing is sent, and the one way on is a new link for that person", async () => {
    await contact("Sara", { key_confirm: { since: 1, kind: "rotated" } });
    const a = appFor((await project("one")).id);
    await expect(runCommand(a, "message sara: hi", true)).rejects.toThrow(/has new peerlink keys, so nothing was sent\. To connect again: peerlink invite sara$/);
    expect(await say(a, "invite sara")).toMatch(/^Send this line to Sara\b[\s\S]*peer accept https/);
  });

  it("rename alone, and the help, show the session's name now", async () => {
    const a = appFor((await project("one")).id);
    expect(await say(a, "rename")).toBe("This session is called one\n\n  To change it: peerlink rename <new name>");
    expect(await say(a, "help all")).toContain("a new name for this session, now one");
    // "help": the words of every day, and the line that shows every word (CMD-081).
    expect(await say(a, "help")).toMatch(/^The commands of every day \(type peerlink first\)\n[\s\S]*\n\n {2}To see all commands: peerlink help all$/);
  });
});

describe("what status tells", () => {
  it("open invites, messages that wait, and (in a terminal) which session is shared with whom", async () => {
    const sara = await contact("Sara");
    const e = await project("one");
    await updateEndpoint(e.id, (x) => void x.shares.push(sara.code));
    const a = appFor(e.id);
    await a.createInvite();
    await updateState((s) => void (s.held = [{ id: "M1", key: sara.code, name: "Sara", content: "x", meta: { kind: "peer" }, at: Date.now(), session: e.id }]));
    const here = await say(a, "status");
    expect(here).toContain("1 not used yet");
    expect(here).toMatch(/Waits here: +1 message\n[\s\S]*\n {2}To read it: read my peerlink messages$/);
    expect(await say(appFor("terminal"), "status")).toMatch(/You share: +one with Sara/);
  });

  it("a project folder with an Arabic name keeps it", async () => {
    expect((await project("متجر")).name).toBe("متجر");
    expect((await project("My Shop")).name).toBe("my-shop");
  });
});

describe("channel mode: a message that comes while the waiting ones go in", () => {
  const out = (text: string) => ({ content: text, meta: { kind: "peer", from_name: "Ali" } });
  const env = (n: number) => ({ id: `01J000000000000000000000${String(n).padStart(2, "0")}`, kind: "peer", from: "pl-AAAA-AAAA" });
  async function channelApp(shown: string[]) {
    const a = appFor((await project("one")).id);
    Object.assign(a, { channelOn: true, agentNow: "claude-code", agentKind: Promise.resolve("claude-code"), hookSeen: false, monitorSeen: false });
    a.opts.notify = async (text: string) => void shown.push(text);
    return a;
  }

  it("the first hook answers between the try and the waiting list: the message still goes in at once", async () => {
    const shown: string[] = [];
    const a = await channelApp(shown);
    const keep = a.keep.bind(a);
    a.keep = async (...args: unknown[]) => {
      a.hookSeen = true; // the first hook: the waiting list (still empty) goes in now
      await a.flushHeld();
      await keep(...args);
    };
    await a.deliverToClaude(env(1), out("four"));
    await vi.waitFor(() => expect(shown).toEqual(["four"]));
    // (The list is written a moment after the text went in: on a slow disk of Windows that can be seen.)
    await vi.waitFor(async () => expect((await loadState()).held ?? []).toEqual([]));
  });

  it("a message that is kept while the list goes in: in order, each one time", async () => {
    const shown: string[] = [];
    const a = await channelApp(shown);
    await a.deliverToClaude(env(1), out("three"));
    expect(shown).toEqual([]);
    a.hookSeen = true;
    a.opts.notify = async (text: string) => {
      shown.push(text);
      if (text !== "three") return;
      await a.keep(env(2).id, env(2).from, "Ali", out("four"));
      await a.flushHeld(); // the event of "four" meets the running one
    };
    await a.flushHeld();
    // One text starts one turn (M4 of the fourth review): "four" comes when the turn of "three" has ended.
    await vi.waitFor(() => expect(shown).toEqual(["three"]));
    await a.onHookSignal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: "Ali", exact: true, msg_ids: [] });
    await a.onHookSignal({ event: "Stop" });
    await vi.waitFor(() => expect(shown).toEqual(["three", "four"]));
    await vi.waitFor(async () => expect((await loadState()).held ?? []).toEqual([]));
    expect((await loadState()).held ?? []).toEqual([]);
  });
});

it("a command typed before the start knows if this session has a screen: it waits for that, and without a screen nothing runs", async () => {
  const a = appFor((await project("one")).id);
  let known!: () => void;
  a.processKnown = new Promise<void>((r) => (known = r));
  const asked = a.onHookSignal({ event: "RunCommand", args: "peerlink status", prefixed: true });
  await new Promise((r) => setTimeout(r, 50));
  known();
  a.printMode = true; // as start() does it: in the same step
  expect(await asked).toMatchObject({ handled: false });
});

describe("hooks that the organization turned off", () => {
  it("are found in the folder of managed settings too", async () => {
    const file = path.join(home, "managed-settings.json");
    const saved = process.env.PEERLINK_MANAGED_SETTINGS;
    process.env.PEERLINK_MANAGED_SETTINGS = file;
    try {
      const dir = (await project("one")).dir;
      expect(hooksOff(dir)).toBe(false);
      await fs.mkdir(path.join(home, "managed-settings.d"));
      await fs.writeFile(path.join(home, "managed-settings.d", "10-x.json"), '{"allowManagedHooksOnly":true}');
      expect(hooksOff(dir)).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.PEERLINK_MANAGED_SETTINGS;
      else process.env.PEERLINK_MANAGED_SETTINGS = saved;
    }
  });
});

describe("the agent's lines from the tour (4bd09d87)", () => {
  it("one near name: block, unblock and remove ask \"Did you mean\" with that one contact, never \"more than one contact\"; nothing changes before the choice", async () => {
    const eveK = await contact("eve-k");
    const a = appFor((await project("near")).id);
    for (const word of ["block", "unblock", "remove"]) {
      // The agent's call (not typed) and the person's typed line: the same question, with one row for eve-k.
      for (const typed of [false, true]) {
        const r = (await runCommand(a, `${word} eve`, typed)) as { status?: string; say?: string; choose?: { options: Array<{ label: string; then: string }> } };
        expect(r.say, `${word} ${typed}`).toBe('No contact is named exactly "eve". Did you mean this one?');
        expect(JSON.stringify(r), `${word} ${typed}`).not.toContain("more than one contact");
        expect(r.choose?.options.map((o) => o.then), `${word} ${typed}`).toEqual(["not now", `${word} ${eveK.code}`]);
      }
    }
    expect((await loadContacts()).map((c) => [c.name, Boolean(c.blocked)])).toEqual([["eve-k", false]]);
  });

  it("\"webhook test <name>\" and \"<name> test\" are a test of a webhook that exists: they open nothing, so they need no yes; a new name does", async () => {
    const { webhookOpens } = await import("../src/webhook-command.ts");
    for (const rest of ["test github", "github test", "test", "TEST ci", "list", "off github", "stop ci"]) expect(webhookOpens(rest), rest).toBe(false);
    for (const rest of ["github", "start github", "rotate github", "testing", "github testing"]) expect(webhookOpens(rest), rest).toBe(true);
  });
});
