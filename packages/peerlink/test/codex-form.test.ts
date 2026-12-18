// Codex: a question of the person's own typed line opens as a form that Codex draws (MCP elicitation), with the same rows.
// The fake Codex here is an MCP client that says it draws forms (capabilities.elicitation), as Codex 0.178 does.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { chosenRow, codexNeverAsks, listForm, shortSay } from "../src/codex-form.ts";
import { ROW_TEXT } from "../src/access.ts";
import type { PickList } from "../src/store.ts";

type Form = { params: Record<string, any>; answer: (r: Record<string, unknown>) => void; at: number };

/** The fake Codex's forms: each one waits here until the test answers it. */
class Forms {
  list: Form[] = [];
  elicit = (params: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolve) => this.list.push({ params: params as Record<string, any>, answer: resolve, at: Date.now() }));
  async next(from: number, ms = 8000): Promise<Form> {
    for (const end = Date.now() + ms; ; ) {
      const f = this.list[from];
      if (f) return f;
      if (Date.now() > end) throw new Error(`no form #${from}`);
      await new Promise((r) => setTimeout(r, 30));
    }
  }
}

let relay: LocalRelay;
let ali = "";
let sara = "";
let codexHome = "";
const peers: Peer[] = [];
let app: Peer;
let plain: Peer;
let declining: Peer;
let saraSide: Peer;
const forms = new Forms();

