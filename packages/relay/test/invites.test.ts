import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { fromB64, fromUtf8, openSealBox, type SystemPlain } from "@peerlink/protocol";
import { keyShard } from "../src/shards.ts";
import { sha256Hex } from "../src/util.ts";
import type { Directory } from "../src/directory.ts";
import { ORIGIN, call, connect, newClient, peerEnvelope, register, signedPost, type Frame } from "./helpers.ts";

function openSystem(f: Frame, c: { boxPk: Uint8Array; boxSk: Uint8Array }): SystemPlain {
  return JSON.parse(fromUtf8(openSealBox(fromB64((f.env as { ciphertext: string }).ciphertext), c.boxPk, c.boxSk))) as SystemPlain;
}

const PREVIEW_BOTS = [
  "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
  "Slack-ImgProxy (+https://api.slack.com/robots)",
  "WhatsApp/2.23.20.0 A",
  "facebookexternalhit/1.1",
  "TelegramBot (like TwitterBot)",
];

async function setup() {
  const a = newClient();
  const b = newClient();
  await register(a);
  await register(b);
  const ac = await connect(a, "main");
  const r = await ac.req("create_invite", { payload: "d4bfcfb868f14f310ac9188c9b665d9300a07ee18911b8c39e18ef693b10ebc8", expires_in_hours: 24 });
  expect(r.ok).toBe(true);
  return { a, b, ac, token: (r.data as { token: string }).token };
}

describe("invites", () => {
  it("serves no invite page: a link opens a static page elsewhere, and visiting /i/<token> here changes nothing", async () => {
    const { b, ac, token } = await setup();
    for (const ua of PREVIEW_BOTS) {
      for (const method of ["GET", "HEAD"]) {
        const res = await call(`/i/${token}`, { method, headers: { "user-agent": ua } });
        expect(res.status, `${method} ${ua}`).toBe(404);
      }
    }
    // An unknown token gets the same answer: visiting cannot test whether a token exists.
    const fake = await call("/i/AAAAAAAAAAAAAAAAAAAAAA");
    expect(fake.status).toBe(404);
    // The token still works after all those visits.
    const acc = await signedPost(b, "/invite/accept", { token, relay: ORIGIN, payload: "2519debb7fcc0331cfc8ec2f3f99a0b914a2032f2ae94463dbfd4a37947eed77" });
    expect(acc.status).toBe(200);
    ac.close();
  });

  it("the same person accepts again (the first answer was lost): the same answer and one notice; nobody else can", async () => {
    const { a, b, ac, token } = await setup();
    const body = { token, relay: ORIGIN, payload: "2519debb7fcc0331cfc8ec2f3f99a0b914a2032f2ae94463dbfd4a37947eed77" };
    const first = (await (await signedPost(b, "/invite/accept", body)).json()) as { code: string };
    const again = await signedPost(b, "/invite/accept", body, Date.now() + 1);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(first);
    const other = newClient();
    await register(other);
    expect((await signedPost(other, "/invite/accept", body)).status).toBe(410);
    expect(openSystem(await ac.next((f) => f.t === "env"), a).data).toMatchObject({ code: b.code });
    expect(ac.frames.filter((f) => f.t === "env")).toHaveLength(0);
    // Removed since then: the old link does not bring the person back.
    await ac.req("block", { code: b.code });
    expect((await signedPost(b, "/invite/accept", body, Date.now() + 2)).status).toBe(410);
    ac.close();
  });

  it("accepts in one signed request, adds both contacts, tells the inviter, and is single-use", async () => {
    const { a, b, ac, token } = await setup();
    const acc = await signedPost(b, "/invite/accept", { token, relay: ORIGIN, payload: "2519debb7fcc0331cfc8ec2f3f99a0b914a2032f2ae94463dbfd4a37947eed77" });
    const j = (await acc.json()) as { code: string; payload: string };
    expect(j.code).toBe(a.code);
    expect(j.payload).toBe("d4bfcfb868f14f310ac9188c9b665d9300a07ee18911b8c39e18ef693b10ebc8");
    const notice = await ac.next((f) => f.t === "env");
    const plain = openSystem(notice, a);
    expect(plain.event).toBe("invite_accepted");
    expect(plain.data).toMatchObject({ code: b.code, payload: "2519debb7fcc0331cfc8ec2f3f99a0b914a2032f2ae94463dbfd4a37947eed77", relay: ORIGIN });
    // Both directions arrive at once (no contact request; the answer does not say if the other side is open).
    const bc = await connect(b, "work");
    expect(((await ac.req("send", { env: peerEnvelope(a, b, "hi b") })).data as { status: string }).status).toBe("queued");
    expect(((await bc.req("send", { env: peerEnvelope(b, a, "hi a") })).data as { status: string }).status).toBe("queued");
    // Single use.
    const c = newClient();
    await register(c);
    const again = await signedPost(c, "/invite/accept", { token, relay: ORIGIN, payload: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881" });
    expect(again.status).toBe(410);
    ac.close();
    bc.close();
  });

  it("takes a token the client chose (derived from the link secret), refuses a bad or used one", async () => {
    const a = newClient();
    const b = newClient();
    await register(a);
    await register(b);
    const ac = await connect(a, "main");
    const token = "AbCdEfGhIjKlMnOpQrStUv";
    const r = await ac.req("create_invite", { payload: "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940", expires_in_hours: 24, token });
    expect(r.ok).toBe(true);
    expect((r.data as { token: string }).token).toBe(token);
    const again = await ac.req("create_invite", { payload: "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940", token });
    expect(again.ok).toBe(false);
    expect(JSON.stringify(again)).toContain("in use");
    const bad = await ac.req("create_invite", { payload: "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940", token: "short" });
    expect(bad.ok).toBe(false);
    const acc = await signedPost(b, "/invite/accept", { token, relay: ORIGIN, payload: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881" });
    expect(acc.status).toBe(200);
  });

  it("refuses an expired invite, an unsigned accept, and your own invite", async () => {
    const { a, b, ac, token } = await setup();
    const unsigned = await call("/invite/accept", { method: "POST", body: JSON.stringify({ token, relay: ORIGIN, payload: "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940" }) });
    expect(unsigned.status).toBe(401);
    await runInDurableObject(env.DIRECTORY.getByName(keyShard(await sha256Hex(token))), async (_i: Directory, state) => {
      state.storage.sql.exec("UPDATE invites SET expires = ?", Date.now() - 1000);
    });
    const expired = await signedPost(b, "/invite/accept", { token, relay: ORIGIN, payload: "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940" });
    expect(expired.status).toBe(410);
    ac.close();
  });

  it("your own invite, accepted in another of your sessions: refused as before, and used up (nobody else can accept it)", async () => {
    const { a, b, ac, token } = await setup();
    const own = await signedPost(a, "/invite/accept", { token, relay: ORIGIN, payload: "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940" });
    expect(own.status).toBe(400);
    const later = await signedPost(b, "/invite/accept", { token, relay: ORIGIN, payload: "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940" });
    expect(later.status).toBe(410);
    ac.close();
  });
});

