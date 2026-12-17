// Contacts on different relays. The invite link carries the relay host.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { nextBarNotice, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

let r1: LocalRelay;
let r2: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];

beforeAll(async () => {
  r1 = await startRelay();
  r2 = await startRelay();
});

afterAll(async () => {
  for (const p of peers) await p.close();
  await r1?.dispose();
  await r2?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("two relays", () => {
  it("an invite from relay 1 connects a user of relay 2; messages and receipts flow both ways", async () => {
    const ha = await newHome("x1");
    const hb = await newHome("x2");
    homes.push(ha, hb);
    initIdentity(ha, r1.url, "Amal");
    initIdentity(hb, r2.url, "Badr");
    const a = await startPeer(ha, "one");
    const b = await startPeer(hb, "two");
    peers.push(a, b);
    const inv = await a.call("create_invite", { name: "Badr" });
    expect(inv.data.link.startsWith("https://peerlink-cli.com/i/")).toBe(true);
    expect(inv.data.link.endsWith(`,r=${encodeURIComponent(r1.url)}`)).toBe(true);
    const acc = await b.call("accept_invite", { link: inv.data.link });
    expect(acc.isError, acc.text).toBe(false);
    await nextBarNotice(a.home);
    const ca = (await a.call("list_contacts")).data[0];
    const cb = (await b.call("list_contacts")).data[0];
    expect(ca.relay).toBe(new URL(r2.url).host);
    expect(cb.relay).toBe(new URL(r1.url).host);
    // Each name says from which other server it comes.
    const badr = `Badr@${new URL(r2.url).host.replace(":", "-")}`;
    expect([ca.name, cb.name]).toEqual([badr, `Amal@${new URL(r1.url).host.replace(":", "-")}`]);
    // Amal (relay 1) -> Badr (relay 2), through Badr's relay.
    const s1 = await a.send(badr, "across relays");
    expect(s1.data.status).toBe("delivered");
    const e1 = await b.waitEvent((e) => e.content === "across relays");
    // Badr replies -> Amal's relay.
    expect((await b.reply(e1.meta.msg_id, "got it")).data.status).toBe("delivered");
    await a.waitEvent((e) => e.content === "got it");
    // Encrypted receipts come back across relays; the reply marks the message "replied".
    await new Promise((r) => setTimeout(r, 300));
    const st = await a.call("message_status", { message_id: s1.data.msg_id });
    expect(st.data.messages[0].timeline.map((e: { state: string }) => e.state)).toEqual(expect.arrayContaining(["sent", "delivered", "replied"]));
  });
});
