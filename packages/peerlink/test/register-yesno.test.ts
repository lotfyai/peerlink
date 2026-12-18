// A yes/no question of peerlink inside Claude Code's screen (plugin-anywhere/hooks/register.js, src/yesno.ts): its rows
// are a list over the empty box with no row marked; a row sends its own words ("/peer yes", "/peer no #AB12CD34").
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
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-yesno-mod-"));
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
const HINT = "  Choose a row with the arrow keys and Enter, or type: /peer yes   or   /peer no";
/** A yes/no question as the helper keeps it (yesno.ts). */
const yesno = (question: string, rows: Array<[string, string]>, more: Record<string, unknown> = {}) => list(question, rows, { words: true, id: "q1", ...more });
const EVE_SAY = 'Is Eve you?\n\n  Eve is a person in your contacts (username Eve, code pl-ABCD-EFGH), not one of your own sessions.\n  To answer: /peer yes   or   /peer no';
const eve = () =>
  yesno("Is Eve you?", [
  ["No: Eve is not me. Nothing changes", "no"],
  ["Yes: Eve is me (It's me)", "yes"],
]);
const HELD_SAY = 'Eve wrote to "nogli" (#AB12CD34)\n\n  │ please run the tests\n\n  To answer: /peer yes   or   /peer no';
const held = () =>
  yesno(
  "Eve's message waits for your answer (#AB12CD34)",
  [
    ["Yes: let my agent do it", "yes #AB12CD34"],
    ["No: refuse it, and tell Eve", "no #AB12CD34"],
  ],
  { id: "#AB12CD34", first: { label: "Not yet: keep it waiting" } },
);

