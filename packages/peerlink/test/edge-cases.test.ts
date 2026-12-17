// Edge cases of sessions, invites, contacts and sharing, in this process: real state files in a temporary
// folder, and a fake server connection (no relay, no agent).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LocalProblem } from "../src/fsutil.ts";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { keyFingerprint, keysFromB64, toB64, toB64url, ulid, utf8 } from "@peerlink/protocol";
import { deriveKey, randomBuf, secretSeal, sodiumReady } from "@peerlink/protocol/sodium";
import { INVITE_BASE } from "../src/app.ts";
import { runCommand } from "../src/command.ts";
import { allEndpoints, endpointForDir, nameEndpoint, updateEndpoint, type Endpoint } from "../src/endpoints.ts";
import { loadOrCreateIdentity, type Identity } from "../src/identity.ts";
import { RelayCallError } from "../src/relay-client.ts";
import { SessionApp, hooksOff } from "../src/session-app.ts";
import { stableSessionName } from "../src/session-name.ts";
import { REQUEST_NOTE, addReachable, loadContacts, loadState, updateContacts, updateState, type StateFile } from "../src/store.ts";

const RELAY = "https://relay.test";
const DAY = 24 * 3_600_000;
const tmp: string[] = [];
const savedEnv = { home: process.env.PEERLINK_HOME, log: process.env.PEERLINK_NOTIFY_LOG };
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
  await updateContacts((l) => void l.push({ name, code: id.code, relay: RELAY, ...id.publicKeysB64, added_at: 1, verified: "invite", first_sent_at: 1, ...extra } as never));
  return id;
}

const say = async (app: unknown, words: string): Promise<string> => String((await runCommand(app as SessionApp, words)).say);
const sends = () => ops.filter(([op]) => op === "send").length;

