// The verified email, client side (UEM-*): what the person reads, and what never stays on this computer. The server is a
// stand-in that answers as packages/relay does (its own tests are packages/relay/test/email.test.ts).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { emailWork, leadingZeroBits } from "@peerlink/protocol";
import { PRIVATE_LINE, PREFIXED_COMMAND } from "../../../plugin/hooks/lib.mjs";
import { secret } from "../../../plugin-anywhere/hooks/complete.mjs";
import { anywhereForm } from "../src/anywhere.ts";
import { emailCommand } from "../src/email.ts";
import { RelayCallError, RelayHttp } from "../src/relay-client.ts";
import { loadState } from "../src/store.ts";

let home = "";
const id = { relay: "https://relay.example", code: "pl-AAAA-AAAA" } as never;
let server: (op: string, args: Record<string, unknown>) => unknown;
let calls: Array<[string, Record<string, unknown>]> = [];
const fail = (code: string, message = "x", status = 409) => {
  throw new RelayCallError(status, code, message);
};
const none = { email: false, work: 4, can: true };
const have = { email: true, at: Date.UTC(2026, 11, 17, 12), work: 4, can: true };
const type = async (words: string, username: string | null = "sara") => (await emailCommand(id, words, username, true)).say;

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-mail-"));
  process.env.PEERLINK_HOME = home;
  vi.spyOn(RelayHttp.prototype, "op").mockImplementation(async (op, args) => {
    calls.push([op, args]);
    return server(op, args);
  });
});
afterAll(async () => {
  vi.restoreAllMocks();
  delete process.env.PEERLINK_HOME;
  await fs.rm(home, { recursive: true, force: true });
});
beforeEach(() => {
  calls = [];
  server = (op) => (op === "email_get" ? none : fail("internal"));
});
/** Every file of this person's peerlink folder, as one text. */
const onDisk = async () => (await Promise.all((await fs.readdir(home)).filter((f) => f.endsWith(".json")).map((f) => fs.readFile(path.join(home, f), "utf8")))).join("\n");

