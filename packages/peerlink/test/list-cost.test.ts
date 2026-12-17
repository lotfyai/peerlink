// What a list of contacts asks the server: each contact's keys once a day, not at each list.
import { afterEach, describe, expect, it, vi } from "vitest";
import { PeerApp } from "../src/app.ts";
import type { Contact } from "../src/store.ts";

const people = vi.hoisted(() => Array.from({ length: 25 }, (_, i) => ({ name: `P${i}`, code: `pl-AAAA-AA${String(i).padStart(2, "0")}`, relay: "https://relay.test", sign_pk: "", box_pk: "" })));
vi.mock("../src/store.ts", async (real) => ({ ...(await real<typeof import("../src/store.ts")>()), loadContacts: async () => people }));
afterEach(() => vi.restoreAllMocks());

describe("the list of contacts", () => {
  it("25 contacts, 10 lists: 25 questions for keys, not 250; the next day again", async () => {
    const app = Object.create(PeerApp.prototype) as PeerApp & { checkContactKeys: (c: Contact) => Promise<boolean> };
    Object.assign(app, { keysAsked: new Map(), listed: new Map(), identity: { publicKeys: {} }, sessionsStatus: async () => [] });
    const asked = vi.spyOn(app, "checkContactKeys").mockResolvedValue(false);
    const list = () => app.listContacts().catch(() => []);
    for (let i = 0; i < 10; i++) await list();
    expect(asked).toHaveBeenCalledTimes(25);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 3600_000);
    await list();
    expect(asked).toHaveBeenCalledTimes(50);
  });
});
