// The code of a mail and the other private lines (an address, a webhook's signing secret) in Claude Code's module
// (plugin-anywhere/hooks/register.js): never in the conversation; the answer is ONE row in peerlink's form; while the code
// waits, a list over the empty box (FORM-001 to FORM-004, owner's item 12).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

type Hook = ($: any, e: any, next: (e: any) => Promise<any>) => Promise<any>;
let home = "";
const hooks: Record<string, Hook> = {};
let box = { text: "", cursor: 0 };
/** Each line that the module ran in peerlink's programs. */
let ran: string[] = [];
let logs: string[] = [];
let statuses: Array<string | undefined> = [];
let rows: string[] = [];
let late: Array<() => void> = [];
/** What the helper does for a line: its answer, and the list that it saves (pick.ts withNumbers) or null. */
let helper: (line: string) => { say: string; list?: Record<string, unknown> | null } = () => ({ say: "" });

const ME = "ep-nogli";
const writeState = (picks: Record<string, unknown> | null) => fs.writeFile(path.join(home, "state.json"), JSON.stringify({ reachable: [{ code: "l", name: "session" }], ...(picks ? { picks } : {}) }));
/** The helper's list for this session, as pick.ts withNumbers saves it. */
const list = (question: string, rows: Array<[string, string]>, more: Record<string, unknown> = {}) => ({ [ME]: { at: Date.now(), then: rows.map((r) => r[1]), labels: rows.map((r) => r[0]), question, ...more } });

const $ = {
  env: { get: async (n: string) => ({ PEERLINK_HOME: home, HOME: home })[n] },
  fs: { read: (f: string) => fs.readFile(f, "utf8"), stat: async (f: string) => statSync(f), write: async () => {} },
  prompt: {
    read: async () => box,
    fill: async (x: { text: string; cursor?: number }) => void (box = { text: x.text, cursor: x.cursor ?? x.text.length }),
  },
  session: { info: async () => ({}) },
  config: { list: async () => [] },
  command: { register: async () => ({ dispose: async () => {} }), run: async () => {} },
  process: {
    hookEnv: async () => ({ CLAUDE_CODE_SESSION_ID: "s", CLAUDE_PROJECT_DIR: "/p" }),
    run: async (argv: string[], init: { stdin: string }) => {
      const line = String(JSON.parse(init.stdin).prompt ?? "");
      if (argv[0] !== "sh") return { stdout: "" };
      ran.push(line);
      const r = helper(line);
      if (r.list !== undefined) await writeState(r.list);
      return { stdout: JSON.stringify({ continue: false, stopReason: r.say }) };
    },
  },
  ui: { invalidate: () => {}, log: (t: string) => void logs.push(t), status: (t: string | undefined) => void statuses.push(t), place: async (x: { id: string }) => void rows.push(x.id) },
  // (A short wait runs at once; the end of a code's 15 minutes waits for the test.)
  clock: { sleep: (ms: number) => (ms < 5000 ? Promise.resolve() : new Promise<void>((ok) => void late.push(ok))), every: () => ({ cancel: () => {} }) },
};
const same = async (e: unknown) => e;
const run0 = $.process.run;
const type = (text: string) => void (box = { text, cursor: text.length });

/** The list over the box, one string for each line ("❯ 1  Ask first: ..."). */
const shown = async (): Promise<string[]> => {
  const el = (tag: unknown, _p: unknown, ...kids: unknown[]): string => (tag === "Box" ? (kids.flat() as string[]).join("\n") : kids.flat().filter((k) => typeof k === "string").join(""));
  (globalThis as { h?: unknown }).h = el;
  const r = await hooks["ui.render AbovePrompt"]!({ ...$, ui: { ...$.ui, resolve: () => ({ Box: "Box", Text: "Text" }) } }, { component: "AbovePrompt", props: {} }, async () => null);
  return typeof r === "string" ? r.split("\n").map((x) => x.trimEnd()) : [];
};
const typed = async (text: string) => {
  type(text);
  await hooks["prompt.change"]!($, {}, same);
  return shown();
};
/** A key at the box: true when it went on to Claude Code (the list did not take it). */
const key = async (k: string) => {
  let passed = false;
  await hooks[`ui.key ${k}`]!($, { component: "Prompt", key: k }, async () => void (passed = true));
  return passed;
};
/** The person's own Enter on a "/peer" line: the box empties, the module answers (as Claude Code runs the command). */
const enter = async (args: string, kind = "composer") => {
  type("");
  const r = (await hooks["command.run"]!($, { command: "peer", args, origin: { kind } }, same)) as { text: string };
  await new Promise((ok) => setTimeout(ok, 20));
  return r.text;
};