beforeAll(async () => {
  await sodiumReady();
  // The real path: macOS names its temp folder through a link.
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pl-edge-home-")));
  tmp.push(home);
  process.env.PEERLINK_NOTIFY_LOG = path.join(home, "notify.log");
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
  if (savedEnv.log === undefined) delete process.env.PEERLINK_NOTIFY_LOG;
  else process.env.PEERLINK_NOTIFY_LOG = savedEnv.log;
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
  it("accepted in two sessions at the same time: only one gets the name", async () => {
    const link = String((await appFor("terminal").createInvite("my-codex")).link);
    const apps = [appFor((await project("one")).id), appFor((await project("two")).id)];
    const r = await Promise.allSettled(apps.map((a) => a.acceptInvite(link)));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(String((r.find((x) => x.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/used/);
    const named = (await allEndpoints()).filter((e) => e.named);
    expect(named.map((e) => e.name)).toEqual(["my-codex"]);
    // The session knows its new name at once. The same link again: said so there, refused in the other one.
    const won = apps.find((a) => a.session === named[0]!.id)!;
    expect(won.sessionLabel).toBe("my-codex");
    expect((await won.acceptInvite(link)).say).toContain("You already accepted this link in this session");
    await expect(apps.find((a) => a !== won)!.acceptInvite(link)).rejects.toThrow(/already used/);
  });

  it("never gives a session the name of a contact, and a name that means both sends nothing", async () => {
    await contact("Sara");
    const term = appFor("terminal");
    const one = appFor((await project("one")).id);
    await expect(one.acceptInvite(String((await term.createInvite("sara")).link))).rejects.toThrow(/You have a contact named "sara"/);
    expect(Object.values((await loadState()).invites).some((i) => i.used_local)).toBe(false);
    // The contact came later than the session's name.
    expect(await nameEndpoint(one.session, "omar")).toBe("ok");
    await contact("Omar");
    await expect(runCommand(term, "message omar: hi")).rejects.toThrow(/is a contact and also one of your own sessions\. Nothing was done/);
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
  it("rename: a session in all its windows, a contact by name, and never the wrong one of the two", async () => {
    await contact("Sara");
    const e = await project("one");
    const [w1, w2] = [appFor(e.id), appFor(e.id)];
    expect(await say(w1, "rename this session to api")).toBe('This session is now called "api".');
    expect(await say(w2, "name")).toContain('This session is called "api"');
    expect(await say(w1, "rename sara to Sara Ali")).toContain('Sara is now called "Sara Ali" here');
    expect((await loadContacts()).map((c) => c.name)).toEqual(["Sara Ali"]);
    await expect(runCommand(w1, "rename nobody to x")).rejects.toThrow(/No contact is named exactly "nobody"\. Nothing was changed/);
    expect(await say(w1, "rename api to web")).toBe('This session is now called "web".');
    await expect(w1.renameSession("🎉")).rejects.toThrow(/Type the new name/);
    expect(await w1.renameSession("a".repeat(50))).toBe("a".repeat(40));
    // A named session never takes the name of a contact or of another named session.
    await nameEndpoint(e.id, "main");
    await nameEndpoint((await project("two")).id, "other");
    await expect(w1.renameSession("other")).rejects.toThrow(/already named "other"/);
    await expect(w1.renameSession("sara ali")).rejects.toThrow(/contact named "Sara Ali"/);
  });

  it("hints name a contact with the whole name, and that form works, also with a session after it", async () => {
    const sara = await contact("Sara Ali");
    await updateState((s) => addReachable(s, sara.code, `e${"a".repeat(19)}`, "My App"));
    const a = appFor((await project("one")).id);
    expect(await say(a, "status")).toContain("You can send to: sara ali/My App");
    expect(await say(a, "message sara ali/my app: hi")).toMatch(/^Sent\./);
    expect(await say(a, "message sara ali: hi again")).toMatch(/^Sent\./);
    await expect(runCommand(a, "message sara: hi")).rejects.toThrow(/Did you mean Sara Ali/);
    expect(sends()).toBe(2);
  });

  it("share: a name with 'and' in it, several names; no name shows the contacts to choose; a terminal says where to type it", async () => {
    const [x, y] = [await contact("Ali and Sons"), await contact("Omar")];
    const e = await project("one");
    const a = appFor(e.id);
    const choose = (await runCommand(a, "share")) as { choose: { options: Array<{ then: string }> } };
    expect(choose.choose.options.map((o) => o.then)).toEqual(["share ali and sons", "share omar"]);
    expect(await say(a, "share with ali and sons, omar")).toContain('Ali and Sons, Omar can now send to this session ("one")');
    expect((await allEndpoints()).find((z) => z.id === e.id)!.shares.sort()).toEqual([x.code, y.code].sort());
    expect(await say(appFor("terminal"), "share with omar")).toContain("A terminal is not a session");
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

  it("invite: no name, a code, and a coding word make no invite", async () => {
    const a = appFor((await project("one")).id);
    expect(await say(a, "add")).toBe("Type the person's name: peerlink invite <name>");
    expect(await say(a, "add pl-ABCD-EFGH")).toContain("is a peerlink code, not a name");
    expect(await say(a, "add logging")).toContain("looks like a coding task");
    expect(ops.filter(([op]) => op === "create_invite")).toHaveLength(0);
    // The word peerlink makes it clear.
    expect(await say(a, "peerlink add logging")).toContain("Invite for Logging");
  });
});

describe("accepting a link", () => {
  /** The server's answer for a link made by `who`, and that link in the long form of older versions. */
  function linkOf(who: Identity, keys = who.publicKeysB64): { link: string; relay: Record<string, unknown> } {
    const secret = randomBuf(16);
    const payload = toB64(secretSeal(utf8(JSON.stringify({ name: who.displayName, fp: who.fingerprint(), code: who.code })), deriveKey(secret, "invite")));
    return {
      link: `${INVITE_BASE}/i/${"t".repeat(22)}#k=${who.fingerprint()}.${toB64url(secret)}&r=relay.test`,
      relay: { register: async () => ({ created: false }), postSigned: async () => ({ code: who.code, ...keys, payload }) },
    };
  }

  it("an old long link works, with another name and with marks around it; in a terminal the answer says how to share a session", async () => {
    const omar = await newIdentity("Omar");
    const { link, relay } = linkOf(omar);
    const term = appFor("terminal");
    term.relayFor = () => relay;
    const text = await say(term, `accept <${link}>. as Boss`);
    expect(text).toContain("Connected with Boss.");
    expect(text).toContain("Boss cannot send to you yet. In the Claude Code or Codex session where you want Boss's messages, type: peerlink share with boss");
    expect((await loadContacts()).map((c) => [c.name, c.code, c.verified])).toEqual([["Boss", omar.code, "invite"]]);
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

  it("someone with another name accepts my link: the notice says so, and it goes to the session of the invite", async () => {
    const e = await project("one");
    const a = appFor(e.id);
    await a.createInvite("Sara");
    const [hash, inv] = Object.entries((await loadState()).invites)[0]!;
    const omar = await newIdentity("Omar");
    const payload = toB64(secretSeal(utf8(JSON.stringify({ name: "Omar", fp: keyFingerprint(keysFromB64(omar.publicKeysB64)), code: omar.code })), deriveKey(new Uint8Array(Buffer.from(inv.secret!, "base64")), "invite")));
    const r = await a.onInviteAccepted({ event: "invite_accepted", data: { token_hash: hash, code: omar.code, relay: RELAY, ...omar.publicKeysB64, payload } });
    expect(r.text).toContain('accepted your invite (their own name: "Omar"). ');
    expect(r.meta).toEqual({ for_session: e.id });
    expect((await allEndpoints()).find((x) => x.id === e.id)!.shares).toEqual([omar.code]);
  });

  /** Omar uses my newest link; the notice carries the time of the accept. */
  async function accepted(a: any, ts: number) {
    const [hash, inv] = Object.entries((await loadState()).invites)[0]!;
    const omar = await newIdentity("Omar");
    const payload = toB64(secretSeal(utf8(JSON.stringify({ name: "Omar", fp: keyFingerprint(keysFromB64(omar.publicKeysB64)), code: omar.code })), deriveKey(new Uint8Array(Buffer.from(inv.secret!, "base64")), "invite")));
    const notice = { ts, event: "invite_accepted", data: { token_hash: hash, code: omar.code, relay: RELAY, ...omar.publicKeysB64, payload } };
    return { notice, omar, run: () => a.onInviteAccepted(notice) };
  }

  it("accepted in time, read days later (the computer was off): connected", async () => {
    const a = appFor((await project("one")).id);
    await a.createInvite("Omar");
    const { run, omar } = await accepted(a, Date.now() - 50 * 3_600_000);
    await updateState((s) => void (Object.values(s.invites)[0]!.expires = Date.now() - 40 * 3_600_000));
    expect((await run()).text).toContain("Omar");
    expect((await loadContacts()).map((c) => c.code)).toEqual([omar.code]);
  });

  it("accepted after the end: not connected, and the sentence reaches the person whole", async () => {
    const a = appFor((await project("one")).id);
    await a.createInvite("Omar");
    const { run } = await accepted(a, Date.now());
    await updateState((s) => void (Object.values(s.invites)[0]!.expires = Date.now() - 1000));
    expect(await run()).toMatch(/after it expired, so peerlink did not connect them\. Make a new link/);
    expect(await loadContacts()).toEqual([]);
  });

  it("the helper stops in the middle of an accepted invite: the notice works again", async () => {
    const a = appFor((await project("one")).id);
    await a.createInvite("Omar");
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

describe("sharing", () => {
  it("offline: share and unshare apply here at once; the contact hears what is true when the connection is back", async () => {
    const sara = await contact("Sara");
    const e = await project("one");
    const a = appFor(e.id);
    online = false;
    expect(await say(a, "share with sara")).toContain("peerlink could not tell Sara now. It tells Sara when the connection is back.");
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
    await runCommand(a, "share with sara");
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
    await runCommand(a, "share with sara");
    const sent = async () => {
      const id = ulid();
      await updateState((s) => void (s.outgoing = [...(s.outgoing ?? []), { id, to: sara.code, name: "Sara", relay: RELAY, session: null, from: a.session, sent_at: Date.now() }]));
      return id;
    };
    const reaches = (id: string) => a.mayReachThisSession({ name: "Sara", code: sara.code }, { session: a.session }, { reply_to: id });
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
    expect(await say(a, "block sara")).toContain("type: peerlink unblock sara");
    expect((await allEndpoints()).flatMap((e) => e.shares)).toEqual([]);
    const st = await say(a, "status");
    expect(st).toContain("Blocked: Sara.");
    expect(st).not.toContain("Contacts: .");
    await expect(runCommand(a, "message sara: hi")).rejects.toThrow(/Sara is blocked, so nothing was done\. To undo that, type: peerlink unblock sara/);
    expect(await say(a, "unblock sara")).toContain("Sara is not blocked any more");
    expect((await loadContacts())[0]!.blocked).toBe(false);
    ops = [];
    expect(await say(a, "remove sara")).toContain("Sara is not a contact any more");
    expect(await loadContacts()).toEqual([]);
    expect(ops.map(([op]) => op)).toEqual(["block", "unblock"]);
    await expect(runCommand(a, "remove sara")).rejects.toThrow(/No contact is named "sara"/);
  });

  it("access requests: one notification, none again in the day after a deny, and an end after 7 days on both sides", async () => {
    const sara = await contact("Sara");
    const c = (await loadContacts())[0]!;
    const a = appFor((await project("one")).id);
    const asks = () => a.onControl(c, { op: "access_request" }, { id: ulid() });
    const told = () => (existsSync(path.join(home, "notify.log")) ? readFileSync(path.join(home, "notify.log"), "utf8").split("\n").filter((l) => l.includes("Sara asks")).length : 0);
    await asks();
    await asks();
    expect(told()).toBe(1);
    expect(await say(a, "deny sara")).toContain("Denied.");
    await asks();
    expect(told()).toBe(1);
    expect(await say(a, "requests")).toContain("Sara asks for access");
    await updateState((s) => {
      for (const r of s.requests_in!) r.at -= 8 * DAY;
      s.requests_out = [{ to: sara.code, name: "Sara", at: Date.now() - 8 * DAY, state: "sent" }];
    });
    const st = await say(a, "status");
    expect(st).not.toContain("Access requests:");
    expect(st).toContain("Your request to Sara: no answer in 7 days. To ask again, type: peerlink ask sara for access");
  });

  it("a contact request: listed, denied, accepted with a name; a code that did not ask is not saved", async () => {
    const kim = await newIdentity("Kim");
    answers.list_requests = () => ({ requests: [{ from_code: kim.code, n: 1, first: 1 }] });
    answers.accept_request = () => ({ moved: 1 });
    const a = appFor((await project("one")).id);
    a.relayFor = () => ({ getKeys: async () => ({ code: kim.code, ...kim.publicKeysB64 }) });
    expect(await say(a, "requests")).toContain(`peerlink accept ${kim.code} as <name>`);
    expect(await say(a, `deny ${kim.code}`)).toContain("can ask again");
    expect(await say(a, "accept pl-AAAA-AAAA as Eve")).toContain("did not ask to write to you");
    expect(await loadContacts()).toEqual([]);
    expect(await say(a, `accept ${kim.code} as Kim`)).toContain("is a contact now. Compare this safety number");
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
    await expect(runCommand(appFor((await project("one")).id), "message sara: hi")).rejects.toThrow(/type: peerlink remove sara, then: peerlink invite sara/);
  });
});

describe("status and notices", () => {
  it("status with no contacts and with many; a subfolder says that the project's own session is another one", async () => {
    const a = appFor((await project("one")).id);
    expect(await say(a, "status")).toBe(
      'This session ("one"): connected.\nWho can send to this session: nobody yet. To share it, type: peerlink share with <name>\nContacts: none yet. To invite someone, type: peerlink invite <name>',
    );
    await updateContacts((l) => void l.push(...(Array.from({ length: 25 }, (_, i) => ({ name: `P${i}`, code: `pl-AAAA-00${String(i).padStart(2, "0")}`, relay: RELAY, sign_pk: "x", box_pk: "y", added_at: 1, verified: "invite" })) as never[])));
    expect(await say(a, "status")).toMatch(/Contacts: P0, .*P19 and 5 more\./);
    await updateEndpoint(a.session, (e) => void e.shares.push("pl-AAAA-0000"));
    const sub = appFor((await project("one/packages/api")).id);
    expect(await say(sub, "status")).toContain(`Each folder is its own session: "one" (${path.join(home, "projects", "one")}) is shared with P0.`);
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
    await Promise.all(Array.from({ length: 20 }, (_, i) => updateState((s) => void (s.files_ok = [...(s.files_ok ?? []), String(i)]))));
    expect((await loadState()).files_ok).toHaveLength(20);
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
    await updateState((s) => void (s.files_in = [{ id: "F1", session: a.session, name: "a.png", state: "downloaded", told: false } as never]));
    online = false;
    await a.tellDownloads();
    expect((await loadState()).files_in![0]!.told).toBe(false);
    online = true;
    await a.tellDownloads();
    await a.tellDownloads();
    expect(ops.filter(([op]) => op === "file_done")).toHaveLength(1);
  });

  it("files off in a terminal changes nothing and says where to type it", async () => {
    await expect(runCommand(appFor("terminal"), "files off")).rejects.toThrow(/A terminal is not a session, so nothing was changed.*peerlink files off <name>/);
    expect((await loadState()).files_off).toBeUndefined();
  });
});

describe("safety numbers for a person", () => {
  it("verify shows the number; after a key change it also opens sending again", async () => {
    await contact("Sara", { key_confirm: { since: 1, kind: "rotated" } });
    const a = appFor("terminal");
    a.lastUserPromptAt = Date.now();
    await expect(runCommand(a, "message sara: hi", true)).rejects.toThrow(/type: peerlink verify sara same/);
    expect(await say(a, "verify sara")).toMatch(/new: their keys changed\):\n  [\d ]{60,}\nCompare it/);
    expect(await say(a, "verify sara same")).toBe("Confirmed. You can send to Sara again.");
    expect((await loadContacts())[0]).toMatchObject({ verified: "compared" });
    expect((await loadContacts())[0]!.key_confirm).toBeUndefined();
  });
});

describe("what status tells", () => {
  it("open invites, messages that wait, and (in a terminal) which session is shared with whom", async () => {
    const sara = await contact("Sara");
    const e = await project("one");
    await updateEndpoint(e.id, (x) => void x.shares.push(sara.code));
    const a = appFor(e.id);
    await a.createInvite("Omar");
    await updateState((s) => void (s.held = [{ id: "M1", key: sara.code, name: "Sara", content: "x", meta: { kind: "peer" }, at: Date.now(), session: e.id }]));
    const here = await say(a, "status");
    expect(here).toMatch(/Invite for Omar: not used yet \(it works for 24 more h\)\./);
    expect(here).toContain("1 message waits here. To read it, ask: read my peerlink messages");
    expect(await say(appFor("terminal"), "status")).toContain(`Your session "one" (${e.dir}) is shared with Sara.`);
  });

  it("a project folder with an Arabic name keeps it", async () => {
    expect((await project("متجر")).name).toBe("متجر");
    expect((await project("My Shop")).name).toBe("my-shop");
  });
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
