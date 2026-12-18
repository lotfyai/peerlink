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

const THREE: Array<[string, string]> = [
  ["Ask first: another person. You see each message and say yes or no.", "share lotfy ask first"],
  ["Always allow: another person may give work. Done at once, commands too.", "share lotfy always allow"],
  ["It's me: your agent treats the message as yours and runs it with no peerlink block. Choose it only for yourself.", "share lotfy it's me"],
];
const THREE_SAY = `How can lotfy use "nogli"?\n\n${THREE.map((r, i) => `    ${i + 1}  ${r[0]}`).join("\n")}\n\n  Type the number: /peer 1`;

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

const HINT = "  Choose a row with the arrow keys and Enter, or type its number.";
const FOOT = "↑ ↓ choose   Enter select   Esc close";

describe("a question with rows waits: its list is over the input box at once", () => {
  it("the owner's case: /peer share lotfy, then three rows, none marked; Down, Down, Enter sends the line of row 2", async () => {
    helper = (line) => (line === "peerlink share lotfy" ? { say: THREE_SAY, list: list('How can lotfy use "nogli"?', THREE) } : { say: '✓ lotfy is always allowed in "nogli"', list: null });
    const said = await enter("share lotfy");
    // The hint line says the truth for this place: the list is open.
    expect(said).toContain(HINT);
    expect(said).not.toContain("Type the number");
    // Over the empty box no row is marked: Enter by habit takes nothing.
    expect(await shown()).toEqual([
      'How can lotfy use "nogli"?',
      "  1  Ask first: another person. You see each message and say yes or no.",
      "  2  Always allow: another person may give work. Done at once, commands too.",
      "  3  It's me: your agent treats the message as yours and runs it with no peerlink block. Choose it only for yourself.",
      FOOT,
    ]);
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("");
    expect(await key("tab")).toBe(false);
    expect(box.text).toBe("");
    // The arrow keys belong to the list now (not to the history of the box). The first Down marks row 1.
    expect(await key("down")).toBe(false);
    expect((await shown())[1]).toBe("❯ 1  Ask first: another person. You see each message and say yes or no.");
    expect(await key("down")).toBe(false);
    expect((await shown())[2]).toBe("❯ 2  Always allow: another person may give work. Done at once, commands too.");
    // Enter: the box gets the line of row 2 ("Always allow"), and Claude Code runs it, as the person's own Enter.
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer share lotfy always allow");
    await enter("share lotfy always allow");
    expect(ran).toEqual(["peerlink share lotfy", "peerlink share lotfy always allow"]);
    // The question ended: nothing more is offered.
    expect(await typed("")).toEqual([]);
  });

  it('"Which session should get it?" with his three sessions: Up marks the last row; Enter sends its line, with the text', async () => {
    const rows: Array<[string, string]> = [
      ["nogli/session", "message nogli/session: hello"],
      ["nogli/session-codex", "message nogli/session-codex: hello"],
      ["nogli/nogli", "message nogli/nogli: hello"],
    ];
    helper = (line) => (line === "peerlink message nogli: hello" ? { say: `Which session should get it?\n\n${rows.map((r, i) => `    ${i + 1}  ${r[0]}`).join("\n")}\n\n  Type the number: /peer 1`, list: list("Which session should get it?", rows) } : { say: "✓ Sent to nogli/nogli", list: null });
    expect(await enter("message nogli: hello")).toContain(HINT);
    expect(await shown()).toEqual(["Which session should get it?", "  1  nogli/session", "  2  nogli/session-codex", "  3  nogli/nogli", FOOT]);
    expect(await key("up")).toBe(false);
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer message nogli/nogli: hello");
  });

  it('"Who gets the message?": a row that needs a text goes into the box, and nothing runs', async () => {
    const rows: Array<[string, string]> = [
      ["nogli/session", "message nogli/session:"],
      ["session-codex   yours, Codex", "message session-codex:"],
    ];
    helper = () => ({ say: `Who gets the message?\n\n${rows.map((r, i) => `    ${i + 1}  ${r[0]}`).join("\n")}\n\n  Type the number: /peer 1: <text>`, list: list("Who gets the message?", rows) });
    expect(await enter("message hi there now")).toContain(HINT);
    await key("down");
    await key("down");
    expect(await key("return")).toBe(false);
    expect(box.text).toBe("/peer message session-codex: ");
    expect(ran).toEqual(["peerlink message hi there now"]);
  });

  it("a text that the question keeps goes with the row", async () => {
    helper = () => ({ say: 'Who gets "hi"?\n\n    1  nogli/session\n\n  Type the number: /peer 1', list: list('Who gets "hi"?', [["nogli/session", "message nogli/session:"]], { text: "hi" }) });
    await enter("message hi");
    await key("down");
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer message nogli/session: hi");
  });

  it("the row carries its own list: the agent writes a newer list before Enter, and Enter still sends the row that the person saw", async () => {
    helper = () => ({ say: THREE_SAY, list: list('How can lotfy use "nogli"?', THREE) });
    await enter("share lotfy");
    await key("down");
    await writeState(list("Remove which invite?", [["old link", "uninvite abc"], ["all of them", "uninvite all"]]));
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer share lotfy ask first");
  });

  it("a typed number marks its row, and Enter takes it; the number form /peer 2 still runs as it is", async () => {
    helper = () => ({ say: THREE_SAY, list: list('How can lotfy use "nogli"?', THREE) });
    await enter("share lotfy");
    expect((await typed("3"))[3]).toMatch(/^❯ 3 {2}It's me/);
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer share lotfy it's me");
    // A number that is no row: no list, the box is the person's.
    await enter("share lotfy");
    expect(await typed("7")).toEqual([]);
    // "/peer " shows the question; "/peer 2" is a line of its own (no list over it).
    expect((await typed("/peer "))[0]).toBe('How can lotfy use "nogli"?');
    expect(await typed("/peer 2")).toEqual([]);
  });

  it("Esc closes the list and keeps the question: the list does not come back by itself, and /peer 2 still answers", async () => {
    helper = () => ({ say: THREE_SAY, list: list('How can lotfy use "nogli"?', THREE) });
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
    helper = () => ({ say: THREE_SAY, list: list('How can lotfy use "nogli"?', THREE) });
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
    await writeState({ [ME]: { ...list("Q?", THREE)[ME], at: Date.now() - 11 * 60_000 } });
    expect(await typed("")).toEqual([]);
    // The agent's own call made the list: the person did not see it from peerlink, so no list opens.
    await writeState(list("Q?", THREE, { agent: true }));
    expect(await typed("")).toEqual([]);
    // Another session's list.
    await writeState({ other: list("Q?", THREE)[ME] });
    expect(await typed("")).toEqual([]);
  });

  it("where no list opens, the hint stays the number line: an older helper's list with no words of the rows", async () => {
    helper = () => ({ say: THREE_SAY, list: { [ME]: { at: Date.now(), then: THREE.map((r) => r[1]) } } });
    const said = await enter("share lotfy");
    expect(said).toContain("Type the number: /peer 1");
    expect(said).not.toContain("arrow keys");
    expect(await shown()).toEqual([]);
  });

  it("a line that the person did not type runs nothing and opens no list", async () => {
    helper = () => ({ say: THREE_SAY, list: list('How can lotfy use "nogli"?', THREE) });
    expect(await enter("share lotfy", "plugin")).toMatch(/^✗ Not done/);
    expect(ran).toEqual([]);
    expect(await shown()).toEqual([]);
  });

  it("a sign of a terminal in a name is no sign on the screen", async () => {
    await writeState(list("Who gets it?\u001b[2J", [["evil\u001b[31m/x", "message evil/x:"]]));
    expect(await typed("")).toEqual(["Who gets it?", "  1  evil/x", FOOT]);
  });
});

it("a /peer word with something missing says what the box needs: a row only where the list has rows (SEL-011)", async () => {
  expect(await enter("accept")).toBe("Paste the invite link, then press Enter");
  expect(await enter("rename")).toBe("Type the new name, then press Enter");
  expect(await enter("share")).toBe("Choose a row, then press Enter");
  expect(box.text).toBe("/peer share ");
});

describe("a row whose line needs one more value (the owner's webhook finding)", () => {
  it("github-actions in the list of services: the box holds the line, nothing ran, and the line over the box says what to type", async () => {
    expect((await typed("/peer webhook start "))[0]).toBe("Choose one:");
    expect(await key("down")).toBe(false);
    expect(await key("return")).toBe(false);
    expect(box.text).toBe("/peer webhook start github-actions ");
    expect(ran).toEqual([]);
    expect(await shown()).toEqual(["Type the repository: owner/name. Enter alone: the one of this folder."]);
    // The person types the value: the line stays.
    expect(await typed("/peer webhook start github-actions sara/shop")).toEqual(["Type the repository: owner/name. Enter alone: the one of this folder."]);
    // Another line: the hint goes.
    expect(await typed("/peer status")).toEqual([]);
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
  expect(pick).toContain("Type the number: peerlink 1${text}");
  const { CHOOSE_LINE } = (await import("../../../plugin-anywhere/hooks/register.js" as string)) as { CHOOSE_LINE: string };
  expect(CHOOSE_LINE).toBe("Choose a row with the arrow keys and Enter, or type its number.");
  expect(CHOOSE_LINE.length).toBeLessThanOrEqual(78);
  void vi;
});
