// One person's entry of a share list (step 3b): the session's name and the row, sealed by the owner's helper with the pair's
// key. A server that keeps the list cannot open it, and cannot move it: the session's id, the owner's code and the reader's
// code are inside the seal. (Attacker audit N7.)
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fromB64, toB64 } from "@peerlink/protocol";
import { boxBeforeNm, boxDecryptAfterNm, boxEncryptAfterNmWith, genBoxKeyPair, sodiumReady } from "@peerlink/protocol/sodium";

let home = "";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let app: any;
const sara = { code: "pl-SARA-0001", box: null as unknown as { pk: Uint8Array; sk: Uint8Array } };

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-share-entry-"));
  process.env.PEERLINK_HOME = home;
  await sodiumReady();
  sara.box = genBoxKeyPair();
  const { loadOrCreateIdentity } = await import("../src/identity.ts");
  const { PeerApp } = await import("../src/app.ts");
  app = new PeerApp({ session: "main", notify: async () => {}, log: () => {} });
  app.identity = (await loadOrCreateIdentity({ relay: "https://relay.test", displayName: "Ali" })).identity;
});
afterAll(async () => {
  delete process.env.PEERLINK_HOME;
  await fs.rm(home, { recursive: true, force: true });
});

const saraContact = () => ({ code: sara.code, box_pk: toB64(sara.box.pk) });
/** What Sara's helper reads inside an entry that Ali sealed for her. */
function saraOpens(sealed: string): Record<string, unknown> | null {
  const all = fromB64(sealed);
  const pt = boxDecryptAfterNm(all.subarray(24), all.subarray(0, 24), boxBeforeNm(app.identity.boxPk, sara.box.sk));
  return pt ? (JSON.parse(new TextDecoder().decode(pt)) as Record<string, unknown>) : null;
}

describe("a sealed entry of a share list", () => {
  it("holds the session's id, the owner's code and the reader's code; the same words for two sessions give two entries", () => {
    const one = app.sealShare(saraContact(), "ep-session-one-0001", "payments", "always");
    expect(saraOpens(one)).toEqual({ s: "ep-session-one-0001", o: app.identity.code, r: sara.code, n: "payments", a: "always" });
    // (The seal is the same for the same words: the server sees "nothing changed". Two sessions are two texts.)
    expect(app.sealShare(saraContact(), "ep-session-one-0001", "payments", "always")).toBe(one);
    expect(app.sealShare(saraContact(), "ep-session-two-0002", "payments", "always")).not.toBe(one);
  });

  it("opens only for its own session, from its owner, for its reader: moved to another session or given back to its owner, it is no entry", () => {
    const mine = app.sealShare(saraContact(), "ep-session-one-0001", "payments", null);
    // Ali's helper reads an entry "from Sara": Ali's own entry for Sara, given back by a server, opens with the pair's key,
    // but its owner is Ali, so it is refused.
    expect(app.openShare(saraContact(), "ep-session-one-0001", mine)).toBeNull();
    // Sara's own entry for Ali opens for the session that it names, and for no other one.
    const shared = boxBeforeNm(app.identity.boxPk, sara.box.sk);
    const seal = (o: Record<string, unknown>) => {
      const text = new TextEncoder().encode(JSON.stringify(o));
      const nonce = new Uint8Array(24).fill(7);
      return toB64(new Uint8Array([...nonce, ...boxEncryptAfterNmWith(text, nonce, shared)]));
    };
    const fromSara = seal({ s: "ep-sara-web-00000001", o: sara.code, r: app.identity.code, n: "web", a: "me" });
    expect(app.openShare(saraContact(), "ep-sara-web-00000001", fromSara)).toEqual({ name: "web", access: "me" });
    expect(app.openShare(saraContact(), "ep-sara-api-00000002", fromSara)).toBeNull();
    // For another reader, or with no session inside (an entry of the version before): no entry.
    expect(app.openShare(saraContact(), "ep-sara-web-00000001", seal({ s: "ep-sara-web-00000001", o: sara.code, r: "pl-OMAR-0003", n: "web" }))).toBeNull();
    expect(app.openShare(saraContact(), "ep-sara-web-00000001", seal({ n: "web" }))).toBeNull();
  });
});
