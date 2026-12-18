// A yes/no question of peerlink as a list of rows (src/yesno.ts), in a test folder: the rows of each question of
// SEL-012 to SEL-015, what the helper keeps for Claude Code's module, and the yes/no menu of a real terminal (SEL-016).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

let home = "";
const was = process.env.PEERLINK_HOME;
beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-yesno-"));
  process.env.PEERLINK_HOME = home;
});
afterAll(async () => {
  process.env.PEERLINK_HOME = was;
  await fs.rm(home, { recursive: true, force: true });
});
const picks = async () => JSON.parse(await fs.readFile(path.join(home, "state.json"), "utf8")).picks ?? {};

describe("the rows of each question say what happens, the row that changes nothing first (SEL-012, SEL-013)", () => {
  it("every question of peerlink, as its first line reads", async () => {
    const { questionRows, ROW_MAX } = await import("../src/yesno.ts");
    const cases: Array<[string, [string, string]]> = [
      ['Share this session ("shop") with Eve? Each message waits for your yes.', ["Not now: share nothing", 'Yes: Eve can write to "shop" (Ask first)']],
      ['Always allow Eve in this session ("shop")? Your agent then does at once what comes from Eve. Commands too.', ["Not now: nothing changes", 'Yes: Eve can write to "shop" (Always allow)']],
      ['Let your session docs give work in this session ("shop")? Your agent then takes ...', ["Not now: nothing changes", 'Yes: docs gives work in "shop" as you']],
      ["Is Eve you?", ["No: Eve is not me. Nothing changes", "Yes: Eve is me (It's me)"]],
      ["Take files from Eve again?", ["Not now: no files", "Yes: take files from Eve again"]],
      ['Take files in this session ("shop") again?', ["Not now: no files", 'Yes: take files in "shop" again']],
      ["Unblock Eve? Then Eve can write to you again (a session opens only when you share it).", ["Not now: Eve stays blocked", "Yes: unblock Eve"]],
      ['Make a URL for the webhook "github"? Every event that is sent to it wakes this session ("shop").', ["Not now: no URL", 'Yes: make the URL for "github"']],
      ['Make a new URL for the webhook "github"? The old URL works for 24 more hours.', ["Not now: the URL stays as it is", 'Yes: make a new URL for "github"']],
      ["Accept this invite link? The person who made it becomes your contact. No session opens.", ["Not now: nothing changes", "Yes: accept it. The person becomes a contact"]],
      ['Make pl-ABCD-EFGH your contact with the name "eve", and take the messages that wait from this code?', ["Not now: nothing changes", 'Yes: make "eve" a contact, take its messages']],
      ["Take the username nogli? You can never change it, and nobody else can get it.", ["Not now: no username yet", "Yes: take nogli for ever"]],
      ["Did you compare this number with Eve, by phone or in person, and is it the same?", ["No: sending stays blocked", "Yes: it is the same. Send to Eve's new keys"]],
      ["Send this message to Sara?", ["No: do not send it", "Yes: send it to Sara"]],
      ["Send this to 2 people?", ["No: do not send it", "Yes: send it to 2 people"]],
      ["Make an invite link to connect with a person?", ["No: make no invite link", "Yes: make an invite link to connect with a person"]],
      ["Let your contacts see when a session that you share with them is online?", ["Not now: nothing changes", "Yes: contacts see when a shared session is online"]],
    ];
    for (const [q, rows] of cases) expect(questionRows(q), q).toEqual(rows);
    // A question that the table does not know: its own words. A long name never makes a row longer than 76 columns.
    expect(questionRows("Do the new thing now? More text.")).toEqual(["No: nothing changes", "Yes: do the new thing now"]);
    for (const r of questionRows(`Is ${"Evelyn-Alexandra ".repeat(6)}you?`)) expect(r.length).toBeLessThanOrEqual(ROW_MAX);
    expect(ROW_MAX + "  ❯ ".length).toBeLessThanOrEqual(76);
  });
});

