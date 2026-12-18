// peerlink inside Claude Code's screen (plugin-anywhere/hooks/register.js), with a stand-in for Claude Code's "$".
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

type Hook = ($: any, e: any, next: (e: any) => Promise<any>) => Promise<any>;
let home = "";
let hooks: Record<string, Hook> = {};
let box = { text: "", cursor: 0 };
let motion: { env?: string; reader?: boolean; config?: boolean } = {};
let redraws = 0;
let ran: string[][] = [];
let registered: string[] = [];
let notices: string[] = [];
let answers = { filter: "", hook: "" };

const $ = {
  env: { get: async (n: string) => ({ PEERLINK_HOME: home, HOME: home, PEERLINK_MOTION: motion.env })[n] },
  fs: { read: (f: string) => fs.readFile(f, "utf8"), stat: async (f: string) => statSync(f) },
  prompt: {
    read: async () => box,
    fill: async (x: { text: string; cursor?: number }) => void (box = { text: x.text, cursor: x.cursor ?? x.text.length }),
  },
  session: { info: async () => ({ isScreenReader: motion.reader }) },
  config: { list: async () => [{ key: "prefersReducedMotion", value: motion.config === true }] },
  command: { register: async (c: { name: string }) => (registered.push(c.name), { dispose: async () => {} }), run: async (c: { command: string }) => void ran.push([`/${c.command}`]) },
  process: {
    hookEnv: async () => ({ CLAUDE_CODE_SESSION_ID: "s", CLAUDE_PROJECT_DIR: "/p" }),
    run: async (argv: string[], init: { stdin: string }) => {
      ran.push([argv.map((a) => path.basename(a)).join(" "), JSON.parse(init.stdin).prompt]);
      return { stdout: argv[0] === "sh" ? answers.filter : answers.hook };
    },
  },
  ui: { invalidate: () => void redraws++, log: (t: string) => void notices.push(t) },
  clock: {
    sleep: async () => {},
    every: (ms: number, fn: () => void) => {
      const t = setInterval(fn, ms);
      return { cancel: () => clearInterval(t) };
    },
  },
};
const same = async (e: unknown) => e;
const type = (text: string) => void (box = { text, cursor: text.length });

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-reg-"));
  await fs.writeFile(path.join(home, "contacts.json"), JSON.stringify({ contacts: [{ name: "Sara", code: "a" }, { name: "Omar", code: "b" }, { name: "Eve", code: "c", blocked: true }] }));
  await fs.writeFile(path.join(home, "state.json"), JSON.stringify({ reachable: [{ code: "a", name: "payments" }, { code: "a", name: "web" }, { code: "b", name: "api" }] }));
  const { register } = (await import("../../../plugin-anywhere/hooks/register.js" as string)) as { register: (on: unknown) => void };
  register((event: string, a: unknown, b?: Hook) => void (hooks[event === "ui.key" ? `ui.key ${(a as { key: string }).key}` : event === "ui.render" ? `ui.render ${(a as { component: string }).component}` : event] = (b ?? a) as Hook));
});
afterAll(() => fs.rm(home, { recursive: true, force: true }));
beforeEach(() => {
  motion = {};
  type("");
});

describe("Esc stops the turn", () => {
  it("the helper hears it when the window is idle after it, and only then; every other session event goes by", async () => {
    const info = $.session.info;
    const told = async (e: object, state?: { status: string }) => {
      ran.length = 0;
      $.session.info = async () => ({ isScreenReader: undefined, ...(state ? { state } : {}) }) as never;
      expect(await hooks["session.*"]!($, e, same)).toBe(e);
      await new Promise((r) => setTimeout(r, 30));
      return ran.map((x) => x[0]);
    };
    try {
      expect(await told({ isTurnRunning: true, source: "user" }, { status: "idle" })).toEqual(["peerlink-hook signal.mjs Notification"]);
      expect(await told({ isTurnRunning: true, source: "user" })).toEqual(["peerlink-hook signal.mjs Notification"]);
      // "Send now": the next turn runs already.
      expect(await told({ isTurnRunning: true, source: "user" }, { status: "busy" })).toEqual([]);
      expect(await told({ isTurnRunning: false, source: "user" }, { status: "idle" })).toEqual([]);
      expect(await told({ status: "idle" }, { status: "idle" })).toEqual([]);
    } finally {
      $.session.info = info;
      ran.length = 0;
    }
  });
});

