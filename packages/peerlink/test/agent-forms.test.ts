// How peerlink's answers reach the person in OpenCode and Codex.
// OpenCode: a fake OpenCode around the real plugin, and the real window part (tui.js of setup) with a fake toast. A private
// line that the person types never reaches the model; its answer is a toast that only the person sees.
// Codex: the real prompt hook: an answer is "Hook stopped", never "Blocked by hook"; a notice is whole, and its own entry.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PRIVATE_REFUSED, plainPlugin, privateTyped, windowNotice, type OcCommand, type OcContext } from "../src/opencode-plugin.ts";
import { opencodeTuiPart } from "../src/install.ts";
import { NOT_HERE_HEAD, notHere, terminalLine } from "../src/private-here.ts";
import { personLine } from "../../../plugin/hooks/lib.mjs";
import { PKG } from "./fixtures/global-setup.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { barNotice, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

describe("one answer for a private line typed in OpenCode", () => {
  it("names the one terminal line, never the address or the code, and fits 80 columns", () => {
    expect(notHere("email sara@mail.example")).toBe(`${NOT_HERE_HEAD}\n\n  To do it in a terminal: peerlink email`);
    expect(notHere("org sara@work.example")).toBe(`${NOT_HERE_HEAD}\n\n  To do it in a terminal: peerlink org`);
    expect(notHere("4821 7730")).toBe(`${NOT_HERE_HEAD}\n\n  To use the code in a terminal: peerlink <the 8 digits>`);
    expect(terminalLine("email off")).toBe("peerlink email off");
    expect(terminalLine("email off later")).toBe("peerlink email off later");
    expect(terminalLine("email off sara@mail.example")).toBe("peerlink email off <address>");
    expect(terminalLine("webhook start Stripe whsec_abc123")).toBe("peerlink webhook start stripe <signing secret>");
    for (const w of ["email sara@mail.example", "org sara@work.example", "4821 7730", "٤٨٢١ ٧٧٣٠", "email off sara@mail.example", "webhook start stripe whsec_abc123"]) {
      const t = notHere(w);
      expect(t, w).not.toMatch(/sara@|4821|٤٨٢١|whsec/);
      for (const l of t.split("\n")) expect(l.length, l).toBeLessThanOrEqual(80);
    }
  });
});

describe("FORM-010: one notice is one block, whole, and visibly peerlink's (Codex)", () => {
  it("every notice starts with peerlink:, is never cut, gets no dot after a line to type, and a block keeps its lines", () => {
    const long = `a message waits: ${"word ".repeat(80).trim()}`;
    expect(personLine(long)).toBe(`peerlink: ${long}.`);
    expect(personLine("Sara accepted your invite")).toBe("peerlink: Sara accepted your invite.");
    expect(personLine("Sara accepted your invite.")).toBe("peerlink: Sara accepted your invite.");
    expect(personLine("this session is shared with sara. To stop it: peerlink unshare")).toBe("peerlink: this session is shared with sara. To stop it: peerlink unshare");
    expect(personLine("peerlink: already marked")).toBe("peerlink: already marked.");
    expect(personLine("✗ Not sent\n\n  You typed this:\n  │ hi")).toBe("peerlink: ✗ Not sent\n\n  You typed this:\n  │ hi");
    expect(personLine("first\nsecond")).toBe("peerlink: first\n  second");
  });
});

// ------------------------------------------------------------------ OpenCode

