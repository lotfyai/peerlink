// A question of peerlink with rows, inside Claude Code's screen (plugin-anywhere/hooks/register.js): its rows open as a
// list over the input box at once (also over an empty box), arrow keys move, Enter sends the row's own line ("/peer 2").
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
  ui: { invalidate: () => {}, log: () => {} },
  clock: { sleep: async () => {}, every: () => ({ cancel: () => {} }) },
};
const same = async (e: unknown) => e;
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

// (The one order of every list: the row that changes nothing first, then the weakest to the strongest. access.ts)
const ROWS: Array<[string, string]> = [
  ["Not now", "not now share"],
  ["Ask first: you say yes or no to each message.", "share lotfy ask first"],
  ["Read only: answers from this project, and changes nothing.", "share lotfy read only"],
  ["Always allow: work and commands at once, in this project only.", "share lotfy always allow"],
  ["It's me: runs as your own prompt, on the whole computer.", "share lotfy it's me"],
];
const ROWS_SAY = `How can lotfy use "nogli"?\n\n${ROWS.map((r, i) => `    ${i + 1}  ${r[0]}`).join("\n")}\n\n  Type its number: /peer 2`;

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-pick-"));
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
  type("");
  helper = () => ({ say: "" });
  // (Each test starts with no question: the last one ends with a prompt of the person.)
  await hooks["prompt.submit"]!($, { text: "next test", wait: false }, same);
  await writeState(null);
});

const FOOT = "↑ ↓ choose   Enter select   Esc close";

