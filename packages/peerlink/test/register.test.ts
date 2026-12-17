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

const $ = {
  env: { get: async (n: string) => ({ PEERLINK_HOME: home, HOME: home, PEERLINK_MOTION: motion.env })[n] },
  fs: { read: (f: string) => fs.readFile(f, "utf8"), stat: async (f: string) => statSync(f) },
  prompt: {
    read: async () => box,
    fill: async (x: { text: string; cursor?: number }) => void (box = { text: x.text, cursor: x.cursor ?? x.text.length }),
  },
  session: { info: async () => ({ isScreenReader: motion.reader }) },
  config: { list: async () => [{ key: "prefersReducedMotion", value: motion.config === true }] },
  ui: { invalidate: () => void redraws++ },
  clock: {
    every: (ms: number, fn: () => void) => {
      const t = setInterval(fn, ms);
      return { cancel: () => clearInterval(t) };
    },
  },
};
const same = async (e: unknown) => e;
const type = (text: string) => void (box = { text, cursor: text.length });
const tab = async () => {
  let passed = false;
  await hooks["ui.key"]!($, { component: "Prompt", key: "tab" }, async () => void (passed = true));
  return passed ? null : box.text;
};

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-reg-"));
  await fs.writeFile(path.join(home, "contacts.json"), JSON.stringify({ contacts: [{ name: "Sara", code: "a" }, { name: "Omar", code: "b" }, { name: "Eve", code: "c", blocked: true }] }));
  await fs.writeFile(path.join(home, "state.json"), JSON.stringify({ reachable: [{ code: "a", name: "payments" }, { code: "a", name: "web" }, { code: "b", name: "api" }] }));
  const { register } = (await import("../../../plugin-anywhere/hooks/register.js" as string)) as { register: (on: unknown) => void };
  register((event: string, a: unknown, b?: Hook) => void (hooks[event] = (b ?? a) as Hook));
});
afterAll(() => fs.rm(home, { recursive: true, force: true }));
beforeEach(() => {
  motion = {};
  type("");
});

describe("the Tab key", () => {
  it("goes step by step: the person, one of their sessions, the next session", async () => {
    type("peerlink message s");
    expect(await tab()).toBe("peerlink message sara/");
    expect(await tab()).toBe("peerlink message sara/payments: ");
    expect(await tab()).toBe("peerlink message sara/web: ");
    expect(await tab()).toBe("peerlink message sara/payments: ");
  });

  it("is Claude Code's own key for every other text, and after the colon", async () => {
    for (const t of ["fix the bug", "please peerlink message s", "peerlink message sara/web: hi", "peerlink message zed"]) {
      type(t);
      expect(await tab(), t).toBeNull();
    }
  });

  it("keeps the text after the cursor", async () => {
    box = { text: "peerlink message om hello", cursor: "peerlink message om".length };
    expect(await tab()).toBe("peerlink message omar:  hello");
  });
});

it("the rows under the prompt: names while typing, never a blocked person, and other rows stay", async () => {
  const ask = async (text: string) => {
    const start = text.lastIndexOf(" ") + 1;
    const r = await hooks["prompt.autocomplete"]!($, { text, cursor: text.length, token: text.slice(start), start }, async () => ({ suggestions: [{ text: "@x" }] }));
    return r.suggestions.map((s: { text: string }) => s.text);
  };
  expect(await ask("peerlink message s")).toEqual(["sara/", "@x"]);
  expect(await ask("peerlink message sara/p")).toEqual(["sara/payments: ", "@x"]);
  expect(await ask("peerlink message e")).toEqual(["@x"]);
  expect(await ask("look at s")).toEqual(["@x"]);
});

describe("the moving dot", () => {
  const bar = async (text = "peer>\u001b[34m●\u001b[39m<link  online") =>
    (await hooks["ui.render"]!($, { props: { text } }, same)).props.text.replace(/\u001b\[\d+m/g, "");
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