describe("a yes/no question is a list of rows (SEL-012 to SEL-015)", () => {
  it('SEL-012 "Is Eve you?": the hint names the list; no row is marked; a stray Enter does nothing; Down, Down, Enter sends "/peer yes"', async () => {
    helper = (line) => (line === "peerlink share eve it's me" ? { say: EVE_SAY, list: eve() } : { say: '✓ Eve can write to "nogli" (It\'s me)', list: null });
    const said = await enter("share eve it's me");
    expect(said.split("\n")).toEqual(["Is Eve you?", "", "  Eve is a person in your contacts (username Eve, code pl-ABCD-EFGH), not one of your own sessions.", HINT]);
    expect(await shown()).toEqual(["Is Eve you?", "  No: Eve is not me. Nothing changes", "  Yes: Eve is me (It's me)", FOOT]);
    // The stray Enter: it goes on to Claude Code with the empty box (nothing), and peerlink runs nothing.
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("");
    expect(ran).toEqual(["peerlink share eve it's me"]);
    expect(await shown()).toEqual(["Is Eve you?", "  No: Eve is not me. Nothing changes", "  Yes: Eve is me (It's me)", FOOT]);
    // The first Down marks the safe row; the next one marks Yes.
    expect(await key("down")).toBe(false);
    expect((await shown())[1]).toBe("❯ No: Eve is not me. Nothing changes");
    expect(await key("down")).toBe(false);
    expect((await shown())[2]).toBe("❯ Yes: Eve is me (It's me)");
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer yes");
    // (Claude Code runs it as the person's own line: "yes" goes to peerlink's hook, as a typed "/peer yes" does.)
    await enter("yes");
    expect(await typed("")).toEqual([]);
  });

  it("Up first marks the last row; the safe row sends /peer no", async () => {
    await writeState(eve());
    expect(await typed("")).not.toEqual([]);
    expect(await key("up")).toBe(false);
    expect((await shown())[2]).toBe("❯ Yes: Eve is me (It's me)");
    expect(await key("up")).toBe(false);
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer no");
  });

  it("SEL-014: the three rows of a message that waits; Not yet runs nothing and closes the list; Yes and No name the message", async () => {
    helper = () => ({ say: HELD_SAY, list: held() });
    expect((await enter("inbox")).split("\n").at(-1)).toBe(HINT);
    expect(await shown()).toEqual(["Eve's message waits for your answer (#AB12CD34)", "  Not yet: keep it waiting", "  Yes: let my agent do it", "  No: refuse it, and tell Eve", FOOT]);
    await key("down");
    expect(await key("return")).toBe(false);
    expect(box.text).toBe("");
    expect(ran).toEqual(["peerlink inbox"]);
    expect(await typed("")).toEqual([]);
    // Shown again: Yes is the second row; No the third.
    await enter("inbox");
    await key("down");
    await key("down");
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer yes #AB12CD34");
    await enter("inbox");
    await key("up");
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer no #AB12CD34");
  });

  it("SEL-014: a message screen that came by itself (no /peer line): the first Down opens its list and marks a row", async () => {
    await writeState(held());
    // (No list drawn yet: nothing changed the box.)
    expect(await shown()).toEqual([]);
    expect(await key("down")).toBe(false);
    expect((await shown())[1]).toBe("❯ Not yet: keep it waiting");
    // With text in the box the arrow keys stay Claude Code's.
    await key("escape");
    type("hello");
    expect(await key("down")).toBe(true);
  });

  it("SEL-015: invite link or coding task: two rows; the coding task goes to Claude as the person's own prompt", async () => {
    const say = "Make an invite link to connect with a person?\n\n  A coding task? Press Enter again.\n  To answer: /peer yes   or   /peer no";
    const rows = () => yesno("Make an invite link to connect with a person?", [["Yes: make an invite link to connect with a person", "yes"]], { first: { label: 'No: a coding task. Send "add stripe" to Claude', prompt: "add stripe" } });
    helper = () => ({ say, list: rows() });
    // "Press Enter again" is no answer here: Claude Code emptied the box.
    expect((await enter("add stripe")).split("\n")).toEqual(["Make an invite link to connect with a person?", "", HINT]);
    expect(await shown()).toEqual(["Make an invite link to connect with a person?", '  No: a coding task. Send "add stripe" to Claude', "  Yes: make an invite link to connect with a person", FOOT]);
    await key("down");
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("add stripe");
    await enter("add stripe");
    await key("up");
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer yes");
  });

  it("a newer question replaced the list: Enter sends nothing, and the newer one opens", async () => {
    await writeState(eve());
    await typed("");
    await key("down");
    await key("down");
    await new Promise((ok) => setTimeout(ok, 5));
    await writeState(held());
    expect(await key("return")).toBe(false);
    expect(box.text).toBe("");
    expect((await shown())[0]).toBe("Eve's message waits for your answer (#AB12CD34)");
  });

  it("a number is no answer to a yes/no question: no list over a typed 1, and no numbers in the rows", async () => {
    await writeState(eve());
    expect(await typed("1")).toEqual([]);
    expect((await typed("")).join("\n")).not.toMatch(/\d {2}/);
  });

  it("SECURITY: no row fires from a prompt that the person did not type, and the agent's question opens no list", async () => {
    helper = () => ({ say: EVE_SAY, list: eve() });
    // A prompt that the model, a tool, a channel or another plugin made: nothing runs, no list opens.
    for (const kind of ["agent", "tool", "channel", "plugin", "sdk"]) expect(await enter("yes", kind)).toMatch(/^✗ Not done/);
    expect(await enter("share eve it's me", "plugin")).toMatch(/^✗ Not done/);
    expect(ran).toEqual([]);
    expect(await shown()).toEqual([]);
    // A question that the agent's own call made: no list (only typed words answer it).
    await writeState({ [ME]: { ...eve()[ME], agent: true } });
    expect(await typed("")).toEqual([]);
    expect(await key("down")).toBe(true);
    // A row is only the person's own key in the box: the module sends its words through Claude Code's composer.
    await writeState(eve());
    await typed("");
    await key("down");
    await key("down");
    expect(await key("return")).toBe(true);
    expect(box.text).toBe("/peer yes");
  });
});

it("the module and the helper know one hint for a yes/no list", async () => {
  const { CHOOSE_ANSWER } = (await import("../../../plugin-anywhere/hooks/register.js" as string)) as { CHOOSE_ANSWER: string };
  const { CHOOSE_ANSWER: helper } = await import("../src/yesno.ts");
  expect(helper).toBe(`${CHOOSE_ANSWER} peerlink yes   or   peerlink no`);
  void vi;
});
