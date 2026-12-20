// pick.ts on its own, in a test folder: what a list keeps, how it is cut, and which list a typed number answers.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

let home = "";
const was = process.env.PEERLINK_HOME;
beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-pick-unit-"));
  process.env.PEERLINK_HOME = home;
});
afterAll(async () => {
  process.env.PEERLINK_HOME = was;
  await fs.rm(home, { recursive: true, force: true });
});

const app = { session: "ep-unit" } as never;
const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `row ${i + 1}`, then: `files on c${i + 1}` }));
const picks = async () => JSON.parse(await fs.readFile(path.join(home, "state.json"), "utf8")).picks ?? {};

describe("a list of the helper", () => {
  it("keeps its id, its question and the words of each row; a list of more than 20 rows says how many are not shown", async () => {
    const { withNumbers } = await import("../src/pick.ts");
    const r = await withNumbers(app, { choose: { question: "Which one?", options: rows(23) } }, "Which one?");
    // (Its rows all do something: a first row "Not now" does nothing, and it is the marked one. pick.ts withNotNow)
    // (The row "Not now" takes no place of a row: the list keeps its 20.)
    expect(r.say).toMatch(/\n {4} 1 {2}Not now\n[\s\S]*\n {4}21 {2}row 20\n {2}3 more are not shown\. To reach one, type its name\.\n\n {2}Type its number: peerlink 2$/);
    const p = (await picks())["ep-unit"];
    expect(p).toMatchObject({ question: "Which one?", labels: ["Not now", ...rows(20).map((x) => x.label)], then: ["not now", ...rows(20).map((x) => x.then)] });
    expect(p.id).toMatch(/^[\w-]{8}$/);
    expect(p.agent).toBeUndefined();
  });

  it("the agent's list replaces the person's list, says to type words, and no number of it runs (SEL-007)", async () => {
    const { withNumbers, fromNumber } = await import("../src/pick.ts");
    await withNumbers(app, { choose: { options: rows(2) } }, "Which one?");
    expect(await fromNumber(app, "1")).toBe("not now");
    expect(await fromNumber(app, "3")).toBe("files on c2");
    const b = await withNumbers(app, { choose: { options: [{ label: "the old link", then: "uninvite abc" }] } }, "Remove which?", true);
    expect(b.say.split("\n").at(-1)).toBe("  To choose one, type its words, for example: peerlink uninvite abc");
    await expect(fromNumber(app, "1")).rejects.toThrow("✗ A number does not choose a row of your agent's list\n\n  To choose one, type its words:\n    peerlink uninvite abc");
  });

  it("the agent's tool list (savePicks) is the agent's too, also when the person's prompt asked for it", async () => {
    const { savePicks, fromNumber } = await import("../src/pick.ts");
    await savePicks("ep-unit", ["share sara ask first"], false);
    expect((await picks())["ep-unit"].agent).toBe(true);
    await expect(fromNumber(app, "1")).rejects.toThrow(/^✗ A number does not choose a row of your agent's list/);
  });

  it("an answer of the person that is no list closes the list (SEL-008); the agent's answer with no list does not", async () => {
    const { withNumbers, fromNumber } = await import("../src/pick.ts");
    await withNumbers(app, { choose: { options: rows(2) } }, "Which one?");
    await withNumbers(app, {}, "✓ Done", true);
    expect(await fromNumber(app, "2")).toBe("files on c1");
    await withNumbers(app, {}, "Is Eve you?\n\n  To answer: peerlink yes   or   peerlink no");
    // (A number never answers a yes/no question: 42f3cb4c.)
    await expect(fromNumber(app, "1")).rejects.toThrow("✗ A number does not answer a message that waits\n\n  To answer the question: peerlink yes   or   peerlink no");
    // (The list of this session is now the yes/no question: its rows are words, never a number. yesno.ts)
    expect((await picks())["ep-unit"]).toMatchObject({ words: true, then: ["no", "yes"], labels: ["No: Eve is not me. Nothing changes", "Yes: Eve is me (It's me)"] });
  });

  it("the answer of a line that waited for the end of a turn keeps the list that the person opened meanwhile", async () => {
    const { withNumbers, fromNumber } = await import("../src/pick.ts");
    await withNumbers(app, { choose: { options: rows(2) } }, "Which one?");
    // The kept line goes out at the end of the turn, and its answer is no list: the open list stays.
    await withNumbers(app, {}, "✓ Sent to sara", false, null, true);
    expect(await fromNumber(app, "2")).toBe("files on c1");
    // A line typed now, with no list in its answer, closes it as before.
    await withNumbers(app, {}, "✓ Done");
    await expect(fromNumber(app, "2")).rejects.toThrow("No list is open in this session");
  });

  it("one order for every list: the row that changes nothing comes first, also when its maker put it last (access.ts safeFirst)", async () => {
    const { withNumbers } = await import("../src/pick.ts");
    const r = await withNumbers(app, { choose: { options: [{ label: "Keep both", then: "save a as a-2" }, { label: "Replace a", then: "save a over a" }, { label: "Not now", then: "not now save a" }] } }, "a is here already");
    expect(r.say).toMatch(/\n {4}1 {2}Not now\n {4}2 {2}Keep both\n {4}3 {2}Replace a\n/);
    expect((await picks())["ep-unit"].then).toEqual(["not now save a", "save a as a-2", "save a over a"]);
    const { ROW_TEXT } = await import("../src/access.ts");
    for (const t of Object.values(ROW_TEXT)) expect(t.length).toBeLessThanOrEqual(76);
  });

  it("a list whose rows all do something gets a first row Not now; a list that only writes into the box and the agent's list get none", async () => {
    const { withNumbers } = await import("../src/pick.ts");
    const send = await withNumbers(app, { choose: { options: [{ label: "sara/web", then: "message sara/web: hi" }, { label: "sara/api", then: "message sara/api: hi" }] } }, "Which session should get it?");
    expect(send.say).toMatch(/\n {4}1 {2}Not now\n {4}2 {2}sara\/web\n {4}3 {2}sara\/api\n/);
    expect((await picks())["ep-unit"].then[0]).toBe("not now send");
    const fill = await withNumbers(app, { choose: { options: [{ label: "sara/web", then: "message sara/web:" }] } }, "Who gets the message?");
    expect(fill.say).toMatch(/\n {4}1 {2}sara\/web\n/);
    const kept = await withNumbers(app, { choose: { options: [{ label: "sara/web", then: "message sara/web:" }] }, keep: "hi" }, 'Who gets "hi"?');
    expect(kept.say).toMatch(/\n {4}1 {2}Not now\n {4}2 {2}sara\/web\n/);
    const agent = await withNumbers(app, { choose: { options: [{ label: "the old link", then: "uninvite abc" }] } }, "Remove which?", true);
    expect(agent.say).not.toContain("Not now");
    // (No module, a terminal with no TTY, Antigravity: the text has the numbers and its one true step, never the arrow keys.)
    expect(send.say.split("\n").at(-1)).toBe("  Type its number: peerlink 2");
    expect(send.say).not.toContain("arrow keys");
    expect(fill.say.split("\n").at(-1)).toBe("  Type its number: peerlink 1: <text>");
    const { notNowAnswer } = await import("../src/pick.ts");
    expect(notNowAnswer(["send"])).toBe("✗ Not sent");
  });
});