const THREE: Array<[string, string]> = [
  ["Ask first: another person. You see each message and say yes or no.", "share lotfy ask first"],
  ["Always allow: another person may give work. Done at once, commands too.", "share lotfy always allow"],
  ["It's me: your agent treats the message as yours and runs it with no peerlink block. Choose it only for yourself.", "share lotfy it's me"],
];
const THREE_SAY = `How can lotfy use "nogli"?\n\n${THREE.map((r, i) => `    ${i + 1}  ${r[0]}`).join("\n")}\n\n  Type its number: /peer 2`;

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-mail-mod-"));
  await fs.writeFile(path.join(home, "contacts.json"), JSON.stringify({ contacts: [{ name: "lotfy", code: "l" }] }));
  await fs.writeFile(path.join(home, "endpoints.json"), JSON.stringify({ byDir: { "/p": { id: ME, name: "nogli", dir: "/p" } } }));
  await writeState(null);
  const { register } = (await import("../../../plugin-anywhere/hooks/register.js" as string)) as { register: (on: unknown) => void };
  register((event: string, a: unknown, b?: Hook) => void (hooks[event === "ui.key" ? `ui.key ${(a as { key: string }).key}` : event === "ui.render" ? `ui.render ${(a as { component: string }).component}` : event] = (b ?? a) as Hook));
  await hooks["session.start"]!($, {}, same);
});
afterAll(() => fs.rm(home, { recursive: true, force: true }));
beforeEach(async () => {
  ran = [];
  logs = [];
  statuses = [];
  rows = [];
  late = [];
  type("");
  helper = () => ({ say: "" });
  // (Each test starts with no question: the last one ends with a prompt of the person.)
  await hooks["prompt.submit"]!($, { text: "next test", wait: false }, same);
  await writeState(null);
});

const FOOT = "↑ ↓ choose   Enter select   Esc close";
const ON_ITS_WAY = "✓ A mail with a code is on its way to s···@gmail.com\n\n  Type the 8 digits here. The code works for 15 minutes.\n  To use the code: /peer <the 8 digits>";
/** The helper sent the mail: the masked address in state.json and the account's marker (org.ts markCodeOpen). */
const codeOpen = async (until = Date.now() + 15 * 60_000, org = false) => {
  await fs.mkdir(path.join(home, "run"), { recursive: true });
  await fs.writeFile(path.join(home, "run", "code-open"), String(until));
  await fs.writeFile(path.join(home, "state.json"), JSON.stringify({ reachable: [{ code: "l", name: "session" }], ...(org ? { org: { domain: "example.com", hint: "s···@example.com", since: 1, open: until } } : { email: { open: "s···@gmail.com" } }) }));
};
const codeUsed = async () => {
  await fs.rm(path.join(home, "run", "code-open"), { force: true });
  await fs.writeFile(path.join(home, "state.json"), JSON.stringify({ reachable: [{ code: "l", name: "session" }], email: { hint: "s···@gmail.com" } }));
};
/** The placed row of an answer, as Claude Code draws it: the same drawing as an answer to a "/peer" line (CommandOutput). */
const row = async (id: string): Promise<string[]> => {
  const el = (tag: unknown, _p: unknown, ...kids: unknown[]): string => (tag === "Box" ? (kids.flat() as string[]).join("\n") : kids.flat().filter((k) => typeof k === "string").join(""));
  (globalThis as { h?: unknown }).h = el;
  const r = await hooks["ui.render Placed"]!({ ...$, ui: { ...$.ui, resolve: () => ({ Box: "Box", Text: "Text" }) } }, { component: "Placed", props: { id, plugin: "peerlink-anywhere" } }, async () => null);
  return String(r).split("\n");
};
/** The person's Enter on the box: false when the module took it (nothing went on to Claude Code). */
const enterBox = async (text: string) => {
  type(text);
  return key("return");
};
const settle = () => new Promise((ok) => setTimeout(ok, 30));

