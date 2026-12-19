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
/** What each line that the mod ran said about its root ("/peer"): peerlink's hooks write their texts in that form. */
let roots: unknown[] = [];
/** The session's own state as Claude Code would give it (none: an older Claude Code). */
let sessionState: string | undefined;

const $ = {
  env: { get: async (n: string) => ({ PEERLINK_HOME: home, HOME: home, PEERLINK_MOTION: motion.env })[n] },
  fs: { read: (f: string) => fs.readFile(f, "utf8"), stat: async (f: string) => statSync(f) },
  prompt: {
    read: async () => box,
    fill: async (x: { text: string; cursor?: number }) => void (box = { text: x.text, cursor: x.cursor ?? x.text.length }),
  },
  session: { info: async () => ({ isScreenReader: motion.reader, ...(sessionState ? { state: { status: sessionState } } : {}) }) },
  config: { list: async () => [{ key: "prefersReducedMotion", value: motion.config === true }] },
  command: { register: async (c: { name: string }) => (registered.push(c.name), { dispose: async () => {} }), run: async (c: { command: string }) => void ran.push([`/${c.command}`]) },
  process: {
    hookEnv: async () => ({ CLAUDE_CODE_SESSION_ID: "s", CLAUDE_PROJECT_DIR: "/p" }),
    run: async (argv: string[], init: { stdin: string }) => {
      ran.push([argv.map((a) => path.basename(a)).join(" "), JSON.parse(init.stdin).prompt]);
      roots.push(JSON.parse(init.stdin).peerlink_root);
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
// (Claude Code starts a session before any key: peerlink's names are in its list from then on.)
beforeAll(async () => void (await hooks["session.start"]!($, {}, same)));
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
    // (The list closed; the line over the box says what the line still needs.)
    expect(await list()).toEqual(["Type your message, then press Enter."]);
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
    // (The top line stands inside the mark, as the bar shows it: 0e3859b5. Once the states are known, only the sessions that
    // are online: 7db11c29, so sara/web, closed, is not there.)
    expect(l.slice(0, 5)).toEqual(["peer>● not shared<link", "Write a message to", "❯ sara/payments | ● online", "omar/api | ● online", "Actions"]);
    expect(l.join("\n")).not.toContain("sara/web");
    expect(l.slice(5)).toEqual(["Reply", "Share this session", "Invite a person", "Accept an invite", "All commands", "↑ ↓ choose | Enter open | Esc close"]);
    // A person: the line, ready for the text. "Invite" needs nothing more, so it runs.
    expect(await key("return")).toBe(false);
    expect(box.text).toBe("/peer message sara/payments: ");
    await typed("/peer ");
    for (let i = 0; i < 4; i++) await key("down");
    expect((await list()).find((x) => x.startsWith("❯"))).toBe("❯ Invite a person");
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer invite");
    // Esc: what the person typed stays. What "/peer" wrote into the box itself goes away.
    await typed("peerlink ");
    await key("escape");
    expect(box.text).toBe("peerlink ");
    await hooks["command.run"]!($, { command: "peer", args: "", origin: { kind: "composer" } }, async () => null);
    await vi.waitFor(async () => expect((await list()).join("\n")).toContain("Write a message to"));
    expect(box.text).toBe("/peer ");
    await key("escape");
    expect(box.text).toBe("");
    // "All commands" is the long list, in the same box; typing a letter goes there too.
    await typed("peerlink ");
    await key("up");
    expect(await key("return")).toBe(false);
    expect((await list())[0]).toBe("All commands");
    expect((await list()).join("\n")).toContain("message | send a message");
    // (It only shows the commands and asks nothing: no "Not now" row, Esc closes it. ec8fa4eb.)
    expect((await list()).join("\n")).not.toMatch(/Not now/);
    expect((await typed("peerlink st"))[1]).toMatch(/^❯ status/);
    answers = { filter: "", hook: "" };
  });

  it("a command with no name opens the list and runs nothing; a complete row runs with one Enter", async () => {
    for (const [line, open] of [["peerlink", "peerlink "], ["peerlink message", "peerlink message "], ["peerlink share", "peerlink share "], ["/peer message", "/peer message "], ["/peer msg", "/peer msg "], ["/peer share", "/peer share "]] as const) {
      await typed(line);
      expect(await key("return"), line).toBe(false);
      expect(box.text).toBe(open);
      expect((await list()).length, line).toBeGreaterThan(1);
    }
    await typed("peerlink stat");
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer status");
    await typed("/peer stat");
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer status");
    // Not for what is hard to undo: "Not now" is first and marked, also in a list narrowed with letters (1624c6d4).
    const narrowed = await typed("peerlink remove sa");
    expect(narrowed[1]).toMatch(/^❯ Not now/);
    expect(await key("return")).toBe(false);
    expect(box.text).toBe("peerlink remove sa");
  });

  it("every other text has no list, and its keys are Claude Code's own", async () => {
    for (const t of ["fix the bug", "please peerlink message s", "peerlink message sara/web: hi", "peerlink message zed", "/peerless ", "/peers ", "$peer message s"]) {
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
      expect(await bar("peer>\u001b[32m●\u001b[39m ali, sara +2 · read<link")).toBe("peer>● ali, sara +2 · read<link");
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

  it("the mod's StatusLine, every state of the bar: the mark is found in each line, with and without colour, and the words stay as they are", async () => {
    const { BAR_STATES } = await import("./fixtures/bar-states.ts");
    const { MARK } = (await import("../../../plugin-anywhere/hooks/register.js" as string)) as { MARK: RegExp };
    const { STATUS_COLORS, barLine, barModel } = await import("../../../plugin/hooks/colors.mjs");
    const draw = async (text: string) => (await hooks["ui.render StatusLine"]!($, { props: { text } }, same)).props.text as string;
    // The same lines as the terminal bar draws them (bar.test.ts runs the real script for each state).
    const lines = BAR_STATES.flatMap((s) => [s.text, `my-own-line · ${s.text}`]);
    const colored = [
      barLine(barModel({ ep: { id: "e1", shares: ["a"] }, contacts: [{ name: "sara", code: "a" }], live: { state: "online", waits: { who: "sara" } } }), { palette: STATUS_COLORS.dark }),
      barLine(barModel({ ep: { id: "e1", shares: [] }, contacts: [], live: { state: "lost" } }), { palette: STATUS_COLORS.light }),
      barLine(barModel({ ep: null }), { palette: STATUS_COLORS.dark }),
    ];
    // No dot moves: every line goes through untouched.
    for (const text of [...lines, ...colored]) expect(await draw(text), text).toBe(text);
    vi.useFakeTimers();
    try {
      for (const text of [...lines, ...colored]) {
        expect(MARK.test(text), text).toBe(true);
        await submit("/peer message sara: hi");
        await vi.advanceTimersByTimeAsync(100);
        const moved = await draw(text);
        // Only the place of the sign changes (four spaces around it); every word and every colour is the same.
        expect(moved, text).not.toBe(text);
        expect(moved.replace(/(peer>) *((?:\u001b\[[0-9;:]*m)*[●○✗–](?:\u001b\[[0-9;:]*m)*) {0,4}( |<link)/, "$1$2$3"), text).toBe(text);
        expect([...moved.replace(/\u001b\[[0-9;:]*m/g, "")].length, text).toBe([...text.replace(/\u001b\[[0-9;:]*m/g, "")].length + 4);
        await vi.advanceTimersByTimeAsync(1500);
        expect(await draw(text), text).toBe(text);
      }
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
  const run = (args: string) => hooks["command.run"]!($, { command: "peer", args, origin: { kind: "composer" } }, same);

  it("/pe: the root, the seven words of every day and each shared session are slash commands; with something missing, the line goes into the box", async () => {
    // (Registered at the start of the session, each name one time: a second start asks for nothing again.)
    const before = [...registered];
    await hooks["session.start"]!($, {}, same);
    expect(registered).toEqual(before);
    expect(registered).toEqual(["peer", "peer-message", "peer-reply", "peer-share", "peer-unshare", "peer-inbox", "peer-status", "peer-to-sara-payments", "peer-to-sara-web", "peer-to-omar-api"]);
    const slash = (command: string, args = "") => hooks["command.run"]!($, { command, args, origin: { kind: "composer" } }, same);
    // (S3 of the fifth review: a "/peer ..." that no person typed here runs nothing.)
    for (const kind of ["scheduled-trigger", "channel", "peer", "sdk", "plugin", "unclassified"]) {
      const before = ran.length;
      const r = await hooks["command.run"]!($, { command: "peer-share", args: "eve always allow", origin: { kind } }, same);
      expect(String((r as { text?: string }).text), kind).toMatch(/^✗ Not done/);
      expect(ran.length, kind).toBe(before);
    }
    await slash("peer-to-sara-web");
    await vi.waitFor(() => expect(box.text).toBe("/peer message sara/web: "));
    await slash("peer-share");
    await vi.waitFor(() => expect(box.text).toBe("/peer share "));
    ran = [];
    answers = { filter: JSON.stringify({ continue: false, stopReason: "ok" }), hook: "" };
    await slash("peer-to-sara-web", "hello");
    await slash("peer-status");
    expect(ran.map((x) => x[1])).toEqual(["peerlink message sara/web: hello", "peerlink status"]);
    // Every other word is typed after the root. An invite and the own username take no name from a list: they run at once.
    for (const name of ["invite", "username", "sessions"]) {
      ran = [];
      await slash("peer", name);
      expect(ran[0]?.[1], name).toBe(`peerlink ${name}`);
    }
    // An old name is not peerlink's any more: Claude Code does with it what it does with any unknown name.
    ran = [];
    for (const old of ["peerlink", "peerlink-status", "peerlink-to-sara-web", "peers"]) expect(await slash(old, "status"), old).toEqual({ command: old, args: "status", origin: { kind: "composer" } });
    expect(ran).toEqual([]);
  });

  it("becomes Claude Code's own command (a task word of an earlier version too: peerlink answers it); a sentence, a paste and other text stay as typed", async () => {
    expect(await enter("peerlink status")).toBe("/peer status");
    expect(await enter("peerlink message sara: hi\nsecond line")).toBe("/peer message sara: hi\nsecond line");
    for (const t of ["fix the bug", "peerlink share is broken, please find out why it fails always allow", "peerlink read a.md", "peerlink message sara: [Pasted text #1 +20 lines]", "yes"])
      expect(await enter(t), t).toBe(t);
    for (const t of ["task sara: run the tests", "tasks", "tasks on sara", "allow sara to run: npm test"]) expect(await enter(`peerlink ${t}`), t).toBe(`/peer ${t}`);
  });

  it("shows peerlink's answer to the person only; a question names its answer (\"/peer yes\"), and a plain yes stays the person's text; no answer says what to do", async () => {
    ran = [];
    answers = { filter: "", hook: JSON.stringify({ decision: "block", reason: "First message to Sara.\n\nSend it? To answer: peerlink yes   or   peerlink no" }) };
    expect(await run("message sara: hi")).toEqual({ text: "First message to Sara.\n\nSend it? To answer: peerlink yes   or   peerlink no", context: [expect.stringMatching(/^peerlink handled the \/peer command above by itself.*do not run it/)], isTextDisplayOnly: true });
    expect(ran).toEqual([["sh peerlink-filter", "peerlink message sara: hi"], ["peerlink-hook signal.mjs UserPromptSubmit", "peerlink message sara: hi"]]);
    // A plain yes is no line of peerlink, also after a question: it stays as typed. The answer has the root.
    expect(await enter("yes")).toBe("yes");
    // (A typed answer line runs as typed, so that an open list never eats its Enter: f25bbfbc.)
    expect(await enter("peerlink yes")).toBe("peerlink yes");
    ran = [];
    answers.hook = JSON.stringify({ continue: false, stopReason: "Sent." });
    expect((await run("yes")).text).toBe("Sent.");
    expect(ran).toEqual([["peerlink-hook signal.mjs UserPromptSubmit", "peerlink yes"]]);
    expect(await enter("yes")).toBe("yes");
    answers = { filter: "", hook: "" };
    expect((await run("dance")).text).toBe('✗ peerlink does not know "dance"\n\n  To see all commands: /peer help');
  });

  it("the first command in a project: peerlink loads itself, with no /reload-plugins to type", async () => {
    ran = [];
    answers = { filter: JSON.stringify({ continue: false, stopReason: "shop\n\n  peerlink is on in this project now.\n  To receive messages in this session: /reload-plugins" }), hook: "" };
    expect((await run("status")).text).toBe("shop\n\n  peerlink is on in this project, and in this session.");
    await vi.waitFor(() => expect(ran.at(-1)).toEqual(["/reload-plugins"]));
  });

  it("a mail address and a mail code never go into the conversation: the box is empty, no command runs, the answer is ONE notice (an older Claude Code with no placed row)", async () => {
    for (const [line, words] of [["peerlink email sara@mail.example", "email sara@mail.example"], ["/peer email sara@mail.example", "email sara@mail.example"], ["/peer 4821 7730", "4821 7730"]] as const) {
      ran = [];
      notices = [];
      answers = { filter: JSON.stringify({ decision: "block", reason: "first line\nsecond line" }), hook: "" };
      type(line);
      let passed = false;
      await hooks["ui.key return"]!($, { component: "Prompt", key: "return" }, async () => void (passed = true));
      expect([passed, box.text], line).toEqual([false, ""]);
      // (One item with the whole answer: no line of its own for each line, no "one moment…" row. FORM-001, FORM-002)
      await vi.waitFor(() => expect(notices).toEqual(["first line\nsecond line"]));
      expect(ran, line).toEqual([["sh peerlink-filter", `peerlink ${words}`]]);
      expect(notices.join(), line).not.toMatch(/sara@|4821/);
    }
    // Without an address it is a command like the others.
    expect(await enter("peerlink email")).toBe("/peer email");
  });
});

describe("a name that another tool has", () => {
  /** A Claude Code of its own, where `taken` names throw as Claude Code does it for a name that is in use. */
  async function claudeCode(taken: string[]) {
    const names: string[] = [];
    const said: string[] = [];
    const sent: Array<{ prompt: string; root: unknown }> = [];
    const written: Record<string, string> = {};
    let text = { text: "", cursor: 0 };
    const mine: Record<string, Hook> = {};
    const host = {
      ...$,
      fs: { ...$.fs, write: async (f: string, t: string) => void (written[path.basename(f)] = t) },
      prompt: { read: async () => text, fill: async (x: { text: string; cursor?: number }) => void (text = { text: x.text, cursor: x.cursor ?? x.text.length }) },
      command: {
        register: async (c: { name: string }) => {
          if (taken.includes(c.name)) throw new Error(`"/${c.name}" refused: it is the built-in /${c.name}`);
          names.push(c.name);
          return { dispose: async () => {} };
        },
        run: async () => {},
      },
      process: {
        hookEnv: async () => ({ CLAUDE_CODE_SESSION_ID: "s", CLAUDE_PROJECT_DIR: "/p", CLAUDE_PID: "4242" }),
        run: async (_argv: string[], init: { stdin: string }) => {
          sent.push({ prompt: JSON.parse(init.stdin).prompt, root: JSON.parse(init.stdin).peerlink_root });
          return { stdout: JSON.stringify({ continue: false, stopReason: "ok" }) };
        },
      },
      ui: { invalidate: () => {}, log: (t: string) => void said.push(t) },
    };
    // (A module of its own: the names of one Claude Code are not the names of another.)
    vi.resetModules();
    const { register } = (await import("../../../plugin-anywhere/hooks/register.js" as string)) as { register: (on: unknown) => void };
    register((event: string, a: unknown, b?: Hook) => void (mine[event === "ui.key" ? `ui.key ${(a as { key: string }).key}` : event === "ui.render" ? `ui.render ${(a as { component: string }).component}` : event] = (b ?? a) as Hook));
    await mine["session.start"]!(host, {}, same);
    // (A line typed in the box: the person's own Enter, S3 of the fifth review. What goes on is compared without its origin.)
    const run = async (command: string, args = "") => {
      const r = (await mine["command.run"]!(host, { command, args, origin: { kind: "composer" } }, same)) as Record<string, unknown> | null;
      if (!r || typeof r !== "object") return r;
      const { origin: _origin, ...rest } = r;
      return rest;
    };
    const enter = async (line: string) => {
      text = { text: line, cursor: line.length };
      let passed = false;
      await mine["ui.key return"]!(host, { component: "Prompt", key: "return" }, async () => void (passed = true));
      return [text.text, passed] as const;
    };
    return { names, said, sent, written, run, enter, start: () => mine["session.start"]!(host, {}, same) };
  }

  it("nothing is taken: /peer, and the other hooks of this Claude Code process learn the root", async () => {
    const c = await claudeCode([]);
    expect(c.names.slice(0, 7)).toEqual(["peer", "peer-message", "peer-reply", "peer-share", "peer-unshare", "peer-inbox", "peer-status"]);
    expect(c.said).toEqual([]);
    expect(c.written).toEqual({ "mod-4242": "/peer" });
    await c.run("peer", "status");
    expect(c.sent.at(-1)).toEqual({ prompt: "peerlink status", root: "/peer" });
  });

  it("another tool has /peer: peerlink registers /peerlink, says one line at the start, and never takes the other tool's command", async () => {
    const c = await claudeCode(["peer"]);
    expect(c.names.slice(0, 7)).toEqual(["peerlink", "peerlink-message", "peerlink-reply", "peerlink-share", "peerlink-unshare", "peerlink-inbox", "peerlink-status"]);
    expect(c.names).toContain("peerlink-to-sara-web");
    expect(c.said).toEqual(["peerlink: another tool has /peer here. Type /peerlink in its place."]);
    expect(c.written).toEqual({ "mod-4242": "/peerlink" });
    // The other tool's "/peer status" is not peerlink's: it goes on untouched, and nothing runs.
    expect(await c.run("peer", "status")).toEqual({ command: "peer", args: "status" });
    expect(await c.enter("/peer status")).toEqual(["/peer status", true]);
    expect(c.sent).toEqual([]);
    // peerlink's own name runs, and its hooks write their texts with it.
    await c.run("peerlink", "status");
    await c.run("peerlink-status");
    expect(c.sent).toEqual([{ prompt: "peerlink status", root: "/peerlink" }, { prompt: "peerlink status", root: "/peerlink" }]);
    // The long word with no sign becomes the command that is there.
    expect(await c.enter("peerlink status")).toEqual(["/peerlink status", true]);
    // The line is said one time: a second start of a session in this window says nothing more.
    await c.start();
    expect(c.said.length).toBe(1);
  });

  it("one row is taken: the other rows are there, and the word still runs after the root", async () => {
    const c = await claudeCode(["peer-status", "peer-to-sara-web"]);
    expect(c.names).toEqual(["peer", "peer-message", "peer-reply", "peer-share", "peer-unshare", "peer-inbox", "peer-to-sara-payments", "peer-to-omar-api"]);
    expect(c.said).toEqual([]);
    await c.run("peer", "status");
    expect(c.sent.at(-1)).toEqual({ prompt: "peerlink status", root: "/peer" });
    // (The taken row belongs to another tool.)
    expect(await c.run("peer-status")).toEqual({ command: "peer-status", args: "" });
  });

  it("both names are taken: no command of peerlink in the list; the long word goes on as typed, to peerlink's normal hook", async () => {
    const c = await claudeCode(["peer", "peerlink"]);
    expect(c.names).toEqual([]);
    expect(c.said).toEqual(["peerlink: other tools have /peer and /peerlink here. Type the word peerlink with no sign: peerlink status"]);
    expect(c.written).toEqual({});
    expect(await c.enter("peerlink status")).toEqual(["peerlink status", true]);
    expect(await c.run("peerlink", "status")).toEqual({ command: "peerlink", args: "status" });
    expect(c.sent).toEqual([]);
  });
});

describe("the module's proof that a prompt starts a new turn (S11 of the sixth review)", () => {
  it("a prompt with no turnId while the session is idle sends it; a prompt into a running turn, or a busy state, sends none; a late idle event reads the state again", async () => {
    const same = async (e: unknown) => e;
    const count = (tail: RegExp) => ran.filter((r) => tail.test(String(r[0]))).length;
    try {
      sessionState = "idle";
      let n = count(/PromptIdle$/);
      await hooks["prompt.submit"]!($, { text: "hello", origin: { kind: "composer" } }, same);
      expect(count(/PromptIdle$/)).toBe(n + 1);
      n = count(/PromptIdle$/);
      // Typed over a running turn, or delivered into it: the prompt names that turn.
      await hooks["prompt.submit"]!($, { text: "and this", turnId: "turn-1", origin: { kind: "composer" } }, same);
      sessionState = "busy";
      await hooks["prompt.submit"]!($, { text: "x", origin: { kind: "composer" } }, same);
      expect(count(/PromptIdle$/)).toBe(n);
      // An idle event that the module gets when a new turn runs already: nothing goes to the helper.
      const k = count(/Notification$/);
      await hooks["session.state"]!($, { status: "idle" }, same);
      await new Promise((r) => setTimeout(r, 50));
      expect(count(/Notification$/)).toBe(k);
      sessionState = "idle";
      await hooks["session.state"]!($, { status: "idle" }, same);
      await new Promise((r) => setTimeout(r, 50));
      expect(count(/Notification$/)).toBe(k + 1);
    } finally {
      sessionState = undefined;
    }
  });
});
