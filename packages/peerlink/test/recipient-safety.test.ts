// Recipient safety: unique contact names, no guessing, confirmation before risky sends,
// key changes that block sending, and envelopes routed to the wrong mailbox.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { keysFromB64 } from "@peerlink/protocol";
import { contactSafety } from "../src/store.ts";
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

/** Connect `a` with `b`; `a` saves `b` under `name`. */
async function connect(a: { p: Peer }, b: { p: Peer }, name: string): Promise<void> {
  const inv = await a.p.call("create_invite", { name });
  await b.p.call("accept_invite", { link: inv.data.link });
  await nextBarNotice(a.p.home);
}

const quiet = (ms = 800) => new Promise((r) => setTimeout(r, ms));

let me: Awaited<ReturnType<typeof person>>;
let sara: Awaited<ReturnType<typeof person>>;
let sarah: Awaited<ReturnType<typeof person>>;

beforeAll(async () => {
  relay = await startRelay();
  me = await person("me", "Me", "me-app");
  sara = await person("sara", "Sara", "sara-app");
  sarah = await person("sarah", "Sarah", "sarah-app");
  await connect(me, sara, "Sara");
  await connect(me, sarah, "Sarah");
});

afterAll(async () => {
  for (const p of peers) await p.close();
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("unique contact names", () => {
  it("two contacts never share a name; a clash gets a number", async () => {
    const save = await me.p.call("save_contact", { name: "SARA", code: sarah.code });
    expect(save.isError).toBe(true);
    // An invite accepted from another "Sara": the next free name, and the answer says it.
    const other = await person("sara2", "Sara", "s2");
    const inv = await other.p.call("create_invite", {});
    const acc = await me.p.call("accept_invite", { link: inv.data.link });
    expect(acc.data.connected).toBe(`Sara-2 (${other.code})`);
    expect(acc.data.say).toContain("(You have another contact named Sara, so this one is Sara-2 here.)");
    expect(await nextBarNotice(other.p.home)).toBe("Me accepted your invite");
    await me.p.userSays();
    expect((await me.p.call("command", { args: "remove sara-2" })).text).toContain("not a contact any more");
  });
});

describe("no guessing", () => {
  it("two contacts with similar names (Sara, Sarah): nothing is sent, both come back for the user to choose", async () => {
    const r = await me.p.call("send_message", { contact_id: sara.code, user_words: "sara", text: "lunch at 1?" });
    expect(r.data.status).toBe("needs_choice");
    expect(r.data.candidates.map((c: { contact: string }) => c.contact).sort()).toEqual([`Sara (${sara.code})`, `Sarah (${sarah.code})`]);
    expect(r.data.note).toContain("Nothing was sent");
    await quiet();
    expect(sara.p.events.concat(sarah.p.events).filter((e) => e.content.includes("lunch"))).toHaveLength(0);
    // find_contact gives the same answer: not one exact match, ask the user.
    const f = await me.p.call("find_contact", { words: "Sara" });
    expect(f.data.exact).toHaveLength(1);
    expect(f.data.similar).toHaveLength(1);
    expect(f.data.note).toContain("Never pick one yourself");
    // The user chooses Sarah in the chat: only then the message goes, and only to Sarah.
    const pick = r.data.candidates.find((c: { contact_id: string }) => c.contact_id === sarah.code);
    expect((await me.p.call("confirm_send", { confirm_id: pick.confirm_id })).isError).toBe(true); // no answer yet
    // "Yes" does not say which one; the name does.
    await me.p.userSays("yes");
    expect((await me.p.call("confirm_send", { confirm_id: pick.confirm_id })).isError).toBe(true);
    await me.p.userSays("Sarah please");
    const sent = await me.p.call("confirm_send", { confirm_id: pick.confirm_id });
    expect(sent.data).toMatchObject({ status: "delivered", to: `Sarah (${sarah.code})` });
    await sarah.p.waitEvent((e) => e.content === "lunch at 1?");
    await quiet(400);
    expect(sara.p.events.filter((e) => e.content.includes("lunch"))).toHaveLength(0);
    // The other candidate's confirm_id is gone with the choice.
    const other = r.data.candidates.find((c: { contact_id: string }) => c.contact_id === sara.code);
    expect((await me.p.call("confirm_send", { confirm_id: other.confirm_id })).isError).toBe(true);
  });

  it("the person types the whole name themselves: Sara means Sara, also when there is a Sarah", async () => {
    const typed = (args: string) => me.p.signal({ event: "RunCommand", args, prefixed: true }) as Promise<{ handled: boolean; say: string }>;
    await me.p.signal({ event: "Stop" });
    const first = await typed("message sara: typed to sara");
    expect(first.handled).toBe(true);
    if (/Send it\?/.test(first.say)) await typed("yes");
    await sara.p.waitEvent((e) => e.content === "typed to sara");
    await quiet(400);
    expect(sarah.p.events.filter((e) => e.content.includes("typed to"))).toHaveLength(0);
    // A name that only looks like one: nothing is sent, and the sentence names the contacts.
    expect((await typed("message sarra: hi")).say).toMatch(/Nothing was done/);
    expect((await typed("message zainab: hi")).say).toMatch(/Zainab is not a contact yet.*peerlink invite/);
  });

  it("send_message takes a contact ID, never free text; words that match no contact exactly send nothing", async () => {
    const free = await me.p.call("send_message", { contact_id: "Sara", user_words: "Sara", text: "hi" });
    expect(free.isError).toBe(true);
    expect(free.text).toContain("is not the ID of a saved contact");
    const none = await me.p.call("send_message", { contact_id: sara.code, user_words: "Zainab", text: "hi" });
    expect(none.data.status).toBe("no_exact_match");
    expect(none.data.candidates).toEqual([]);
    // Words that name another contact exactly: nothing is sent to the ID that was passed.
    const wrong = await me.p.call("send_message", { contact_id: sara.code, user_words: "Me", text: "hi" });
    expect(wrong.data.status).toBe("no_exact_match");
    await quiet();
    expect(sara.p.events.filter((e) => e.content === "hi")).toHaveLength(0);
  });
});

describe("confirm before sending (three cases only)", () => {
  it("first message, code blocks, file contents and long text wait for the user's yes; other messages go at once", async () => {
    const dan = await person("dan", "Dan", "dan-app");
    await connect(me, dan, "Dan");
    // First message ever to Dan.
    const first = await me.p.call("send_message", { contact_id: dan.code, user_words: "Dan", text: "hello Dan\nsecond line\nthird line\nfourth line" });
    expect(first.data).toMatchObject({ status: "needs_confirmation", to: `Dan (${dan.code})`, reasons: ["it is the first message to this contact"] });
    expect(first.data.preview).toBe("hello Dan\nsecond line\nthird line\n…");
    expect(first.data.say).toBe("This is your first message to Dan, so it waits for your OK:\n> hello Dan\n> second line\n> third line\n> …\n\nDan used your invite link just now. Is this the person you sent it to? If not, type no, then: peerlink remove dan\n\nSend it? (yes or no)");
    const early = await me.p.call("confirm_send", { confirm_id: first.data.confirm_id });
    expect(early.isError).toBe(true);
    expect(early.text).toContain("The user has not said yes to this.");
    await me.p.userSays();
    expect((await me.p.call("confirm_send", { confirm_id: first.data.confirm_id })).data.status).toBe("delivered");
    // Used once.
    expect((await me.p.call("confirm_send", { confirm_id: first.data.confirm_id })).isError).toBe(true);
    // A normal second message goes at once.
    const plain = await me.p.call("send_message", { contact_id: dan.code, user_words: "Dan", text: "the build is green" });
    expect(plain.data).toMatchObject({ status: "delivered", to: `Dan (${dan.code})` });
    // Code block, file contents, long text.
    for (const [text, reason] of [
      ["here:\n```\nnpm test\n```", "it contains a code block"],
      ["diff --git a/x b/x\n--- a/x\n+++ b/x", "it contains file contents"],
      ["x".repeat(2001), "it is long: 2 KB, 1 line"],
    ] as const) {
      const r = await me.p.call("send_message", { contact_id: dan.code, user_words: "dan", text });
      expect(r.data.status).toBe("needs_confirmation");
      expect(r.data.reasons).toContain(reason);
    }
  });
});

describe("key changes", () => {
  it("a changed key blocks every send to that contact with a clear message, until the user confirms the new safety number", async () => {
    const ken = await person("ken", "Ken", "ken-app");
    await connect(me, ken, "Ken");
    expect((await me.p.send("Ken", "before")).data.status).toBe("delivered");
    expect((await ken.p.call("rotate_keys")).data.rotated).toBe(true);
    const note = await me.p.waitEvent((e) => e.meta.event === "key_change");
    expect(note.content).toContain(`Ken (${ken.code}) made new peerlink keys`);
    const blocked = await me.p.call("send_message", { contact_id: ken.code, user_words: "Ken", text: "after" });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain("Ken has new peerlink keys (a new computer, or new keys made by hand), so nothing was sent. To connect again, make a new link for Ken: peerlink invite ken");
    // A wrong number, or no answer from the user, keeps the block.
    expect((await me.p.call("confirm_safety_number", { contact_id: ken.code, safety_number: "11111 22222 33333 44444 55555 66666 77777 88888 99999 00000 11111 22222" })).isError).toBe(true);
    const mine = JSON.parse(await fs.readFile(`${me.home}/identity.json`, "utf8")) as { sign_pk: string; box_pk: string };
    const theirs = JSON.parse(await fs.readFile(`${ken.home}/identity.json`, "utf8")) as { sign_pk: string; box_pk: string };
    const sn = contactSafety(theirs, keysFromB64(mine));
    expect((await me.p.call("confirm_safety_number", { contact_id: ken.code, safety_number: sn })).isError).toBe(true);
    await me.p.userSays();
    expect((await me.p.call("confirm_safety_number", { contact_id: ken.code, safety_number: sn })).data.note).toContain("Confirmed");
    expect((await me.p.call("send_message", { contact_id: ken.code, user_words: "Ken", text: "after" })).data.status).toBe("delivered");
    await ken.p.waitEvent((e) => e.content === "after");
  });
});

describe("wrong mailbox", () => {
  it("an envelope the relay routes to the wrong mailbox is rejected, and nothing reaches the session", async () => {
    const { sodiumReady } = await import("@peerlink/protocol/sodium");
    const { PeerApp } = await import("../src/app.ts");
    await sodiumReady();
    const saved = process.env.PEERLINK_HOME;
    // The sender (me) builds a real envelope for Sara.
    process.env.PEERLINK_HOME = me.home;
    const sender = new PeerApp({ session: "me-test", notify: async () => {} });
    await sender.start();
    const keys = (await (await fetch(`${relay.url}/keys/${sara.code}`)).json()) as { sign_pk: string; box_pk: string };
    const env = sender.buildPeer({ code: sara.code, box_pk: keys.box_pk, relay: relay.url }, { text: "for Sara only", hop: 0 }, null);
    // Sarah's helper receives it: once as relayed (addressed to Sara), once with the address rewritten to Sarah.
    process.env.PEERLINK_HOME = sarah.home;
    const pushed: string[] = [];
    const receiver = new PeerApp({ session: "sarah-test", notify: async (content) => void pushed.push(content), log: () => {} });
    await receiver.start();
    await receiver.handleEnvelope(1_000_001, env);
    await receiver.handleEnvelope(1_000_002, { ...env, id: `${env.id.slice(0, -1)}Z`, to: sarah.code });
    expect(pushed).toEqual([]);
    await sender.stop();
    await receiver.stop();
    if (saved === undefined) delete process.env.PEERLINK_HOME;
    else process.env.PEERLINK_HOME = saved;
    await quiet(300);
    expect(sarah.p.events.filter((e) => e.content.includes("for Sara only"))).toHaveLength(0);
  });
});