describe("the owner's screen, item 12: the address, the wait, the code, the result", () => {
  it("one row for each answer, in peerlink's form; the code waits as a list; the bare 8 digits are the code; nothing private reaches a command or the model", async () => {
    helper = (line) => {
      if (line === "peerlink email sara.ali@gmail.com") return { say: ON_ITS_WAY };
      if (line === "peerlink 4821 7730") return { say: "✓ Your email s···@gmail.com is checked" };
      return { say: "" };
    };
    // The address: the box empties, no command and no prompt goes on; "one moment…" is only in the line under the box.
    // (The helper sends the mail and writes the marker before its answer comes.)
    $.process.run = (async (argv: string[], init: { stdin: string }) => (await codeOpen(), run0(argv, init))) as never;
    try {
      expect(await enterBox("/peer email sara.ali@gmail.com")).toBe(false);
      expect(box.text).toBe("");
      await settle();
    } finally {
      $.process.run = run0;
    }
    expect(ran).toEqual(["peerlink email sara.ali@gmail.com"]);
    expect(statuses).toEqual(["peerlink: one moment…", undefined]);
    expect(logs).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(await row(rows[0]!)).toEqual([
      "peer>● ✓ A mail with a code is on its way to s···@gmail.com<link",
      " ",
      "  Type the 8 digits here. The code works for 15 minutes.",
    ]);
    // The wait: a list over the empty box, its default row "Later" marked (it changes nothing); the hint is in the list only.
    expect(await typed("")).toEqual(["Code from the mail to s···@gmail.com", "Type the 8 digits and press Enter", "❯ Later", "  Send a new mail", FOOT]);
    // The digits in the box keep the list; Enter takes them as the code (never a prompt for the model).
    expect((await typed("4821 7730"))[0]).toBe("Code from the mail to s···@gmail.com");
    // (The helper's own file writes finish before the next look: under load 30 ms were not enough. The release run of v0.3.0.)
    let used: Promise<void> | undefined;
    helper = (line) => (line === "peerlink 4821 7730" ? ((used = codeUsed()), { say: "✓ Your email s···@gmail.com is checked" }) : { say: "" });
    expect(await enterBox("4821 7730")).toBe(false);
    expect(box.text).toBe("");
    await settle();
    await used;
    expect(ran).toEqual(["peerlink email sara.ali@gmail.com", "peerlink 4821 7730"]);
    expect(rows).toHaveLength(2);
    expect(await row(rows[1]!)).toEqual(["peer>● ✓ Your email s···@gmail.com is checked<link"]);
    expect(await typed("")).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("a wrong code: how many tries are left, and the wait goes on", async () => {
    await codeOpen();
    helper = () => ({ say: "✗ Not the code from the newest mail\n\n  4 tries are left. Type the 8 digits again." });
    expect(await enterBox("1111 2222")).toBe(false);
    await settle();
    expect(await row(rows[0]!)).toEqual(["peer>● ✗ Not the code from the newest mail<link", " ", "  4 tries are left. Type the 8 digits again."]);
    expect((await typed(""))[0]).toBe("Code from the mail to s···@gmail.com");
  });

  it('the rows: "Later" first: Enter at once closes the list and runs nothing; "Send a new mail" writes the line for it into the box', async () => {
    await codeOpen();
    await typed("");
    await key("down");
    expect(await key("return")).toBe(false);
    expect(box.text).toBe("/peer email ");
    type("");
    await codeOpen(Date.now() + 14 * 60_000, true);
    expect(await typed("")).toEqual(["Code from the mail to s···@example.com", "Type the 8 digits and press Enter", "❯ Later", "  Send a new mail", FOOT]);
    await key("down");
    await key("return");
    expect(box.text).toBe("/peer org ");
    type("");
    await typed("");
    expect(await key("return")).toBe(false);
    expect(await typed("")).toEqual([]);
    expect(ran).toEqual([]);
  });

  it("after its 15 minutes the wait ends with one line", async () => {
    await codeOpen(Date.now() + 15 * 60_000);
    await typed("");
    expect(late.length).toBeGreaterThan(0);
    late.forEach((ok) => ok());
    await settle();
    expect(logs).toEqual(["The code from the mail does not work any more. For a new mail: /peer email <your address>"]);
  });

  it("8 digits with no code waiting go on to Claude Code as before (a number in a sentence is the person's)", async () => {
    await fs.rm(path.join(home, "run", "code-open"), { force: true });
    expect(await enterBox("4821 7730")).toBe(true);
    expect(ran).toEqual([]);
  });

  it("a slow helper: never \"did not answer ... doctor\" for a private line", async () => {
    $.process.run = (async () => ({ stdout: "" })) as never;
    try {
      expect(await enterBox("/peer email sara@x.example")).toBe(false);
      await settle();
      expect(await row(rows[0]!)).toEqual(["peer>● ○ One moment: peerlink is busy<link", " ", "  Type it again in a moment."]);
    } finally {
      $.process.run = run0;
    }
  });

  it("a webhook's signing secret is a private line too; github-actions and a start with no secret are not", async () => {
    helper = () => ({ say: '✓ The webhook "stripe" is ready' });
    expect(await enterBox("/peer webhook start stripe whsec_" + "TOPSECRET123")).toBe(false);
    expect(box.text).toBe("");
    await settle();
    expect(ran).toEqual(["peerlink webhook start stripe whsec_" + "TOPSECRET123"]);
    expect(await row(rows[0]!)).toEqual(['peer>● ✓ The webhook "stripe" is ready<link']);
    const { secret } = (await import("../../../plugin-anywhere/hooks/complete.mjs" as string)) as { secret: (w: string) => boolean };
    for (const w of ["webhook start slack abc", "webhooks start linear abc", "webhook start sentry abc", "webhook start gitlab abc", "webhook start gitlab-server abc", "email a@b.example", "4821 7730", "org s@example.com", "org gmail"]) expect(secret(w), w).toBe(true);
    for (const w of ["webhook start github-actions sara/app", "webhook start github", "webhook start stripe", "webhook start sentry", "webhook start", "webhook stop stripe", "webhook list", "org list", "org members", "org", "org all"]) expect(secret(w), w).toBe(false);
  });

  it("a webhook waits for its secret: the line comes back into the box, also with a name; a secret alone is given to it, and never a prompt", async () => {
    const KEY = "5e".repeat(32);
    helper = (line) => ({ say: line.includes(KEY) ? "✓ Webhook web is ready" : "✓ Webhook web has a URL now\n\n  URL:   https://relay.example/h/x\n\n  1  Save it.\n  To finish: peerlink webhook start sentry web <the secret>" });
    expect(await enterBox("/peer webhook start sentry web")).toBe(false);
    await new Promise((ok) => setTimeout(ok, 150));
    expect(box.text).toBe("/peer webhook start sentry web ");
    // The person pastes over it, or empties the box first: only the secret, while the webhook waits.
    await fs.writeFile(path.join(home, "run", "secret-open"), JSON.stringify({ until: Date.now() + 60_000, waits: [{ service: "sentry", name: "web" }] }));
    ran.length = 0;
    expect(await enterBox(KEY)).toBe(false);
    await settle();
    expect([box.text, ran]).toEqual(["", [`peerlink webhook start sentry web ${KEY}`]]);
    // Nothing waits any more: such a text is a prompt like any other.
    await fs.rm(path.join(home, "run", "secret-open"));
    expect(await enterBox(KEY)).toBe(true);
  });

  it("SECURITY: nothing private is in a line that Claude Code runs or the model reads", async () => {
    const seen: string[] = [];
    const watch = { ...$, prompt: { ...$.prompt, fill: async (x: { text: string }) => (seen.push(x.text), $.prompt.fill(x)) } };
    helper = () => ({ say: ON_ITS_WAY });
    for (const line of ["/peer email sara.ali@gmail.com", "peerlink email sara.ali@gmail.com", "/peer 4821 7730", "/peer webhook start stripe whsec_" + "TOPSECRET123", "/peer org sara@example.com"]) {
      type(line);
      let passed = false;
      await hooks["ui.key return"]!(watch, { component: "Prompt", key: "return" }, async () => void (passed = true));
      expect([passed, box.text], line).toEqual([false, ""]);
    }
    await settle();
    expect(seen.every((t) => t === "")).toBe(true);
    expect(logs.join("\n")).not.toMatch(/sara|4821|TOPSECRET/);
  });
});

it("one rule for a private line: the module's secret() and the hooks' PRIVATE_LINE are the same regular expression", async () => {
  const lib = await fs.readFile(path.join(__dirname, "../../../plugin/hooks/lib.mjs"), "utf8");
  const mod = await fs.readFile(path.join(__dirname, "../../../plugin-anywhere/hooks/complete.mjs"), "utf8");
  const a = /export const PRIVATE_LINE = (\/.*\/iu);/.exec(lib)?.[1];
  const b = /export const secret = \(words\) => (\/.*\/iu)\.test/.exec(mod)?.[1];
  expect(a).toBeTruthy();
  expect(b).toBe(a);
  void vi;
});