describe("OpenCode: a typed private line never reaches the model; the person reads the answer as a toast of the window", () => {
  let home: string;
  let dir: string;
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-forms-"));
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-formsdir-"));
    await fs.mkdir(path.join(home, "run"), { recursive: true });
  });
  afterEach(async () => {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** A fake OpenCode around the plugin: what reaches the model (prompts, synthetic lines), and its command list. */
  function fakeOpenCode() {
    const o = {
      prompt: (_e: { sessionID: string; delivery: string; prompt?: { text?: string } }): void | Promise<void> => {},
      transforms: 0,
      commands: [] as OcCommand[],
      synthetic: [] as Array<Record<string, unknown>>,
      prompts: [] as Array<Record<string, unknown>>,
    };
    const ctx = {
      location: { directory: dir },
      options: {},
      session: {
        synthetic: async (x: Record<string, unknown>) => (o.synthetic.push(x), { id: `in-${o.synthetic.length}` }),
        list: async () => ({ data: [{ id: "ses_1" }] }),
        hook: async (_n: "prompt", cb: typeof o.prompt) => ((o.prompt = cb), { dispose() {} }),
        prompt: async (x: Record<string, unknown>) => void o.prompts.push(x),
      },
      permission: { hook: async () => ({ dispose() {} }) },
      event: {
        subscribe: async function* (opts?: { signal?: AbortSignal }) {
          while (!opts?.signal?.aborted) await new Promise((r) => setTimeout(r, 50));
        },
      },
      mcp: { transform: async () => (o.transforms++, { dispose() {} }), list: async () => [] },
      command: { transform: async (cb: (ed: { add(c: OcCommand): void }) => void) => (cb({ add: (c) => o.commands.push(c) }), { dispose() {} }) },
    } as unknown as OcContext;
    return { o, ctx };
  }

  /** The real tui.js of setup, in a window of `dir`, with a toast that records what the person sees. */
  async function openWindow(withToast = true) {
    const f = path.join(home, `tui-${Date.now()}-${Math.random()}.mjs`);
    await fs.writeFile(f, opencodeTuiPart(home));
    const tui = (await import(pathToFileURL(f).href)) as { default: { setup(ctx: unknown): () => void } };
    const toasts: Array<{ title?: string; message: string; variant?: string; duration?: number }> = [];
    const close = tui.default.setup({ location: { directory: dir }, ...(withToast ? { ui: { toast: { show: (t: (typeof toasts)[number]) => void toasts.push(t) } } } : {}) });
    return { toasts, close };
  }
  const until = async (pred: () => boolean, ms = 4000) => {
    for (const end = Date.now() + ms; !pred(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error("timed out");
  };
  const noticeFiles = async () => (await fs.readdir(path.join(home, "run"))).filter((f) => /^ocn-/.test(f));

  it("a typed private line never goes on to the model: the prompt fails, nothing wakes, and the window shows the terminal line", async () => {
    const { o, ctx } = fakeOpenCode();
    const stop = await plainPlugin({ home }).setup(ctx);
    const w = await openWindow();
    for (const [text, line] of [
      ["peerlink email omar@example.com", "To do it in a terminal: peerlink email"],
      ["/peer org omar@work.example", "To do it in a terminal: peerlink org"],
      ["/peerlink email off omar@example.com", "To do it in a terminal: peerlink email off <address>"],
      ["peerlink 4821 7730", "To use the code in a terminal: peerlink <the 8 digits>"],
    ] as const) {
      await expect(o.prompt({ sessionID: "ses_1", delivery: "steer", prompt: { text } }), text).rejects.toThrow(PRIVATE_REFUSED);
      await until(() => w.toasts.length > 0);
      const t = w.toasts.shift()!;
      expect(t, text).toMatchObject({ title: "peerlink", message: `${NOT_HERE_HEAD}\n\n  ${line}`, variant: "warning" });
      expect(t.message).not.toMatch(/omar@|4821/);
    }
    // Nothing woke for it, nothing reached the model, and the notice file is gone after the toast.
    expect(o.transforms).toBe(0);
    expect([o.prompts, o.synthetic]).toEqual([[], []]);
    await until(() => true);
    expect(await noticeFiles()).toEqual([]);
    // A sentence about mail, and digits with no open code, are the model's.
    for (const text of ["please mail omar@example.com", "the port is 4821 7730", "4821 7730"]) await o.prompt({ sessionID: "ses_1", delivery: "steer", prompt: { text } });
    stop();
    w.close();
  });

  it("the 8 digits alone while a code from a mail waits: stopped too; the /peer command with a private line asks no model", async () => {
    await fs.writeFile(path.join(home, "run", "code-open"), String(Date.now() + 600_000));
    expect(privateTyped("4821-7730", home, "ses_1")).toBe("4821-7730");
    expect(privateTyped("my port is 48217730", home, "ses_1")).toBeNull();
    // The secret of a service alone, while a webhook waits for it.
    const key = "5e".repeat(32);
    expect(privateTyped(key, home, "ses_1")).toBeNull();
    await fs.writeFile(path.join(home, "run", "secret-open"), JSON.stringify({ until: Date.now() + 60_000, waits: [{ service: "sentry", name: "web" }] }));
    expect(privateTyped(key, home, "ses_1")).toBe(`webhook start sentry web ${key}`);
    await fs.rm(path.join(home, "run", "secret-open"));
    const { o, ctx } = fakeOpenCode();
    const stop = await plainPlugin({ home }).setup(ctx);
    const w = await openWindow();
    await expect(o.prompt({ sessionID: "ses_1", delivery: "steer", prompt: { text: "4821 7730" } })).rejects.toThrow(PRIVATE_REFUSED);
    await o.commands[0]!.execute({ sessionID: "ses_1", prompt: { text: "email omar@example.com" } });
    await until(() => w.toasts.length >= 2);
    expect(w.toasts.map((t) => t.message.split("\n").at(-1))).toEqual(["  To use the code in a terminal: peerlink <the 8 digits>", "  To do it in a terminal: peerlink email"]);
    expect([o.transforms, o.prompts.length, o.synthetic.length]).toEqual([0, 0, 0]);
    stop();
    w.close();
  });

  it("the answer waits for a window: none open, the file stays; the next window shows it once; a window of another folder does not", async () => {
    expect(windowNotice(home, dir, "Sara accepted your invite")).toBe(true);
    const other = await fs.mkdtemp(path.join(os.tmpdir(), "pl-formsother-"));
    const f = path.join(home, "tui-other.mjs");
    await fs.writeFile(f, opencodeTuiPart(home));
    const shownOther: unknown[] = [];
    const closeOther = ((await import(pathToFileURL(f).href)) as { default: { setup(ctx: unknown): () => void } }).default.setup({ location: { directory: other }, ui: { toast: { show: (t: unknown) => void shownOther.push(t) } } });
    await new Promise((r) => setTimeout(r, 1200));
    expect(shownOther).toEqual([]);
    expect(await noticeFiles()).toHaveLength(1);
    // A window with no toast (another OpenCode): the notice stays for the next one.
    const bare = await openWindow(false);
    await new Promise((r) => setTimeout(r, 300));
    expect(await noticeFiles()).toHaveLength(1);
    bare.close();
    const w = await openWindow();
    await until(() => w.toasts.length === 1);
    expect(w.toasts[0]).toMatchObject({ title: "peerlink", message: "Sara accepted your invite", variant: "info" });
    await new Promise((r) => setTimeout(r, 1200));
    expect(w.toasts).toHaveLength(1);
    expect(await noticeFiles()).toEqual([]);
    w.close();
    closeOther();
    await fs.rm(other, { recursive: true, force: true });
  });
});

// ------------------------------------------------------------------ Codex

describe("FORM-009/010, Codex: the real prompt hook", () => {
  let relay: LocalRelay;
  const homes: string[] = [];
  const peers: Peer[] = [];
  beforeAll(async () => {
    relay = await startRelay();
  }, 60_000);
  afterAll(async () => {
    for (const p of peers) await p.close();
    await relay?.dispose();
    for (const h of homes) await fs.rm(h, { recursive: true, force: true });
  });
  async function person(label: string, display: string, agent: string): Promise<{ p: Peer; home: string }> {
    const home = await newHome(label);
    homes.push(home);
    initIdentity(home, relay.url, display);
    const dir = path.join(home, "projects", "app");
    await fs.mkdir(dir, { recursive: true });
    const p = await startPeer(home, "", { PEERLINK_AGENT: agent, PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
    peers.push(p);
    return { p, home };
  }
  /** The real hook, as Codex runs it. */
  async function codexHook(home: string, event: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const env: Record<string, string | undefined> = { ...process.env, PEERLINK_HOME: home, PEERLINK_TEST_CLAUDE_ARGS: "", PEERLINK_TEST_CODEX_ARGS: "codex" };
    delete env.CLAUDE_PID;
    const child = spawn(process.execPath, [path.join(PKG, "../../plugin/hooks/signal.mjs"), event, "--codex"], { env, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stdin.end(JSON.stringify({ cwd: process.cwd(), hook_event_name: event, ...input }));
    await new Promise((r) => child.on("exit", r));
    return out ? (JSON.parse(out) as Record<string, unknown>) : null;
  }

  it("an answer is a stopped prompt (\"Hook stopped\"), never \"Blocked by hook\"; a notice that waits comes with it as its own entry, whole", async () => {
    const ali = await person("fx-ali", "Ali", "codex");
    const sara = await person("fx-sara", "Sara", "claude-code");
    await ali.p.signal({ event: "SessionStart", session_id: "thread-1" });
    const inv = await ali.p.call("create_invite", {});
    expect((await sara.p.call("accept_invite", { link: inv.data.link })).isError).toBe(false);
    expect(await barNotice(ali.home, "Sara accepted your invite")).toBe("Sara accepted your invite");
    const r = (await codexHook(ali.home, "UserPromptSubmit", { session_id: "thread-1", turn_id: "t-1", prompt: "$peerlink status" }))!;
    expect(r.decision).toBeUndefined();
    expect(r.continue).toBe(false);
    expect(String(r.stopReason)).toMatch(/● online/);
    expect(r.systemMessage).toBe("peerlink: Sara accepted your invite.");
    // Once only: the next answer has no notice.
    const again = (await codexHook(ali.home, "UserPromptSubmit", { session_id: "thread-1", turn_id: "t-2", prompt: "$peerlink status" }))!;
    expect([again.continue, again.decision, again.systemMessage]).toEqual([false, undefined, undefined]);
    // A private line too: stopped, not blocked, and nothing of it in the answer.
    const mail = (await codexHook(ali.home, "UserPromptSubmit", { session_id: "thread-1", turn_id: "t-3", prompt: "$peerlink email ali@mail.example" }))!;
    expect([mail.continue, mail.decision]).toEqual([false, undefined]);
    expect(JSON.stringify(mail)).not.toContain("ali@");
  }, 60_000);
});