describe("the list over the input box", () => {
  /** The person's text in the box, as Claude Code tells it. */
  const typed = async (text: string) => {
    type(text);
    await hooks["prompt.edit"]!($, {}, same);
    return list();
  };
  const el = (tag: unknown, _props: unknown, ...kids: unknown[]): string => `${kids.flat().filter((k) => typeof k === "string").join("")}${tag === "Text" ? "" : "\n"}`;
  const list = async (): Promise<string[]> => {
    (globalThis as { h?: unknown }).h = (tag: unknown, props: unknown, ...kids: unknown[]) => (tag === "Box" ? (kids.flat() as string[]).join("\n") : el(tag, props, ...kids));
    const r = await hooks["ui.render AbovePrompt"]!({ ...$, ui: { ...$.ui, resolve: () => ({ Box: "Box", Text: "Text" }) } }, { component: "AbovePrompt", props: {} }, async () => null);
    return typeof r === "string" ? r.split("\n").map((x) => x.trim().replace(/ {2,}/g, " | ")) : [];
  };
  const key = async (k: string) => {
    let passed = false;
    await hooks[`ui.key ${k}`]!($, { component: "Prompt", key: k === "enter" ? "return" : k }, async () => void (passed = true));
    return passed;
  };

  it("one row for each shared session and each session of mine; arrows move, Enter writes the name, and the list closes", async () => {
    const l = await typed("peerlink message ");
    expect(l[0]).toBe("Who gets the message?");
    expect(l.slice(1, 4)).toEqual(["❯ sara/payments | sara's session", "sara/web | sara's session", "omar/api | omar's session"]);
    expect(l.join()).not.toContain("eve");
    expect(await key("down")).toBe(false);
    expect((await list())[2]).toBe("❯ sara/web | sara's session");
    expect(await key("return")).toBe(false);
    expect(box.text).toBe("peerlink message sara/web: ");
    expect(await list()).toEqual([]);
  });

  it("it filters while typing; Up goes round; Tab takes the row too; Esc closes it until the text changes", async () => {
    expect((await typed("peerlink message o")).slice(1, 2)).toEqual(["❯ omar/api | omar's session"]);
    await key("tab");
    expect(box.text).toBe("peerlink message omar/api: ");
    await typed("peerlink message ");
    await key("up");
    expect((await list()).find((x) => x.startsWith("❯"))).toBe("❯ omar/api | omar's session");
    expect(await key("escape")).toBe(false);
    expect(await list()).toEqual([]);
    expect(await typed("peerlink message ")).toEqual([]);
    expect((await typed("peerlink message s")).length).toBeGreaterThan(1);
  });

  it("home: this session on top, then whom to write to, then what most people do; a row writes the line or runs it", async () => {
    answers = { filter: JSON.stringify({ continue: false, stopReason: "Sessions\n\n  Shared with you:\n    sara/payments   ● online\n    sara/web        ○ closed\n    omar/api        ● online" }), hook: "" };
    await typed("peerlink ");
    await vi.waitFor(async () => expect((await list()).join("\n")).toContain("● online"));
    const l = (await list()).filter((x) => x);
    expect(l.slice(0, 6)).toEqual(["peer>●<link | not shared", "Write a message to", "❯ sara/payments | ● online", "sara/web | ○ closed", "omar/api | ● online", "Actions"]);
    expect(l.slice(6)).toEqual(["Reply", "Share this session", "Invite a person", "Accept an invite", "All commands", "↑ ↓ choose | Enter open | Esc close"]);
    // A person: the line, ready for the text. "Invite" needs nothing more, so it runs.
    expect(await key("return")).toBe(false);
    expect(box.text).toBe("peerlink message sara/payments: ");
    await typed("peerlink ");
    for (let i = 0; i < 5; i++) await key("down");
    expect((await list()).find((x) => x.startsWith("❯"))).toBe("❯ Invite a person");
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peerlink invite");
    // Esc: what the person typed stays. What "/peerlink" wrote into the box itself goes away.
    await typed("peerlink ");
    await key("escape");
    expect(box.text).toBe("peerlink ");
    await hooks["command.run"]!($, { command: "peerlink", args: "", origin: { kind: "composer" } }, async () => null);
    await vi.waitFor(async () => expect((await list()).join("\n")).toContain("Write a message to"));
    expect(box.text).toBe("peerlink ");
    await key("escape");
    expect(box.text).toBe("");
    // "All commands" is the long list, in the same box; typing a letter goes there too.
    await typed("peerlink ");
    await key("up");
    expect(await key("return")).toBe(false);
    expect((await list())[0]).toBe("All commands");
    expect((await list()).join("\n")).toContain("message | send a message");
    expect((await typed("peerlink st"))[1]).toMatch(/^❯ status/);
    answers = { filter: "", hook: "" };
  });

  it("a command with no name opens the list and runs nothing; a complete row runs with one Enter", async () => {
    for (const [line, open] of [["peerlink", "peerlink "], ["peerlink message", "peerlink message "], ["peerlink share", "peerlink share with "]] as const) {
      await typed(line);
      expect(await key("return"), line).toBe(false);
      expect(box.text).toBe(open);
      expect((await list()).length, line).toBeGreaterThan(1);
    }
    await typed("peerlink stat");
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peerlink status");
    // Not for what is hard to undo.
    await typed("peerlink remove sa");
    expect(await key("return")).toBe(false);
    expect(box.text).toBe("peerlink remove sara");
  });

  it("every other text has no list, and its keys are Claude Code's own", async () => {
    for (const t of ["fix the bug", "please peerlink message s", "peerlink message sara/web: hi", "peerlink message zed"]) {
      expect(await typed(t), t).toEqual([]);
      for (const k of ["tab", "up", "down", "escape"]) expect(await key(k), `${t} ${k}`).toBe(true);
    }
  });
});

