// OpenCode: the share list that the person's own prompt asked for opens in the window as OpenCode's own list
// (ui.dialog.select, drawn by tui.js); a chosen row goes back as the person's own line.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { opencodeTuiPart } from "../src/install.ts";
import { ownRows, savePicks } from "../src/pick.ts";

type Dialog = { title: string; options: Array<{ title: string; value: string }>; current?: string };
type Tui = {
  default: { id: string; setup(ctx: unknown): () => void };
  peerlinkLists(ctx: unknown, dir: string, since?: number): () => void;
};

let home = "";
let dir = "";
let tui: Tui;
const SESSION = "e0000000000000000001";

/** A fake OpenCode window: its dialogs wait until the test answers them; its prompts are recorded. */
function fakeWindow(route: unknown = { type: "session", sessionID: "ses_1" }) {
  const w = {
    dialogs: [] as Array<{ d: Dialog; answer: (v: string | undefined) => void }>,
    prompts: [] as Array<Record<string, unknown>>,
    ctx: null as unknown,
  };
  w.ctx = {
    location: { directory: dir },
    ui: { dialog: { select: (d: Dialog) => new Promise((answer) => w.dialogs.push({ d, answer })) }, router: { current: () => route } },
    client: { session: { prompt: async (x: Record<string, unknown>) => void w.prompts.push(x) } },
  };
  return w;
}
const until = async (pred: () => boolean, ms = 4000) => {
  for (const end = Date.now() + ms; !pred(); await new Promise((r) => setTimeout(r, 30))) if (Date.now() > end) throw new Error("timed out");
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-oclist-"));
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-oclist-dir-"));
  process.env.PEERLINK_HOME = home;
  await fs.writeFile(path.join(home, "endpoints.json"), JSON.stringify({ byDir: { [`${dir}#opencode`]: { id: SESSION, name: "shop-opencode", dir, shares: [] } } }));
  const f = path.join(home, "tui.mjs");
  await fs.writeFile(f, opencodeTuiPart(home));
  tui = (await import(`${pathToFileURL(f).href}?${Date.now()}`)) as Tui;
});
afterEach(async () => {
  delete process.env.PEERLINK_HOME;
  await fs.rm(home, { recursive: true, force: true });
  await fs.rm(dir, { recursive: true, force: true });
});

const THREE = ["share sara ask first", "share sara always allow", "share sara it's me"];

describe("OpenCode: the person's own share list is OpenCode's own list", () => {
  it("the rows, their words, and 'Not now' marked; the list's own 'not now' row is the marked one", async () => {
    const own = ownRows(THREE);
    expect(own).toEqual({ own: true, labels: ["Ask first", "Always allow", "It's me"], question: "How can sara use this session?" });
    const w = fakeWindow();
    const stop = tui.peerlinkLists(w.ctx, dir, Date.now() - 1000);
    await savePicks(SESSION, THREE, false);
    await until(() => w.dialogs.length === 1);
    const d = w.dialogs[0]!.d;
    expect(d.title).toBe("How can sara use this session?");
    // (The row that changes nothing comes first: the one order of every list.)
    expect(d.options.map((o) => o.title)).toEqual(["Not now: change nothing", "1  Ask first", "2  Always allow", "3  It's me"]);
    expect(d.current).toBe(d.options[0]!.value);
    w.dialogs[0]!.answer(undefined);
    await savePicks(SESSION, [...THREE, "not now"], false);
    await until(() => w.dialogs.length === 2);
    const d4 = w.dialogs[1]!.d;
    expect(d4.options).toHaveLength(4);
    expect(d4.options[0]!.title).toBe("4  Not now");
    expect(d4.current).toBe(d4.options[0]!.value);
    // (Its own "not now" row runs nothing here: nothing to tell the agent.)
    w.dialogs[1]!.answer(d4.current);
    await sleep(500);
    expect(w.prompts).toEqual([]);
    stop();
  });

  it("the chosen row goes back as the person's own line, once; the list must still be the newest", async () => {
    const w = fakeWindow();
    const stop = tui.peerlinkLists(w.ctx, dir, Date.now() - 1000);
    await savePicks(SESSION, THREE, false);
    await until(() => w.dialogs.length === 1);
    w.dialogs[0]!.answer("1");
    await until(() => w.prompts.length === 1);
    expect(w.prompts[0]).toEqual({ sessionID: "ses_1", text: "peerlink share sara always allow" });
    await sleep(600);
    expect(w.dialogs).toHaveLength(1);
    stop();
  });

  it("'Not now', Esc and a newer list send nothing", async () => {
    const w = fakeWindow();
    const stop = tui.peerlinkLists(w.ctx, dir, Date.now() - 1000);
    await savePicks(SESSION, THREE, false);
    await until(() => w.dialogs.length === 1);
    w.dialogs[0]!.answer(w.dialogs[0]!.d.current);
    await savePicks(SESSION, THREE, false);
    await until(() => w.dialogs.length === 2);
    w.dialogs[1]!.answer(undefined);
    // A newer list while the dialog is open: the old dialog's row runs nothing.
    await savePicks(SESSION, THREE, false);
    await until(() => w.dialogs.length === 3);
    const old = w.dialogs[2]!;
    await savePicks(SESSION, ["share sara ask first"], false);
    old.answer("1");
    await sleep(600);
    expect(w.prompts).toEqual([]);
    stop();
  });

  it("the agent's own list is never offered; nor a list in another folder, an old one, or one outside a session view", async () => {
    const w = fakeWindow();
    const stop = tui.peerlinkLists(w.ctx, dir, Date.now() - 1000);
    // The agent's call (no prompt of the person asked for it): no dialog.
    await savePicks(SESSION, THREE, true);
    await sleep(600);
    expect(w.dialogs).toEqual([]);
    // Another folder's session.
    await savePicks("e0000000000000000002", THREE, false);
    await sleep(600);
    expect(w.dialogs).toEqual([]);
    stop();
    // Made before this window opened.
    await savePicks(SESSION, THREE, false);
    const later = fakeWindow();
    const stop2 = tui.peerlinkLists(later.ctx, dir);
    await sleep(600);
    expect(later.dialogs).toEqual([]);
    stop2();
    // The window shows no session (its home screen).
    const homeView = fakeWindow({ type: "home" });
    const stop3 = tui.peerlinkLists(homeView.ctx, dir, Date.now() - 60_000);
    await savePicks(SESSION, THREE, false);
    await sleep(600);
    expect(homeView.dialogs).toEqual([]);
    stop3();
  });

  it("a number still answers none of it (the list stays the agent's)", async () => {
    await savePicks(SESSION, THREE, false);
    const p = JSON.parse(await fs.readFile(path.join(home, "state.json"), "utf8")).picks[SESSION];
    expect(p).toMatchObject({ agent: true, own: true });
  });

  it("the window file still comes and goes with the window", async () => {
    const close = tui.default.setup({ location: { directory: dir } });
    const files = async () => (await fs.readdir(path.join(home, "run"))).filter((f) => /^ocw-\d+\.json$/.test(f));
    expect(await files()).toHaveLength(1);
    close();
    expect(await files()).toHaveLength(0);
  });
});