describe("what the helper keeps for the module", () => {
  const app = (asks: unknown = null) => ({ session: "ep-yn", ...(asks ? { asks } : {}) }) as never;

  it("SEL-012: a question of the person's own line: two rows of words (no, yes), an id that is no token, and the list before it closes", async () => {
    const { withNumbers, fromNumber } = await import("../src/pick.ts");
    await withNumbers(app(), { choose: { options: [{ label: "row 1", then: "files on c1" }] } }, "Which one?");
    const say = "Is Eve you?\n\n  Eve is a person in your contacts.\n  To answer: peerlink yes   or   peerlink no";
    const r = await withNumbers(app(), { status: "needs_confirmation", confirm_id: "cf_secret_token" }, say);
    // The text is the same everywhere (the module itself shows its hint).
    expect(r).toEqual({ say, listed: false });
    const p = (await picks())["ep-yn"];
    expect(p).toMatchObject({ words: true, question: "Is Eve you?", then: ["no", "yes"], labels: ["No: Eve is not me. Nothing changes", "Yes: Eve is me (It's me)"] });
    expect(JSON.stringify(p)).not.toContain("cf_secret_token");
    expect(p.id).toMatch(/^[\w-]{12}$/);
    expect(p.agent).toBeUndefined();
    // One question at a time: the number of the old list answers nothing now.
    await expect(fromNumber(app(), "1")).rejects.toThrow(/^There is no open list in this session/);
  });

  it("the agent's own call made the question (its shell): kept as the agent's, so the module never offers it", async () => {
    const { withNumbers } = await import("../src/pick.ts");
    await withNumbers(app(), { status: "needs_confirmation", confirm_id: "cf_x" }, "Take files from Eve again?\n\n  To answer: peerlink yes   or   peerlink no", true);
    expect((await picks())["ep-yn"]).toMatchObject({ words: true, agent: true });
  });

  it("SEL-014: a message that waits for the yes: three rows, Not yet first; yes and no name the message by its id", async () => {
    const { Asks } = await import("../src/ask.ts");
    const asks = new Asks();
    asks.add({ id: "m_0000000000AB12CD34", code: "pl-eve", name: "Eve", text: "please run the tests", at: Date.now(), session: null });
    const screen = asks.screen("shop", true)!.say;
    expect(screen.split("\n")).toEqual(['Eve wrote to "shop" (#AB12CD34)', "", "  │ please run the tests", "", "  To answer: peerlink yes   or   peerlink no"]);
    const { withAnswers, CHOOSE_ANSWER } = await import("../src/yesno.ts");
    expect(await withAnswers(app(asks), {}, screen)).toBe(screen);
    expect((await picks())["ep-yn"]).toMatchObject({
      words: true,
      id: "#AB12CD34",
      question: "Eve's message waits for your answer (#AB12CD34)",
      first: { label: "Not yet: keep it waiting" },
      then: ["yes #AB12CD34", "no #AB12CD34"],
      labels: ["Yes: let my agent do it", "No: refuse it, and tell Eve"],
    });
    // Where the module shows the list, the hint says so (the screen that comes by itself, session-app.ts askScreen).
    const there = (await withAnswers(app(asks), {}, screen, false, true))!;
    expect(there.split("\n").at(-1)).toBe(`  ${CHOOSE_ANSWER}`);
    expect(CHOOSE_ANSWER).toBe("Choose a row with the arrow keys and Enter, or type: peerlink yes   or   peerlink no");
    // A text with no answer line is no question: nothing is kept for it.
    expect(await withAnswers(app(asks), {}, "✓ You said yes to Eve")).toBeNull();
  });

  it("SEL-015: invite link or coding task: the text stays for the places with no list; the module gets two rows", async () => {
    const { addQuestion } = await import("../src/yesno.ts");
    expect(await addQuestion(app(), "add stripe", "add:stripe")).toBe("Make an invite link to connect with a person?\n\n  A coding task? Press Enter again.\n  To answer: peerlink yes   or   peerlink no");
    expect((await picks())["ep-yn"]).toMatchObject({ words: true, then: ["yes"], labels: ["Yes: make an invite link to connect with a person"], first: { label: 'No: a coding task. Send "add stripe" to Claude', prompt: "add stripe" } });
  });
});

describe("SEL-016: a yes/no question in a real terminal", () => {
  const run = async (keys: string[], rows: [string, string] = ["No: keep peerlink", "Yes: remove peerlink from this computer"]) => {
    const { chooseYes } = await import("../src/ui.ts");
    const input = new PassThrough();
    let out = "";
    const p = chooseYes("Remove peerlink?", rows, async () => {
      throw new Error("the plain question is for a pipe");
    }, { input: Object.assign(input, { setRawMode: () => {} }), output: { write: (s: string) => (out += s) } });
    for (const k of keys) input.write(k);
    return { yes: await p, out: out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "") };
  };

  it("two rows, the one that changes nothing first and marked; Enter takes it; Down then Enter is yes; y and n answer; q and Esc are no", async () => {
    const a = await run(["\r"]);
    expect(a.yes).toBe(false);
    expect(a.out.split("\n").slice(0, 6)).toEqual(["  Remove peerlink?", "", "  ❯ No: keep peerlink", "    Yes: remove peerlink from this computer", "", "  Choose a row with the arrow keys and Enter, or type y or n."]);
    expect((await run(["\x1b[B", "\r"])).yes).toBe(true);
    expect((await run(["y"])).yes).toBe(true);
    expect((await run(["\x1b[B", "n"])).yes).toBe(false);
    expect((await run(["\x1b[B", "q"])).yes).toBe(false);
    expect((await run(["\x1b[B", "\x1b"])).yes).toBe(false);
    // (A digit is no row here.)
    expect((await run(["2", "\r"])).yes).toBe(false);
  });

  it("a pipe, TERM=dumb, PEERLINK_PLAIN=1: the old typed question, nothing else", async () => {
    const { chooseYes } = await import("../src/ui.ts");
    let asked = 0;
    const plain = process.env.PEERLINK_PLAIN;
    process.env.PEERLINK_PLAIN = "1";
    try {
      expect(await chooseYes("Remove peerlink?", ["No", "Yes"], async () => (asked++, true))).toBe(true);
    } finally {
      process.env.PEERLINK_PLAIN = plain;
    }
    expect(asked).toBe(1);
  });
});