describe("peerlink email", () => {
  it("what it is for, and the next step; no username; a server without mail, an old server", async () => {
    expect(await type("")).toMatch(/^Your email is for one thing: using sara on another computer\.[\s\S]*\nTo check an address, type: peerlink email <your address>$/);
    expect(await type("", null)).toBe("First choose a username: peerlink username <name>");
    server = () => ({ ...none, can: false });
    for (const w of ["", "sara@mail.example"]) expect(await type(w), w).toBe("This peerlink server sends no mail, so your username works on one computer. To move it, run in a terminal: peerlink backup");
    server = () => fail("bad_request", "op email_get is not available over HTTP", 400);
    expect(await type("")).toContain("This peerlink server sends no mail");
  });

  it("address, code: the work fits, the steps are clear, and only the masked form stays on this computer", async () => {
    server = (op) => (op === "email_get" ? none : op === "email_start" ? { ok: true, until: 1, from: "login@peerlink-cli.com" } : { ...have });
    expect(await type("  Sara.Ali@Gmail.com ")).toBe(
      "If this address can be used, a mail with a code is on its way.\nTo use the code, type: peerlink <the 8 digits>\nNo mail after a minute? Look in spam too. The sender is login@peerlink-cli.com. For a new mail, type the address again.",
    );
    const sent = calls.find(([op]) => op === "email_start")![1] as { address: string; ts: number; nonce: string; computer?: string };
    expect(sent.address).toBe("sara.ali@gmail.com");
    // The name of this computer stays here.
    expect(Object.keys(sent).sort()).toEqual(["address", "nonce", "ts"]);
    expect(leadingZeroBits(createHash("sha256").update(`${emailWork("pl-AAAA-AAAA", sent.address, sent.ts)}:${sent.nonce}`).digest())).toBeGreaterThanOrEqual(4);
    expect((await loadState()).email).toEqual({ open: "s···@gmail.com" });
    expect(await type("4821 7730")).toBe("Your email s···@gmail.com is checked. A later version uses it to open your username on another computer.");
    expect(calls.at(-1)).toEqual(["email_code", { code: "48217730" }]);
    expect((await loadState()).email).toEqual({ hint: "s···@gmail.com" });
    expect(await onDisk()).not.toMatch(/sara\.ali|4821/i);
    server = () => have;
    expect(await type("")).toBe("Email: s···@gmail.com, checked on 17 December 2026.\nTo change it, type: peerlink email <new address> <old address>\nTo remove it, type: peerlink email off <address>\nIf you forgot the address, type: peerlink email off later (it is removed in 7 days)");
  });

  it("UEM-040/041/042: a wrong form and a typing mistake never leave this computer", async () => {
    for (const bad of ["sara", "a@b@c.example", "a@x.example,b@y.example", '"a"@x.example', `a@${"b".repeat(300)}.example`]) expect(await type(bad), bad).toMatch(/not a mail address, so nothing was sent/);
    expect(await type("sara@gmial.com")).toBe("Did you mean gmail.com? Nothing was sent.\nIf yes, type the address again. If gmial.com is right, type: peerlink email <address> yes");
    expect(calls).toEqual([]);
    server = (op) => (op === "email_get" ? none : { ok: true });
    expect(await type("sara@gmial.com yes")).toContain("a mail with a code is on its way");
    expect(await onDisk()).not.toContain("sara@");
  });

  it("UEM-035/052: digits in other scripts; a wrong, dead, old or missing code, each with its next step", async () => {
    const say: Record<string, [string, string]> = {
      code_wrong: ["4", "This is not the code from the newest mail. 4 tries are left."],
      code_dead: ["x", "Too many wrong codes, so this code does not work any more. To get a new one, type: peerlink email <your address>"],
      code_old: ["x", "The code is older than 15 minutes, so nothing was changed. To get a new one, type: peerlink email <your address>"],
      no_code: ["x", "There is no open code on this computer, so nothing was changed. To get one, type: peerlink email <your address>"],
      email_taken: ["x", "This address belongs to another username, so nothing was changed. Use another address."],
    };
    for (const [code, [m, text]] of Object.entries(say)) {
      server = () => fail(code, m);
      expect(await type("٤٨٢١ ٧٧٣٠"), code).toBe(text);
      expect(calls.at(-1)![1]).toEqual({ code: "48217730" });
    }
    server = () => fail("code_wrong", "1");
    expect(await type("48217730")).toContain("1 try is left.");
    expect(await type("4821")).toBe("A code has 8 digits. Type: peerlink <the 8 digits>");
  });

  it("every answer of the server to an address is one clear sentence, without the address", async () => {
    const cases: Array<[string, string, RegExp]> = [
      ["need_username", "x", /^First choose a username/],
      ["public_mailbox", "x", /^Everybody can open this mailbox\. Use a mailbox that only you can open\.$/],
      ["no_mail_there", "this domain gets no mail", /^This address cannot get mail/],
      ["no_mail_there", "mail to this address does not arrive", /^Mail to this address does not arrive/],
      ["code_wait", "43", /try again in 43 seconds/],
      ["mail_limit", "you asked for many codes today", /^You asked for many codes today\. Try again tomorrow\.$/],
      ["mail_limit", "many codes were asked from this network today", /from this network today/],
      ["mail_budget", "x", /^peerlink cannot send more mail today\. Try again tomorrow\. Everything else works\.$/],
      ["mail_down", "x", /^The mail could not be sent, so nothing was changed\. Try again in a few minutes\.$/],
      ["same_email", "x", /checked already/],
    ];
    for (const [code, m, want] of cases) {
      server = (op) => (op === "email_get" ? none : fail(code, m));
      const say = await type("sara@mail.example");
      expect(say, code).toMatch(want);
      expect(say).not.toContain("sara@");
    }
  });

  it("UEM-054/058: change needs the old address; remove at once with it, or in 7 days without it", async () => {
    server = (op) => (op === "email_get" ? have : op === "email_start" ? fail("old_needed") : fail("internal"));
    expect(await type("new@mail.example")).toMatch(/^Your username has an email already.*so nothing was sent\.\nTo change it, type: peerlink email <new address> <old address>$/);
    server = (op) => (op === "email_get" ? have : { ok: true });
    await type("new@mail.example old@mail.example");
    expect(calls.at(-1)![1]).toMatchObject({ address: "new@mail.example", old: "old@mail.example" });
    server = (op) => (op === "email_get" ? have : fail("old_wrong"));
    expect(await type("new@mail.example nobody@mail.example")).toBe("The old address is not right, so nothing was changed. You have 5 tries a day.");
    expect(await type("off")).toMatch(/type it.*: peerlink email off <address>\nIf you forgot the address, type: peerlink email off later$/);
    expect(await type("off: nobody@mail.example")).toContain("The old address is not right");
    server = (op) => (op === "email_get" ? have : { email: true, off_at: Date.UTC(2026, 11, 24, 12) });
    expect(await type("off later")).toBe("Your email will be removed on 24 December 2026. To keep it, type: peerlink email <the same address>");
    expect(calls.at(-1)).toEqual(["email_off", {}]);
    server = (op) => (op === "email_get" ? have : { email: false });
    expect(await type("off old@mail.example")).toContain("Your email is removed");
    expect((await loadState()).email).toBeUndefined();
    server = () => none;
    expect(await type("off")).toBe("Your username has no email, so nothing was changed.");
  });

  it("UEM-061: the agent cannot give an address or a code", async () => {
    for (const w of ["sara@mail.example", "48217730", "off", "off sara@mail.example", "off later"]) expect((await emailCommand(id, w, "sara", false)).say, w).toMatch(/^For your privacy, the agent does not handle.*nothing was changed\. Type the line yourself: peerlink email /);
    expect(calls).toEqual([]);
    expect((await emailCommand(id, "", "sara", false)).ok).toBe(true);
  });

  it("which lines are private: the same rule in the hooks, in the Claude Code module and in a plain session", () => {
    for (const w of ["email sara@x.example", "email off sara@x.example", "48217730", "4821 7730", "4821-7730", "٤٨٢١٧٧٣٠"]) {
      expect([PRIVATE_LINE.test(w), secret(w), PREFIXED_COMMAND.test(w)], w).toEqual([true, true, true]);
      expect(anywhereForm(`peerlink ${w}`), w).toEqual({ kind: "email", words: w });
    }
    for (const w of ["email", "2", "2: hello", "12", "4821773", "message sara: 48217730", "status"]) expect([PRIVATE_LINE.test(w), secret(w)], w).toEqual([false, false]);
    expect(anywhereForm("peerlink email")).toEqual({ kind: "email", words: "email" });
    expect(anywhereForm("peerlink 2: hello")).toMatchObject({ kind: "message" });
  });
});

it("uninstall --forget in an agent's shell: refused, nothing is removed", async () => {
  const { runUninstall } = await import("../src/cli-flows.ts");
  const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const before = await fs.readdir(home);
  await runUninstall(["--yes", "--forget"]);
  expect(err.mock.calls.flat().join("")).toMatch(/^--forget is for a person.*Nothing was removed\.\n$/);
  err.mockRestore();
  expect(process.exitCode).toBe(2);
  process.exitCode = 0;
  expect(await fs.readdir(home)).toEqual(before);
});
