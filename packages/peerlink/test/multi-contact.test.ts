// One session, many contacts: labeled messages, live status per session, presence privacy,
// and one message to several contacts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];

async function person(label: string, display: string, session: string): Promise<{ p: Peer; home: string; code: string }> {
  const home = await newHome(label);
  homes.push(home);
  const code = initIdentity(home, relay.url, display);
  const p = await startPeer(home, session);
  peers.push(p);
  return { p, home, code };
}

async function connect(a: { p: Peer }, b: { p: Peer }, name: string): Promise<void> {
  const inv = await a.p.call("create_invite", { name });
  await b.p.call("accept_invite", { link: inv.data.link });
  await a.p.waitEvent((e) => e.meta.event === "invite_accepted");
}

let me: Awaited<ReturnType<typeof person>>;
let sara: Awaited<ReturnType<typeof person>>;
let dan: Awaited<ReturnType<typeof person>>;

beforeAll(async () => {
  relay = await startRelay();
  me = await person("me", "Mona", "mona-app");
  sara = await person("sara", "Sara", "sara-app");
  dan = await person("dan", "Dan", "dan-app");
  await connect(me, sara, "Sara");
  await connect(me, dan, "Dan");
});

afterAll(async () => {
  for (const p of peers) await p.close();
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("several contacts from one session", () => {
  it("one message to two contacts: full list and a yes first; both reply at the same moment; each reply is labeled with its sender", async () => {
    const r = await me.p.call("send_message", { contact_ids: [sara.code, dan.code], user_words: "Sara and Dan", text: "standup in 5?" });
    expect(r.data.status).toBe("needs_confirmation");
    expect(r.data.to).toEqual([`Sara (${sara.code})`, `Dan (${dan.code})`]);
    expect((await me.p.call("confirm_send", { confirm_id: r.data.confirm_id })).isError).toBe(true); // no yes yet
    await me.p.userSays();
    const sent = await me.p.call("confirm_send", { confirm_id: r.data.confirm_id });
    expect(sent.data).toMatchObject({ sent_to: 2, of: 2 });
    const [toSara, toDan] = sent.data.results as Array<{ status: string; to: string; msg_id: string }>;
    expect(toSara).toMatchObject({ status: "delivered", to: `Sara (${sara.code})` });
    expect(toDan).toMatchObject({ status: "delivered", to: `Dan (${dan.code})` });
    expect(toSara!.msg_id).not.toBe(toDan!.msg_id); // each gets its own encrypted copy

    // Each copy is labeled with the sender's name, code and session.
    const atSara = await sara.p.waitEvent((e) => e.content === "standup in 5?");
    const atDan = await dan.p.waitEvent((e) => e.content === "standup in 5?");
    for (const e of [atSara, atDan]) expect(e.meta).toMatchObject({ kind: "peer", from_name: "Mona", from_code: me.code, session: "mona-app" });
    expect(atSara.meta.msg_id).toBe(toSara!.msg_id);
    expect(atDan.meta.msg_id).toBe(toDan!.msg_id);

    // Both answer at the same moment.
    await Promise.all([sara.p.reply(atSara.meta.msg_id, "yes from sara"), dan.p.reply(atDan.meta.msg_id, "yes from dan")]);
    const a = await me.p.waitEvent((e) => e.content === "yes from sara");
    const b = await me.p.waitEvent((e) => e.content === "yes from dan");
    expect(a.meta).toMatchObject({ from_name: "Sara", from_code: sara.code, session: "sara-app", reply_to: toSara!.msg_id });
    expect(b.meta).toMatchObject({ from_name: "Dan", from_code: dan.code, session: "dan-app", reply_to: toDan!.msg_id });

    // Each person has their own timeline, in the same group.
    const all = (await me.p.call("message_status", { limit: 10 })).data.messages;
    for (const m of [toSara!, toDan!]) {
      const st = all.find((x: { message_id: string }) => x.message_id === m.msg_id);
      expect(st.timeline.map((e: { state: string }) => e.state)).toEqual(expect.arrayContaining(["sent", "delivered", "replied"]));
    }
    expect(new Set(all.filter((x: { message_id: string }) => [toSara!.msg_id, toDan!.msg_id].includes(x.message_id)).map((x: { group?: string }) => x.group)).size).toBe(1);
  });

  it("a contact with two open sessions shows both in list_contacts, by session name, with live status; a closed one shows last_seen", async () => {
    const bob = await person("bob", "Bob", "bob-api");
    const bob2 = await startPeer(bob.home, "bob-web");
    peers.push(bob2);
    await connect(me, bob, "Bob");
    const entry = (await me.p.call("list_contacts")).data.find((c: { contact_id: string }) => c.contact_id === bob.code);
    const byName = Object.fromEntries(entry.sessions.map((s: { session: string; status: string }) => [s.session, s.status]));
    expect(byName).toEqual({ "bob-api": "online", "bob-web": "online" });
    await bob2.close();
    await new Promise((r) => setTimeout(r, 1000));
    const after = (await me.p.call("list_contacts")).data.find((c: { contact_id: string }) => c.contact_id === bob.code);
    const web = after.sessions.find((s: { session: string }) => s.session === "bob-web");
    expect(web.status).toBe("closed");
    expect(Date.parse(web.last_seen)).toBeGreaterThan(Date.now() - 60_000);
    expect(after.sessions.find((s: { session: string }) => s.session === "bob-api").status).toBe("online");
  });
});

describe("presence privacy", () => {
  it("a stranger with a pending request cannot read my status or my sessions", async () => {
    const eve = await person("eve", "Eve", "eve-app");
    await eve.p.call("save_contact", { name: "Mona", code: me.code });
    expect((await eve.p.send("Mona", "hello, can we talk?")).data.status).toBe("request_sent");
    const st = await eve.p.call("get_status", { contact: "Mona" });
    expect(st.data.sessions.every((s: { status: string }) => s.status === "unknown")).toBe(true);
    const listed = (await eve.p.call("list_contacts")).data.find((c: { contact_id: string }) => c.contact_id === me.code);
    expect(listed.sessions).toEqual([{ status: "hidden" }]);
    const sess = await eve.p.call("list_sessions", { contact: "Mona" });
    expect(sess.isError).toBe(true);
    expect(sess.text).toContain("not an accepted contact");
  });

  it("invisible: contacts see nothing about my sessions, and I can still send and receive", async () => {
    expect((await me.p.call("set_status_sharing", { mode: "invisible" })).data.share_status).toBe("invisible");
    const seen = (await sara.p.call("list_contacts")).data.find((c: { contact_id: string }) => c.contact_id === me.code);
    expect(seen.sessions).toEqual([{ status: "hidden" }]);
    expect((await sara.p.call("list_sessions", { contact: "Mona" })).data.sessions).toEqual([]);
    expect((await sara.p.send("Mona", "are you there?")).data.status).toBe("delivered");
    await me.p.waitEvent((e) => e.content === "are you there?");
    expect((await me.p.send("Sara", "yes, quietly")).data.status).toBe("delivered");
    await sara.p.waitEvent((e) => e.content === "yes, quietly");
    // Two open sessions while invisible: the sender gets no list of sessions; the most recent one gets it.
    const me2 = await startPeer(me.home, "mona-web");
    peers.push(me2);
    const two = await sara.p.send("Mona", "which session gets this?");
    expect(two.data.status).toBe("delivered");
    expect(two.data.options).toBeUndefined();
    await me2.close();
    expect((await me.p.call("set_status_sharing", { mode: "contacts" })).data.share_status).toBe("contacts");
    const back = (await sara.p.call("list_contacts")).data.find((c: { contact_id: string }) => c.contact_id === me.code);
    // Visible again (her live status: "working" here, since her last prompt started a turn).
    const app = back.sessions.find((x: { session: string }) => x.session === "mona-app");
    expect(["online", "working"]).toContain(app.status);
    expect(back.sessions.find((x: { session: string }) => x.session === "mona-web").status).toBe("closed");
  });
});