it("the step that Claude Code does itself is the line that peerlink writes", async () => {
  const { RECEIVE_LINE } = await import("../src/anywhere.ts");
  const { RELOAD } = (await import("../../../plugin-anywhere/hooks/register.js" as string)) as { RELOAD: string };
  expect(RELOAD).toBe(RECEIVE_LINE);
});

describe("the moving dot", () => {
  const bar = async (text = "peer>\u001b[34m●\u001b[39m<link  online") =>
    (await hooks["ui.render StatusLine"]!($, { props: { text } }, same)).props.text.replace(/\u001b\[\d+m/g, "");
  const submit = (text: string) => hooks["prompt.submit"]!($, { text }, same);
  const run = async () => {
    const seen: string[] = [];
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(100);
      seen.push((await bar()).slice(0, 16));
    }
    return seen;
  };

  it("goes right when a message goes out, left when one comes in, and is still after about a second", async () => {
    vi.useFakeTimers();
    try {
      expect(await bar()).toBe("peer>●<link  online");
      expect(await bar("peer>\u001b[32m●\u001b[39m shared with sara, ali +2 · ali 5m ago<link")).toBe("peer>● shared with sara, ali +2 · ali 5m ago<link");
      await submit("peerlink message sara: hi");
      await vi.advanceTimersByTimeAsync(0);
      const out = await run();
      expect(out.slice(0, 3)).toEqual(["peer> ●   <link ", "peer>  ●  <link ", "peer>   ● <link "]);
      expect(out.at(-1)).toBe("peer>●<link  onl");
      await submit('<event>peerlink: new message from Sara (#AB12CD34): "hi"</event>');
      await vi.advanceTimersByTimeAsync(0);
      expect((await run()).slice(0, 2)).toEqual(["peer>   ● <link ", "peer>  ●  <link "]);
      redraws = 0;
      await submit("fix the bug");
      await run();
      expect(redraws).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stands still for a screen reader, with reduced motion, and with PEERLINK_MOTION=0", async () => {
    for (const m of [{ reader: true }, { config: true }, { env: "0" }]) {
      motion = m;
      redraws = 0;
      await submit("peerlink message sara: hi");
      await new Promise((r) => setTimeout(r, 250));
      expect(redraws, JSON.stringify(m)).toBe(0);
    }
  });
});

describe("peerlink ... and Enter", () => {
  const enter = async (text: string) => {
    type(text);
    await hooks["ui.key return"]!($, { component: "Prompt", key: "return" }, same);
    return box.text;
  };
  const run = (args: string) => hooks["command.run"]!($, { command: "peerlink", args, origin: { kind: "composer" } }, same);

  it("/pe: each command and each shared session is a slash command; with something missing, the line goes into the box", async () => {
    registered = [];
    await hooks["session.start"]!($, {}, same);
    expect(registered).toEqual(expect.arrayContaining(["peerlink", "peerlink-message", "peerlink-sessions", "peerlink-status", "peerlink-to-sara-payments", "peerlink-to-sara-web", "peerlink-to-omar-api"]));
    const slash = (command: string, args = "") => hooks["command.run"]!($, { command, args, origin: { kind: "composer" } }, same);
    // (S3 of the fifth review: a "/peerlink ..." that no person typed here runs nothing.)
    for (const kind of ["scheduled-trigger", "channel", "peer", "sdk", "plugin", "unclassified"]) {
      const before = ran.length;
      const r = await hooks["command.run"]!($, { command: "peerlink-share", args: "eve always allow", origin: { kind } }, same);
      expect(String((r as { text?: string }).text), kind).toMatch(/^✗ Not done/);
      expect(ran.length, kind).toBe(before);
    }
    await slash("peerlink-to-sara-web");
    await vi.waitFor(() => expect(box.text).toBe("peerlink message sara/web: "));
    await slash("peerlink-share");
    await vi.waitFor(() => expect(box.text).toBe("peerlink share with "));
    ran = [];
    answers = { filter: JSON.stringify({ continue: false, stopReason: "ok" }), hook: "" };
    await slash("peerlink-to-sara-web", "hello");
    await slash("peerlink-status");
    expect(ran.map((x) => x[1])).toEqual(["peerlink message sara/web: hello", "peerlink status"]);
    // An invite and the own username take no name from a list: they run at once.
    for (const name of ["invite", "username"]) {
      ran = [];
      await slash(`peerlink-${name}`);
      expect(ran[0]?.[1], name).toBe(`peerlink ${name}`);
    }
  });

  it("becomes Claude Code's own command; a sentence, a task, a paste and other text stay as typed", async () => {
    expect(await enter("peerlink status")).toBe("/peerlink status");
    expect(await enter("peerlink message sara: hi\nsecond line")).toBe("/peerlink message sara: hi\nsecond line");
    for (const t of ["fix the bug", "peerlink share is broken, please find out why it fails always allow", "peerlink read a.md", "peerlink task sara: run the tests", "peerlink message sara: [Pasted text #1 +20 lines]", "yes"])
      expect(await enter(t), t).toBe(t);
  });

  it("shows peerlink's answer to the person only; yes answers its question; no answer says what to do", async () => {
    ran = [];
    answers = { filter: "", hook: JSON.stringify({ decision: "block", reason: "First message to Sara.\n\nSend it? Type yes or no" }) };
    expect(await run("message sara: hi")).toEqual({ text: "First message to Sara.\n\nSend it? Type yes or no", context: [expect.stringMatching(/^peerlink handled the \/peerlink command above by itself.*do not run it/)], isTextDisplayOnly: true });
    expect(ran).toEqual([["sh peerlink-filter", "peerlink message sara: hi"], ["peerlink-hook signal.mjs UserPromptSubmit", "peerlink message sara: hi"]]);
    expect(await enter("yes")).toBe("/peerlink yes");
    ran = [];
    answers.hook = JSON.stringify({ continue: false, stopReason: "Sent." });
    expect((await run("yes")).text).toBe("Sent.");
    expect(ran).toEqual([["peerlink-hook signal.mjs UserPromptSubmit", "peerlink yes"]]);
    expect(await enter("yes")).toBe("yes");
    answers = { filter: "", hook: "" };
    expect((await run("dance")).text).toBe('peerlink does not know "dance"\n\n  To see all commands: peerlink help');
  });

  it("the first command in a project: peerlink loads itself, with no /reload-plugins to type", async () => {
    ran = [];
    answers = { filter: JSON.stringify({ continue: false, stopReason: "shop\n\n  peerlink is on in this project now.\n  To receive messages in this session: /reload-plugins" }), hook: "" };
    expect((await run("status")).text).toBe("shop\n\n  peerlink is on in this project, and in this session.");
    await vi.waitFor(() => expect(ran.at(-1)).toEqual(["/reload-plugins"]));
  });

  it("a mail address and a mail code never go into the conversation: the box is empty, no command runs, the answer is a notice", async () => {
    for (const [line, words] of [["peerlink email sara@mail.example", "email sara@mail.example"], ["/peerlink-email sara@mail.example", "email sara@mail.example"], ["/peerlink 4821 7730", "4821 7730"]] as const) {
      ran = [];
      notices = [];
      answers = { filter: JSON.stringify({ decision: "block", reason: "first line\nsecond line" }), hook: "" };
      type(line);
      let passed = false;
      await hooks["ui.key return"]!($, { component: "Prompt", key: "return" }, async () => void (passed = true));
      expect([passed, box.text], line).toEqual([false, ""]);
      await vi.waitFor(() => expect(notices.at(-1)).toBe("peerlink: second line"));
      expect(ran, line).toEqual([["sh peerlink-filter", `peerlink ${words}`]]);
      expect(notices.join(), line).not.toMatch(/sara@|4821/);
    }
    // Without an address it is a command like the others.
    expect(await enter("peerlink email")).toBe("/peerlink email");
  });
});