describe("a question with rows waits: its list is over the input box at once", () => {
  it("the owner's case: /peer share lotfy: the answer row holds the question only; the list holds the rows, Not now marked; Down three times, Enter sends Always allow", async () => {
    helper = (line) => (line === "peerlink share lotfy" ? { say: ROWS_SAY, list: list('How can lotfy use "nogli"?', ROWS) } : { say: '✓ lotfy is always allowed in "nogli"', list: null });
    const said = await enter("share lotfy");
    // No text twice: the rows and the key hint are in the list only.
    expect(said).toBe('How can lotfy use "nogli"?');
    // The default row is marked at once: the first one, which changes nothing.
    expect(await shown()).toEqual(['How can lotfy use "nogli"?', "❯ 1  Not now", "  2  Ask first: you say yes or no to each message.", "  3  Read only: answers from this project, and changes nothing.", "  4  Always allow: work and commands at once, in this project only.", "  5  It's me: runs as your own prompt, on the whole computer.", FOOT]);
    // The arrow keys belong to the list now (not to the history of the box): the mark moves.
    expect(await key("down")).toBe(false);
    expect((await shown()).slice(1, 3)).toEqual(["  1  Not now", "❯ 2  Ask first: you say yes or no to each message."]);
    expect(await key("down")).toBe(false);
    expect(await key("down")).toBe(false);
    expect((await shown())[4]).toBe("❯ 4  Always allow: work and commands at once, in this project only.");
    // Enter: the box gets the line of row 4 ("Always allow"), and Claude Code runs it, as the person's own Enter.
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer share lotfy always allow");
    await enter("share lotfy always allow");
    expect(ran).toEqual(["peerlink share lotfy", "peerlink share lotfy always allow"]);
    // The question ended: nothing more is offered.
    expect(await typed("")).toEqual([]);
  });

  it("Enter at once takes the default row, which changes nothing; a list whose open is refused keeps the whole text", async () => {
    helper = () => ({ say: ROWS_SAY, list: list('How can lotfy use "nogli"?', ROWS) });
    await enter("share lotfy");
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer not now share");
    // The box is not empty when the answer comes (the person typed already): no list opens, so the answer keeps its rows.
    type("a draft");
    const r = (await hooks["command.run"]!($, { command: "peer", args: "share lotfy", origin: { kind: "composer" } }, same)) as { text: string };
    expect(r.text).toContain("    2  Ask first: you say yes or no to each message.");
    // (The one true next step, and no word of arrow keys: no list is there.)
    expect(r.text).toContain("  Type its number: /peer 2");
    expect(r.text).not.toContain("arrow keys");
  });

  it("the shared drawing: the default row is marked and painted Azure at open, the others in the normal colour; Down moves both", async () => {
    const { AZURE } = (await import("../../../plugin-anywhere/hooks/paint.mjs" as string)) as { AZURE: string };
    await writeState(list('How can lotfy use "nogli"?', ROWS));
    await typed("");
    const painted = async (): Promise<Array<[string, unknown]>> => {
      const rows: Array<[string, unknown]> = [];
      (globalThis as { h?: unknown }).h = (tag: unknown, p: unknown, ...kids: unknown[]): string => {
        const t = kids.flat().filter((k) => typeof k === "string").join("");
        if (tag === "Text") rows.push([t, p]);
        return t;
      };
      await hooks["ui.render AbovePrompt"]!({ ...$, ui: { ...$.ui, resolve: () => ({ Box: "Box", Text: "Text" }) } }, { component: "AbovePrompt", props: {} }, async () => null);
      return rows.filter(([t]) => /^[❯ ] \d/.test(t));
    };
    expect(await painted()).toEqual([
      ["❯ 1  Not now", { color: AZURE, bold: true }],
      ["  2  Ask first: you say yes or no to each message.", null],
      ["  3  Read only: answers from this project, and changes nothing.", null],
      ["  4  Always allow: work and commands at once, in this project only.", null],
      ["  5  It's me: runs as your own prompt, on the whole computer.", null],
    ]);
    await key("down");
    expect((await painted()).slice(0, 2)).toEqual([
      ["  1  Not now", null],
      ["❯ 2  Ask first: you say yes or no to each message.", { color: AZURE, bold: true }],
    ]);
  });

  it('"Which session should get it?" with his three sessions: Up marks the last row; Enter sends its line, with the text', async () => {
    const rows: Array<[string, string]> = [
      ["nogli/session", "message nogli/session: hello"],
      ["nogli/session-codex", "message nogli/session-codex: hello"],
      ["nogli/nogli", "message nogli/nogli: hello"],
    ];
    helper = (line) => (line === "peerlink message nogli: hello" ? { say: `Which session should get it?\n\n${rows.map((r, i) => `    ${i + 1}  ${r[0]}`).join("\n")}\n\n  Type its number: /peer 1`, list: list("Which session should get it?", rows) } : { say: "✓ Sent to nogli/nogli", list: null });
    expect(await enter("message nogli: hello")).toBe("Which session should get it?");
    expect(await shown()).toEqual(["Which session should get it?", "❯ 1  nogli/session", "  2  nogli/session-codex", "  3  nogli/nogli", FOOT]);
    expect(await key("up")).toBe(false);
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer message nogli/nogli: hello");
  });

  it('"Who gets the message?": a row that needs a text goes into the box, and nothing runs', async () => {
    const rows: Array<[string, string]> = [
      ["nogli/session", "message nogli/session:"],
      ["session-codex   yours, Codex", "message session-codex:"],
    ];
    helper = () => ({ say: `Who gets the message?\n\n${rows.map((r, i) => `    ${i + 1}  ${r[0]}`).join("\n")}\n\n  Type its number: /peer 1: <text>`, list: list("Who gets the message?", rows) });
    expect(await enter("message hi there now")).toBe("Who gets the message?");
    await key("down");
    expect(await key("return")).toBe(false);
    expect(box.text).toBe("/peer message session-codex: ");
    expect(ran).toEqual(["peerlink message hi there now"]);
  });

  it("a text that the question keeps goes with the row", async () => {
    helper = () => ({ say: 'Who gets "hi"?\n\n    1  nogli/session\n\n  Type its number: /peer 1', list: list('Who gets "hi"?', [["nogli/session", "message nogli/session:"]], { text: "hi" }) });
    await enter("message hi");
    await key("down");
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer message nogli/session: hi");
  });

  it("the row carries its own list: the agent writes a newer list before Enter, and Enter still sends the row that the person saw", async () => {
    helper = () => ({ say: ROWS_SAY, list: list('How can lotfy use "nogli"?', ROWS) });
    await enter("share lotfy");
    await key("down");
    await writeState(list("Remove which invite?", [["old link", "uninvite abc"], ["all of them", "uninvite all"]]));
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer share lotfy ask first");
  });

  it("a typed number marks its row, and Enter takes it; the number form /peer 2 still runs as it is", async () => {
    helper = () => ({ say: ROWS_SAY, list: list('How can lotfy use "nogli"?', ROWS) });
    await enter("share lotfy");
    expect((await typed("4"))[4]).toMatch(/^❯ 4 {2}Always allow/);
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer share lotfy always allow");
    // A number that is no row: no list, the box is the person's.
    await enter("share lotfy");
    expect(await typed("7")).toEqual([]);
    // "/peer " is the person's own line: the question's list does not open over it (c958c7de); "/peer 2" is a line of its own.
    expect((await typed("/peer ")).join("\n")).not.toContain('How can lotfy use "nogli"?');
    expect(await typed("/peer 2")).toEqual([]);
  });

  it("Esc closes the list and keeps the question: the list does not come back by itself, and /peer 2 still answers", async () => {
    helper = () => ({ say: ROWS_SAY, list: list('How can lotfy use "nogli"?', ROWS) });
    await enter("share lotfy");
    expect(await key("escape")).toBe(false);
    expect(await shown()).toEqual([]);
    expect(await typed("x")).toEqual([]);
    expect(await typed("")).toEqual([]);
    // With no list, the keys are Claude Code's own again (the history of the box).
    expect(await key("up")).toBe(true);
    helper = () => ({ say: "✓ done", list: null });
    await enter("2");
    expect(ran.at(-1)).toBe("peerlink 2");
  });

  it("a question that ended offers nothing: another prompt, another /peer line, a list older than 10 minutes, a list of the agent", async () => {
    helper = () => ({ say: ROWS_SAY, list: list('How can lotfy use "nogli"?', ROWS) });
    await enter("share lotfy");
    expect(await shown()).not.toEqual([]);
    // The person wrote to the agent: the conversation went on.
    await typed("fix the bug");
    await hooks["prompt.submit"]!($, { text: "fix the bug", wait: false }, same);
    expect(await typed("")).toEqual([]);
    // Another /peer line with no question in its answer.
    await enter("share lotfy");
    helper = () => ({ say: "Sessions\n\n  ...", list: undefined });
    await enter("status");
    expect(await typed("")).toEqual([]);
    // Too old: the helper itself says that the list is not open any more.
    await writeState({ [ME]: { ...list("Q?", ROWS)[ME], at: Date.now() - 11 * 60_000 } });
    expect(await typed("")).toEqual([]);
    // The agent's own call made the list: the person did not see it from peerlink, so no list opens.
    await writeState(list("Q?", ROWS, { agent: true }));
    expect(await typed("")).toEqual([]);
    // Another session's list.
    await writeState({ other: list("Q?", ROWS)[ME] });
    expect(await typed("")).toEqual([]);
  });

  it("where no list opens, the hint stays the number line: an older helper's list with no words of the rows", async () => {
    helper = () => ({ say: ROWS_SAY, list: { [ME]: { at: Date.now(), then: ROWS.map((r) => r[1]) } } });
    const said = await enter("share lotfy");
    expect(said).toContain("Type its number: /peer 2");
    expect(said).not.toContain("arrow keys");
    expect(await shown()).toEqual([]);
  });

  it("a line that the person did not type runs nothing and opens no list", async () => {
    helper = () => ({ say: ROWS_SAY, list: list('How can lotfy use "nogli"?', ROWS) });
    expect(await enter("share lotfy", "plugin")).toMatch(/^✗ Not done/);
    expect(ran).toEqual([]);
    expect(await shown()).toEqual([]);
  });

  it("a sign of a terminal in a name is no sign on the screen", async () => {
    await writeState(list("Who gets it?\u001b[2J", [["evil\u001b[31m/x", "message evil/x:"]]));
    expect(await typed("")).toEqual(["Who gets it?", "❯ 1  evil/x", FOOT]);
  });
});

