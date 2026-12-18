// One session, many contacts: labeled messages, live status per session, presence privacy,
// and one message to several contacts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { nextBarNotice, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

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
  await nextBarNotice(a.p.home);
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
  it("one message to two contacts: at once when the words name exactly them, else the full list first; both reply at the same moment; each reply is labeled with its sender", async () => {
    const r = await me.p.call("send_message", { contact_ids: [sara.code, dan.code], user_words: "the team", text: "standup in 4?" });
    expect(r.data.status).toBe("needs_confirmation");
    expect(r.data.to).toEqual([`Sara (${sara.code})`, `Dan (${dan.code})`]);
    expect((await me.p.call("confirm_send", { confirm_id: r.data.confirm_id })).isError).toBe(true); // no yes yet
    await me.p.userSays();
    expect((await me.p.call("confirm_send", { confirm_id: r.data.confirm_id })).data).toMatchObject({ sent_to: 2, of: 2 });
    const sent = await me.p.call("send_message", { contact_ids: [sara.code, dan.code], user_words: "Sara and Dan", text: "standup in 5?" });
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
    // One text starts one turn (M4 of the fourth review): the other reply comes when the turn of the first one has ended.
    const first = await me.p.waitEvent((e) => e.content === "yes from sara" || e.content === "yes from dan");
    await me.p.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: first.meta.from_name, exact: true, msg_ids: [first.meta.msg_id!] });
    await me.p.signal({ event: "Stop" });
    const second = await me.p.waitEvent((e) => e.content === (first.content === "yes from sara" ? "yes from dan" : "yes from sara"));
    const [a, b] = first.content === "yes from sara" ? [first, second] : [second, first];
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

  it("sessions are private: list_contacts never shows a contact's sessions (not the names, not the count)", async () => {
    const bob = await person("bob", "Bob", "bob-api");
    const bob2 = await startPeer(bob.home, "bob-web");
    peers.push(bob2);
    await connect(me, bob, "Bob");
    const entry = (await me.p.call("list_contacts")).data.find((c: { contact_id: string }) => c.contact_id === bob.code);
    expect(entry.sessions).toEqual([{ status: "hidden" }]);
    expect(JSON.stringify(entry)).not.toMatch(/bob-api|bob-web/);
    await bob2.close();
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
    // list_sessions says what list_contacts says (588b6145): nothing of my sessions.
    const sess = await eve.p.call("list_sessions", { contact: "Mona" });
    expect([sess.isError, sess.data?.sessions], sess.text).toEqual([false, [{ status: "hidden" }]]);
  });

  it("invisible: contacts see nothing about my sessions, and I can still send and receive", async () => {
    expect((await me.p.call("set_status_sharing", { mode: "invisible" })).data.share_status).toBe("invisible");
    const seen = (await sara.p.call("list_contacts")).data.find((c: { contact_id: string }) => c.contact_id === me.code);
    expect(seen.sessions).toEqual([{ status: "hidden" }]);
    expect((await sara.p.call("list_sessions", { contact: "Mona" })).data.sessions).toEqual([{ status: "hidden" }]);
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
    // Sessions stay private for contacts whatever the sharing mode.
    expect(back.sessions).toEqual([{ status: "hidden" }]);
  });
});
