// Phase 4: invite links, automatic verification, names, key pinning.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { barNotice, initIdentity, newHome, nextBarNotice, startPeer, type Peer } from "./fixtures/peer.ts";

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

beforeAll(async () => {
  relay = await startRelay();
});

afterAll(async () => {
  for (const p of peers) await p.close();
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("invite links", () => {
  it("connect me with Ahmed: one link, one paste, both sides saved by name and verified", async () => {
    const mo = await person("mo", "Mohamed", "shop");
    const ahmed = await person("ahmed", "Ahmed", "api");
    const inv = await mo.p.call("create_invite", {});
    expect(inv.data.say).toBe("Send this link to the person:");
    // Short link: a static page on peerlink-cli.com; only the secret (and a relay that is not the
    // public one) after "#". No token in the path, so the website never sees anything of it.
    expect(inv.data.link).toMatch(new RegExp(`^https://peerlink-cli\\.com/i/#[A-Za-z0-9_-]{22},r=${encodeURIComponent(relay.url).replace(/[.]/g, "\\.")}$`));
    // The link shows no code or key to the user.
    expect(inv.text).not.toContain(mo.code);

    const acc = await ahmed.p.call("accept_invite", { link: inv.data.link });
    expect(acc.isError, acc.text).toBe(false);
    // Saved by the inviter's display name, with no safety number shown.
    expect(acc.data).toMatchObject({ connected: `Mohamed (${mo.code})` });
    expect(acc.text).not.toMatch(/\d{5} \d{5}/);

    // The inviter learns it in the bar (no model turn), and saves the contact under the name of the person ("Ahmed").
    expect(await barNotice(mo.home, "accepted your invite")).toBe("Ahmed accepted your invite");
    expect(mo.p.events.some((e) => e.meta.event === "invite_accepted")).toBe(false);

    const c1 = (await mo.p.call("list_contacts")).data;
    const c2 = (await ahmed.p.call("list_contacts")).data;
    expect(c1).toEqual([expect.objectContaining({ name: "Ahmed", verified: true, status: "active" })]);
    expect(c2).toEqual([expect.objectContaining({ name: "Mohamed", verified: true })]);
    expect(c1[0].safety_number).toBe(c2[0].safety_number);

    // Another spelling (Arabic for "Ahmed", "mohammed" for "Mohamed") is not an exact match: nothing is
    // sent, the candidate comes back, and it goes out only after the user picks it.
    const viaChoice = async (from: typeof mo, to: typeof ahmed, words: string, text: string) => {
      const r = await from.p.call("send_message", { contact_id: to.code, user_words: words, text });
      expect(r.data.status).toBe("no_exact_match");
      expect(r.data.candidates).toEqual([expect.objectContaining({ contact_id: to.code })]);
      await from.p.userSays();
      return from.p.call("confirm_send", { confirm_id: r.data.candidates[0].confirm_id });
    };
    const s1 = await viaChoice(mo, ahmed, "أحمد", "hello from mo");
    expect(s1.data).toMatchObject({ status: "delivered", to: `Ahmed (${ahmed.code})` });
    expect(s1.data.warning).toBeUndefined();
    await ahmed.p.waitEvent((e) => e.content === "hello from mo");
    // Ahmed's own user asks for this send (a new prompt), after Mohamed's message arrived.
    await ahmed.p.userSays();
    const s2 = await viaChoice(ahmed, mo, "mohammed", "hi mo");
    expect(s2.data).toMatchObject({ status: "delivered", to: `Mohamed (${mo.code})` });
    await mo.p.waitEvent((e) => e.content === "hi mo");

    // Single use: a second person cannot reuse the link.
    const eve = await person("eve", "Eve", "x");
    const again = await eve.p.call("accept_invite", { link: inv.data.link });
    expect(again.isError).toBe(true);
    expect(again.text).toContain("It was used, it ended, or it is not complete.");
    // The same person pastes the link again: they are told they are already connected.
    const twice = await ahmed.p.call("accept_invite", { link: inv.data.link });
    expect(twice.isError).toBe(false);
    expect(twice.data.say).toBe("You and Mohamed are connected already\n\n  To write: peerlink message mohamed: <text>");
    // A broken link from the same person (wrong token) is not "already accepted".
    const broken = String(inv.data.link).replace(/#[A-Za-z0-9_-]{6}/, "#AAAAAA");
    const bad = await ahmed.p.call("accept_invite", { link: broken });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("It was used, it ended, or it is not complete.");
  });

  it("accepted while the inviter's sessions are all closed: nothing waits as a notice; the inviter's next start connects the person, by name", async () => {
    const lina = await person("lina", "Lina", "desk");
    const omar = await person("omar2", "Omar", "app");
    const inv = await lina.p.call("create_invite", {});
    await lina.p.close();
    await new Promise((r) => setTimeout(r, 500));
    const acc = await omar.p.call("accept_invite", { link: inv.data.link });
    expect(acc.isError, acc.text).toBe(false);
    expect(String(acc.data.connected)).toContain("Lina");
    // Lina opens a session later: her helper asks the server which of her links were used, and connects Omar.
    const back = await startPeer(lina.home, "desk");
    peers.push(back);
    const until = async (ms: number) => {
      for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
        const list = JSON.stringify((await back.call("list_contacts")).data);
        if (list.includes("Omar")) return list;
      }
      throw new Error("Omar was not connected");
    };
    expect(await until(10_000)).toContain(omar.code);
    expect(await barNotice(lina.home, "accepted your invite")).toContain("Omar");
  }, 60_000);

  it("refuses a link with a changed secret, and saves nothing", async () => {
    const a = await person("fa", "Faris", "one");
    const b = await person("fb", "Bilal", "two");
    const inv = await a.p.call("create_invite", { name: "Bilal" });
    const link = String(inv.data.link);
    const tampered = link.replace(/#([A-Za-z0-9_-])/, (_m, ch: string) => `#${ch === "A" ? "B" : "A"}`);
    const r = await b.p.call("accept_invite", { link: tampered });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("does not work");
    expect((await b.p.call("list_contacts")).data).toEqual([]);
  });

  it("asks when two contacts match a name", async () => {
    const me = await person("me", "Me", "m");
    const x = await person("x1", "Ahmed Ali", "s1");
    const y = await person("x2", "Ahmed Omar", "s2");
    for (const other of [x, y]) {
      const inv = await me.p.call("create_invite", {});
      await other.p.call("accept_invite", { link: inv.data.link });
      await barNotice(me.home, "accepted your invite");
    }
    const r = await me.p.call("send_message", { contact_id: y.code, user_words: "Ahmed", text: "which ahmed?" });
    expect(r.data.status).toBe("needs_choice");
    expect(r.data.candidates.map((c: { contact: string }) => c.contact).sort()).toEqual([`Ahmed Ali (${x.code})`, `Ahmed Omar (${y.code})`]);
    const ok = await me.p.send("ahmed omar", "hi omar");
    expect(ok.data.to).toBe(`Ahmed Omar (${y.code})`);
  });

  it("refuses to send when the relay keys for a pinned contact change, and says so", async () => {
    const a = await person("ka", "Kamal", "k1");
    const b = await person("kb", "Basma", "k2");
    const inv = await a.p.call("create_invite", {});
    await b.p.call("accept_invite", { link: inv.data.link });
    await nextBarNotice(a.home, "accepted your invite");
    // Corrupt Kamal's pinned keys for Basma (as if the relay had swapped them earlier).
    const file = `${a.home}/contacts.json`;
    const cj = JSON.parse(await fs.readFile(file, "utf8"));
    cj.contacts[0].box_pk = cj.contacts[0].sign_pk;
    await fs.writeFile(file, JSON.stringify(cj));
    // Basma writes; Kamal cannot verify it with the pinned keys and finds that the relay has other keys.
    await b.p.send("Kamal", "are you there");
    const warn = await a.p.waitEvent((e) => e.meta.event === "key_change");
    expect(warn.content).toContain(`A message from Basma (${b.code}) could not be opened: Basma has new peerlink keys`);
    expect(warn.content).not.toContain("are you there"); // the unreadable message itself never reaches the session
    const s = await a.p.send("Basma", "hello");
    expect(s.isError).toBe(true);
    expect(s.text).toContain("Basma has new peerlink keys");
    expect(s.text).toContain("nothing was sent");
    // A new invite link re-verifies and clears the block.
    const inv2 = await a.p.call("command", { args: "invite basma" });
    await b.p.call("accept_invite", { link: inv2.data.link });
    await nextBarNotice(a.home, "accepted your invite");
    expect((await a.p.send("Basma", "fixed")).data.status).toBe("delivered");
  });

  it("rotate_keys: contacts get a notice signed with the old key, and messages keep working both ways", async () => {
    const a = await person("ra", "Rami", "r1");
    const b = await person("rb", "Nour", "r2");
    const inv = await a.p.call("create_invite", { name: "Nour" });
    await b.p.call("accept_invite", { link: inv.data.link });
    await barNotice(a.home, "accepted your invite");
    const before = JSON.parse(await fs.readFile(`${a.home}/identity.json`, "utf8"));
    const r = await a.p.call("rotate_keys");
    expect(r.data).toMatchObject({ rotated: true, notified: ["Nour"], failed: [] });
    const after = JSON.parse(await fs.readFile(`${a.home}/identity.json`, "utf8"));
    expect(after.code).toBe(before.code);
    expect(after.sign_pk).not.toBe(before.sign_pk);
    const note = await b.p.waitEvent((e) => e.meta.event === "key_change");
    expect(note.content).toContain(`Rami (${a.code}) made new peerlink keys`);
    expect(note.content).toContain("peerlink invite rami");
    // Relay serves the new keys. Nour cannot send to Rami until they connect again, with a new link.
    const k = await (await fetch(`${relay.url}/keys/${a.code}`)).json();
    expect(k.sign_pk).toBe(after.sign_pk);
    const blocked = await b.p.send("Rami", "after rotation");
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain("Rami has new peerlink keys");
    await b.p.userSays();
    const again = await b.p.call("create_invite", { name: "Rami" });
    await a.p.userSays();
    expect((await a.p.call("accept_invite", { link: again.data.link })).isError).toBe(false);
    await barNotice(b.home, "accepted your invite");
    expect((await b.p.send("Rami", "after rotation")).data.status).toBe("delivered");
    await a.p.waitEvent((e) => e.content === "after rotation");
    expect((await a.p.send("Nour", "me too")).data.status).toBe("delivered");
    await b.p.waitEvent((e) => e.content === "me too");
  });

  it("rotate_keys in one session: my other open session takes the new keys and still opens messages", async () => {
    const a = await person("rc", "Rana", "s1");
    const b = await person("rd", "Nader", "s2");
    const inv = await a.p.call("create_invite", { name: "Nader" });
    await b.p.call("accept_invite", { link: inv.data.link });
    await barNotice(a.home, "accepted your invite");
    const second = await startPeer(a.home, "s3");
    peers.push(second);
    expect((await a.p.call("rotate_keys")).data).toMatchObject({ rotated: true, failed: [] });
    await b.p.waitEvent((e) => e.meta.event === "key_change");
    const blocked = await b.p.send("Rana", "to the other session", { session: "s3" });
    expect(blocked.text).toContain("has new peerlink keys");
    await b.p.userSays();
    const wrong = await b.p.call("confirm_safety_number", { contact_id: a.code, safety_number: "00000 00000" });
    await b.p.call("confirm_safety_number", { contact_id: a.code, safety_number: /The number to compare is: ([\d ]+)\./.exec(wrong.text)![1]! });
    expect((await b.p.send("Rana", "to the other session", { session: "s3" })).data.status).toBe("delivered");
    await second.waitEvent((e) => e.content === "to the other session");
  });
});