it("a /peer word with something missing says what the box needs: a row only where the list has rows (SEL-011)", async () => {
  expect(await enter("accept")).toBe("Paste the invite link, then press Enter");
  expect(await enter("rename")).toBe("Type the new name, then press Enter");
  expect(await enter("share")).toBe("Choose a row, then press Enter");
  expect(box.text).toBe("/peer share ");
});

describe("a list whose rows run at once has Not now first (Enter by accident runs nothing)", () => {
  it("the contacts of a share: Enter at once keeps the box and runs nothing; a list narrowed by letters has no Not now", async () => {
    expect((await typed("/peer share "))[1]).toBe("❯ Not now");
    expect(await key("return")).toBe(false);
    expect(box.text).toBe("/peer share ");
    expect(ran).toEqual([]);
    expect((await typed("/peer share l"))[1]).not.toBe("❯ Not now");
  });

  it("the services of a webhook: no row runs at once (each can get a name), so the list has no Not now", async () => {
    expect((await typed("/peer webhook start "))[1]).toMatch(/^❯ github /);
  });
});

describe("a row whose line needs one more value (the owner's webhook finding)", () => {
  it("github-actions in the list of services: the box holds the line, nothing ran, and the line over the box says what to type", async () => {
    expect((await typed("/peer webhook start "))[1]).toMatch(/^❯ github /);
    expect(await key("down")).toBe(false);
    expect(await key("return")).toBe(false);
    expect(box.text).toBe("/peer webhook start github-actions ");
    expect(ran).toEqual([]);
    expect(await shown()).toEqual(["Type a name, owner/repository, or both. Enter alone: this folder's own."]);
    // The person types the value: the line stays.
    expect(await typed("/peer webhook start github-actions sara/shop")).toEqual(["Type a name, owner/repository, or both. Enter alone: this folder's own."]);
    // Another line: the hint goes.
    expect(await typed("/peer status")).toEqual([]);
  });

  it("the owner's case: /peer mcp, the row start: the box waits for the name, and nothing ran; Enter sends the line with it", async () => {
    const hint = "Whose chat app? Type a name, for example mostafa. Enter alone: your own.";
    expect((await typed("/peer mcp "))[1]).toMatch(/^❯ start +connect a chat app: type its name/);
    expect(await key("return")).toBe(false);
    expect([box.text, ran, await shown()]).toEqual(["/peer mcp start ", [], [hint]]);
    expect(await typed("/peer mcp start mostafa")).toEqual([hint]);
    // (The list is closed: Enter belongs to the box, which runs the whole line.)
    expect(await key("return")).toBe(true);
    await enter("mcp start mostafa");
    expect(ran).toEqual(["peerlink mcp start mostafa"]);
    // The same from "/peer share": the row "a chat app" stays a share (0.3.9: it turned into "/peer mcp start").
    expect((await typed("/peer share a c"))[1]).toMatch(/^❯ a chat app /);
    expect(await key("return")).toBe(false);
    expect([box.text, await shown()]).toEqual(["/peer share a chat app ", [hint]]);
    expect(await typed("/peer share a chat app salma")).toEqual([hint]);
    ran = [];
    expect(await key("return")).toBe(true);
    await enter("share a chat app salma");
    expect(ran).toEqual(["peerlink share a chat app salma"]);
  });

  it("the owner's case (2026-12-23): names that wait for their sign-in: in the share list, and under the row \"a chat app\"; Enter shares with the marked one", async () => {
    const waits = ["mostafa", "nour", "tohamy"].map((name, i) => ({ id: `w${i}`, name, until: Date.now() + 3_600_000, sessions: name === "nour" ? [ME] : [] }));
    await fs.writeFile(path.join(home, "state.json"), JSON.stringify({ reachable: [], chat_waits: [...waits, { id: "old", name: "omnia", until: Date.now() - 1, sessions: [] }] }));
    const all = await typed("/peer share ");
    expect(all.map((l) => l.trim().replace(/ {2,}/g, " | "))).toEqual(expect.arrayContaining(["mostafa | chat app, not connected yet", "tohamy | chat app, not connected yet"]));
    expect(all.join("\n")).not.toContain("omnia");
    // Under "a chat app": the same names, one's own, and the title says that a new name can be typed.
    const names = await typed("/peer share a chat app ");
    expect(names[0]).toBe("Whose chat app? Choose a name, or type a new one:");
    expect(names.slice(1).map((l) => l.replace(/^❯/, "").trim().split(/ {2,}/)[0])).toEqual(expect.arrayContaining(["Not now", "mostafa", "tohamy", "my own"]));
    ran = [];
    await typed("/peer share a chat app moh");
    expect(await shown()).toEqual([]);
    await typed("/peer share a chat app mos");
    expect((await shown())[1]).toMatch(/^❯ mostafa /);
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer share mostafa");
    // A row of the numbered question does the same as the row of the list.
    await writeState(list('Share "shop" with whom?', [["Not now", "not now share"], ["A chat app (Claude, ChatGPT)", "share a chat app"]]));
    await typed("");
    expect((await shown()).join("\n")).toContain("A chat app (Claude, ChatGPT)");
    await key("down");
    expect(await key("return")).toBe(false);
    expect(box.text).toBe("/peer share a chat app ");
  });

  it("the rows of a question do the same: a new chat app and a service fill the box, a webhook that needs its list runs", async () => {
    const rows: Array<[string, string]> = [["Not now", "not now share"], ["A chat app (Claude, ChatGPT): connect one first", "mcp start"], ["A webhook (GitHub, Stripe, a script)", "webhook start"]];
    helper = () => ({ say: "Share with whom?", list: list("Share with whom?", rows) });
    // (The second page of the list of people: a question of the helper.)
    await enter("share more 8");
    expect(await shown()).toHaveLength(5);
    await key("down");
    expect(await key("return")).toBe(false);
    expect([box.text, await shown()]).toEqual(["/peer mcp start ", ["Whose chat app? Type a name, for example mostafa. Enter alone: your own."]]);
    // The question ended: an empty box shows it no more.
    expect(await typed("")).toEqual([]);
    helper = () => ({ say: "Which service sends the events?", list: list("Which service sends the events?", [["Not now", "not now"], ["GitHub", "webhook start github"]]) });
    await enter("webhook");
    await key("down");
    expect(await key("return")).toBe(false);
    expect([box.text, await shown()]).toEqual(["/peer webhook start github ", ["Type a name for it, for example muse. Enter alone: the service's name."]]);
  });

  it("an answer that asks for one more value puts the line so far back into the box; a step of another command does not", async () => {
    helper = () => ({ say: "Which GitHub repository?\n\n  This folder has no GitHub remote that peerlink can see.\n  To make the webhook for one: /peer webhook start github-actions <owner>/<name>", list: null });
    await enter("webhook start github-actions");
    expect(box.text).toBe("/peer webhook start github-actions ");
    helper = () => ({ say: "shop   ● online   not shared\n\n  To share it: /peer share <name>", list: null });
    await enter("status");
    expect(box.text).toBe("");
  });

  it("refillOf: only the line that the person ran, up to its first missing value", async () => {
    const { refillOf } = (await import("../../../plugin-anywhere/hooks/register.js" as string)) as { refillOf: (w: string, t: string) => string | null };
    expect(refillOf("webhook start stripe", "Stripe makes the signing secret itself\n\n  ...\n  To make the webhook with it: peerlink webhook start stripe <the secret>")).toBe("webhook start stripe ");
    expect(refillOf("message sara", "What should I send to Sara?\n\n  To send it: /peer message sara: <text>")).toBe("message sara: ");
    expect(refillOf("status", "To share it: /peer share <name>")).toBeNull();
    expect(refillOf("webhook start github-actions", "✓ Webhook github-actions is ready\n\n  To stop it: /peer webhook stop github-actions")).toBeNull();
  });
});

it("the module and the helper know one form of the list: the hint line of pick.ts is the one that the module replaces", async () => {
  const pick = await fs.readFile(path.join(__dirname, "../src/pick.ts"), "utf8");
  expect(pick).toContain("Type its number: peerlink ${first + 1}${text}");
  // (The arrow keys are said only by the list itself, in its key line: never in a text.)
  const mod = await fs.readFile(path.join(__dirname, "../../../plugin-anywhere/hooks/register.js"), "utf8");
  expect(mod).not.toMatch(/"Choose a row with the arrow keys/);
  void vi;
});