const type = async (p: Peer, args: string): Promise<string> => {
  const r = (await p.signal({ event: "RunCommand", args, prefixed: true })) as { handled?: boolean; say?: string } | null;
  expect(r?.handled, args).toBe(true);
  return String(r!.say);
};
/** The session of a project folder. */
const endpoint = async (home: string, project: string): Promise<{ shares: string[]; rows?: Record<string, { row: string }> }> => {
  const f = JSON.parse(await fs.readFile(path.join(home, "endpoints.json"), "utf8")) as { byDir: Record<string, { dir: string; shares: string[] }> };
  return Object.values(f.byDir).find((e) => path.basename(e.dir) === project)!;
};
const picks = async (): Promise<Record<string, PickList>> => JSON.parse(await fs.readFile(path.join(ali, "state.json"), "utf8")).picks ?? {};
const rowsOf = (f: Form): Array<{ const: string; title: string }> => f.params.requestedSchema.properties.row.oneOf;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The value of a row of the form, by its words (the order of the rows is the list's own). */
const rowOf = (f: Form, title: string): string => rowsOf(f).find((r) => r.title === title)!.const;
/** A text answer that holds no row of a list and no hint to choose one: the form holds them. */
const noRows = (say: string) => {
  expect(say).not.toMatch(/^ {4}\d{1,2} {2}\S/m);
  expect(say).not.toMatch(/Choose a row|Type (?:the|its) number/);
};
/** Nothing of Sara's rights changed: no share, and no row. */
const noShare = async () => expect((await endpoint(ali, "app")).shares).toEqual([]);

beforeAll(async () => {
  relay = await startRelay();
  ali = await newHome("form-ali");
  sara = await newHome("form-sara");
  codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "pl-form-codex-"));
  initIdentity(ali, relay.url, "Ali");
  initIdentity(sara, relay.url, "Sara");
  const dir = path.join(ali, "projects", "app");
  const other = path.join(ali, "projects", "plain");
  const third = path.join(ali, "projects", "never");
  for (const d of [dir, other, third]) await fs.mkdir(d, { recursive: true });
  const env = { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", PEERLINK_AGENT: "codex", CODEX_HOME: codexHome };
  app = await startPeer(ali, "", { ...env, CLAUDE_PROJECT_DIR: dir }, { cwd: dir, elicit: forms.elicit });
  // A Codex that draws no forms (no capability): the text stays as it was.
  plain = await startPeer(ali, "", { ...env, CLAUDE_PROJECT_DIR: other }, { cwd: other });
  // A Codex that declines every form by itself at once (approval "never" chosen in its window, an editor that draws none).
  declining = await startPeer(ali, "", { ...env, CLAUDE_PROJECT_DIR: third }, { cwd: third, elicit: async () => ({ action: "decline" }) });
  const sdir = path.join(sara, "projects", "web");
  await fs.mkdir(sdir, { recursive: true });
  saraSide = await startPeer(sara, "", { PEERLINK_NAME: "", CLAUDE_PROJECT_DIR: sdir, PEERLINK_AGENT: "claude-code" }, { cwd: sdir });
  peers.push(app, plain, declining, saraSide);
  await saraSide.call("command", { args: `accept ${String((await app.call("command", { args: "invite" })).data.link)}` });
}, 120_000);
afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of [ali, sara, codexHome]) await fs.rm(h, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

describe("Codex: the rows of a typed line open as Codex's own form", () => {
  it("the form opens: the text is the question alone; the form has the rows in their order, the row that changes nothing marked", async () => {
    const n = forms.list.length;
    const say = await type(app, "share with sara");
    const f = await forms.next(n);
    expect(say.split("\n")[0]).toMatch(/^How can Sara use "app[^"]*"\?$/);
    noRows(say);
    expect(f.params.message).toMatch(/^How can Sara use "app[^"]*"\?$/);
    const titles = rowsOf(f).map((r) => r.title);
    for (const t of [ROW_TEXT.ask, ROW_TEXT.always, ROW_TEXT.me]) expect(titles).toContain(t);
    const nothing = rowsOf(f).filter((r) => /^Not now/.test(r.title));
    // (The one order of every list, fix-no-double-rows: the row that changes nothing comes first.)
    expect(rowsOf(f)[0]!.title).toMatch(/^Not now/);
    expect(nothing).toHaveLength(1);
    expect(f.params.requestedSchema.properties.row.default).toBe(nothing[0]!.const);
    // Enter by habit: the marked row. Nothing changes, and the typed number still works.
    f.answer({ action: "accept", content: { row: nothing[0]!.const } });
    await sleep(300);
    await noShare();
    expect(forms.list.length).toBe(n + 1);
    expect(Object.values(await picks()).some((p) => p.then.includes("share sara always allow"))).toBe(true);
  });

  it("a form that Codex declines by itself: the whole text with the numbered rows, as before", async () => {
    const say = await type(declining, "share with sara");
    expect(say).toMatch(/^How can Sara use "never[^"]*"\?\n\n {4}1 {2}/);
    expect(say).toContain(ROW_TEXT.always);
    expect(say).toMatch(/\n {2}Type its number: peerlink 2$/);
  });

  it("a declined or cancelled form changes nothing", async () => {
    for (const action of ["decline", "cancel"]) {
      const n = forms.list.length;
      await type(app, "share with sara");
      const f = await forms.next(n);
      await sleep(300);
      f.answer({ action });
      await sleep(300);
      await noShare();
      expect(forms.list.length, action).toBe(n + 1);
    }
  });

  it("the chosen row runs its own words as the person's line", async () => {
    const n = forms.list.length;
    await type(app, "share with sara");
    const f = await forms.next(n);
    await sleep(300);
    f.answer({ action: "accept", content: { row: rowOf(f, ROW_TEXT.always) } });
    let ep = await endpoint(ali, "app");
    for (const end = Date.now() + 5000; !ep.shares.length && Date.now() < end; await sleep(50)) ep = await endpoint(ali, "app");
    expect(ep.shares).toHaveLength(1);
    expect(Object.values(ep.rows ?? {}).map((r) => r.row)).toEqual(["always"]);
    // (Its answer is no list: no further form.)
    await sleep(500);
    expect(forms.list.length).toBe(n + 1);
    // (Back to no share, for the next tests: a line that takes access away.)
    expect(await type(app, "unshare sara")).toMatch(/^✓/);
    await noShare();
  });

  it("a newer list never takes the answer of an older form: a typed line closes it, and an agent's list ends its question", async () => {
    // A typed line while the form is open: that form ends; its late answer does nothing.
    let n = forms.list.length;
    await type(app, "share with sara");
    const old = await forms.next(n);
    await type(app, "unshare sara");
    old.answer({ action: "accept", content: { row: rowOf(old, ROW_TEXT.always) } });
    await sleep(500);
    await noShare();
    // The agent's own call makes the newest list: the person's form answers nothing then, and says so.
    n = forms.list.length;
    await type(app, "share with sara");
    const f = await forms.next(n);
    await app.callInTurn("share sara");
    await app.signal({ event: "Stop" });
    f.answer({ action: "accept", content: { row: rowOf(f, ROW_TEXT.me) } });
    await sleep(500);
    await noShare();
  });

  it("a strong row cannot be chosen by the model: not by its number, not by its words; and the model has no form to answer", async () => {
    await type(app, "share with sara");
    const before = forms.list.length;
    for (const args of ["2", "share sara always allow", "share sara it's me"]) {
      const r = await app.callInTurn(args);
      expect(r.text, args).not.toMatch(/✓ Sara is/);
    }
    await app.signal({ event: "Stop" });
    await noShare();
    // (The model's calls opened no form: only a typed line does.)
    await sleep(500);
    expect(forms.list.length - before).toBeLessThanOrEqual(1);
    // (A person's Esc: later than Codex's own answer would come.)
    await sleep(300);
    if (forms.list.length > before) forms.list.at(-1)!.answer({ action: "cancel" });
    await sleep(100);
  });

  it("a row that needs a text runs nothing from the form: its line says what to type", async () => {
    await saraSide.call("command", { args: "share with ali always allow" });
    let f: Form | null = null;
    for (const end = Date.now() + 10_000; !f; await sleep(200)) {
      if (Date.now() > end) throw new Error("no list with sara/web");
      const n = forms.list.length;
      const say = await type(app, "message");
      if (forms.list.length <= n) continue;
      const g = await forms.next(n);
      if (!rowsOf(g).some((r) => r.title.startsWith("sara/web"))) continue;
      expect(say.split("\n")[0]).toBe("Who gets the message?");
      noRows(say);
      f = g;
    }
    expect(f!.params.message).toBe("Who gets the message?");
    const rows = rowsOf(f!);
    const nothing = rows.filter((r) => /^(?:Not now|None of them)/.test(r.title));
    expect(nothing).toHaveLength(1);
    expect(f!.params.requestedSchema.properties.row.default).toBe(nothing[0]!.const);
    const web = rows.find((r) => r.title.startsWith("sara/web"))!;
    expect(web.title).toBe(`sara/web (type it: $peerlink ${web.const}: <text>)`);
    await sleep(300);
    const n = forms.list.length;
    f!.answer({ action: "accept", content: { row: web.const } });
    await sleep(500);
    expect(forms.list.length).toBe(n);
    expect(saraSide.events.filter((x) => x.meta.kind === "peer")).toEqual([]);
  });

  it("a Codex that draws no forms: the whole text with the numbered rows and 'Type its number', and no form is sent", async () => {
    const say = await type(plain, "share with sara");
    expect(say).toMatch(/^How can Sara use "plain[^"]*"\?\n\n {4}1 {2}/);
    expect(say).toMatch(/\n {2}Type its number: peerlink 2$/);
  });
});

describe("the form's parts", () => {
  const base = { at: Date.now(), id: "x", question: "Send it?" };
  it("a list with its own row that changes nothing: that row is marked, and no second one is added", () => {
    const f = listForm({ ...base, then: ["share sara ask first", "share sara always allow", "not now"], labels: ["Ask first", "Always allow", "Not now: share nothing."] });
    const p = (f.requestedSchema.properties as Record<string, any>).row;
    // (It comes first: the one order of every list.)
    expect(p.oneOf.map((r: { const: string }) => r.const)).toEqual(["3", "1", "2"]);
    expect(p.default).toBe("3");
  });
  it("a question with yes or no (words): its own first row comes first and is marked", () => {
    const list = { ...base, then: ["yes #AB12CD34", "no #AB12CD34"], labels: ["Yes: let my agent do it", "No: refuse it"], words: true, first: { label: "Not yet: keep it waiting" } } as PickList & { labels: string[] };
    const p = (listForm(list).requestedSchema.properties as Record<string, any>).row;
    expect(p.oneOf.map((r: { title: string }) => r.title)).toEqual(["Not yet: keep it waiting", "Yes: let my agent do it", "No: refuse it"]);
    expect(p.default).toBe("0");
    expect(chosenRow({ action: "accept", content: { row: "0" } }, list)).toBeNull();
    expect(chosenRow({ action: "accept", content: { row: "2" } }, list)).toBe(1);
    expect(chosenRow({ action: "accept", content: { row: "9" } }, list)).toBeNull();
    expect(chosenRow({ action: "decline" }, list)).toBeNull();
  });
  it("labels lose every sign of a terminal", () => {
    const p = (listForm({ ...base, then: ["message eve/x:"], labels: ["eve/\u001b[31mx\u0007\nnew line"] }).requestedSchema.properties as Record<string, any>).row;
    expect(p.oneOf[1].title).toBe("eve/x new line (type it: peerlink 1: <text>)");
  });
  it("the text where the form opens: the question alone, in one line", () => {
    expect(shortSay({ ...base, then: ["x"] }, "Send it?\n\n    1  a\n\n  Type the number: peerlink 1")).toBe("Send it?");
    expect(shortSay({ at: 1, then: ["x"] }, "Who gets it?\n\n    1  a")).toBe("Who gets it?");
  });
  it("a Codex that never asks (approval never) is known from its command line or its config", () => {
    expect(codexNeverAsks("codex --yolo", "")).toBe(true);
    expect(codexNeverAsks("codex -a never", "")).toBe(true);
    expect(codexNeverAsks("codex --ask-for-approval=never", "")).toBe(true);
    expect(codexNeverAsks("codex", 'approval_policy = "never"\n')).toBe(true);
    expect(codexNeverAsks("codex", 'model = "x"\n[profiles.fast]\napproval_policy = "never"\n')).toBe(false);
    expect(codexNeverAsks("codex", 'approval_policy = "on-request"\n')).toBe(false);
    expect(codexNeverAsks("codex resume", "")).toBe(false);
  });
});
