// `peerlink email <address>` in a terminal, on the real program: the address line, the question for the code from the
// mail (the relay's mail company lives in its own memory: packages/relay/test/with-mail.ts), a wrong code with the tries
// that are left, then the right code. No real mail is ever sent.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI } from "./fixtures/peer.ts";
import { MIN_CODEX } from "../src/setup.ts";

const TTY = new URL("fixtures/tty.mjs", import.meta.url).href;
const QUESTION = /Username:|for ever\? \(yes or no\)|\(Enter: skip\):|Enter: later\):/;
const kids: ChildProcess[] = [];
let relay: LocalRelay;
let dir = "";

/** The real program in a terminal. Each answer is typed after the next question shows; a function gives it then. */
function cli(args: string[], env: Record<string, string>, answers: Array<string | (() => Promise<string>)>): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, ...args], { env: { ...(process.env as Record<string, string>), TERM: "xterm", NO_COLOR: "1", NODE_OPTIONS: `--import=${TTY}`, PEERLINK_TEST_TTY: "1", ...env } });
    kids.push(c);
    let out = "";
    let seen = 0;
    const left = [...answers];
    const on = (d: Buffer) => {
      out += d.toString();
      const n = out.split(QUESTION).length - 1;
      if (n > seen && left.length) {
        seen = n;
        const a = left.shift()!;
        void (typeof a === "string" ? Promise.resolve(a) : a()).then((t) => {
          c.stdin.write(`${t}\n`);
          if (!left.length) c.stdin.end();
        });
      }
    };
    c.stdout.on("data", on);
    c.stderr.on("data", on);
    if (!answers.length) c.stdin.end();
    const late = setTimeout(() => c.kill("SIGKILL"), 60_000);
    c.on("close", (code) => {
      clearTimeout(late);
      resolve({ code, out: out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\s+/g, " ") });
    });
  });
}

const mails = async (to: string): Promise<Array<{ text: string }>> => (await (await fetch(`${relay.url}/__test/?to=${encodeURIComponent(to)}`)).json()) as Array<{ text: string }>;
/** The code of the newest mail to this address, when it has come. */
async function codeOf(to: string): Promise<string> {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
    const m = /^Your code: (\d{4} \d{4})$/m.exec((await mails(to)).at(-1)?.text ?? "");
    if (m) return m[1]!;
  }
  throw new Error(`no mail to ${to}`);
}

beforeAll(async () => {
  relay = await startRelay({ usernames: true, mail: true });
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-email-term-"));
}, 60_000);
afterAll(async () => {
  for (const k of kids) k.kill("SIGKILL");
  await relay?.dispose();
  await fs.rm(dir, { recursive: true, force: true });
});

describe("peerlink email <address> in a terminal", () => {
  it.skipIf(process.platform === "win32")("the address line sends a code; a wrong code says how many tries are left; the right code checks the address", async () => {
    const codex = path.join(dir, "codex");
    await fs.writeFile(codex, `#!/bin/sh\n[ "$1" = "--version" ] && { echo "codex-cli ${MIN_CODEX}"; exit 0; }\nexit 1\n`, { mode: 0o755 });
    const env = {
      PEERLINK_HOME: path.join(dir, ".peerlink"), PEERLINK_BIN_DIR: path.join(dir, "bin"), PEERLINK_CLAUDE_BIN: path.join(dir, "no-claude"), CLAUDE_CONFIG_DIR: path.join(dir, "claude"),
      PEERLINK_CODEX_BIN: codex, CODEX_HOME: path.join(dir, "codex-home"), XDG_CONFIG_HOME: path.join(dir, "xdg"), XDG_DATA_HOME: path.join(dir, "data"), PEERLINK_ZSH_DIRS: path.join(dir, "zsh"),
      GEMINI_CLI_HOME: path.join(dir, "gemini"), PEERLINK_OPENCODE_BIN: path.join(dir, "no-oc"), PEERLINK_DEFAULT_RELAY: relay.url, SHELL: "/bin/sh", PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
    };
    // A username first (the address belongs to it): setup, as a person does it. The work mail question: Enter, skip.
    const setup = await cli(["setup"], env, ["sara", "yes", ""]);
    expect(setup.code, setup.out).toBe(0);
    expect(setup.out).toContain("Ready, sara");
    const address = "sara@mail.example";
    let wrong = "";
    const r = await cli(["email", address], env, [
      // (A wrong code: any 8 digits that are not the one in the mail.)
      async () => {
        const right = await codeOf(address);
        wrong = right === "1111 1111" ? "2222 2222" : "1111 1111";
        return wrong;
      },
      () => codeOf(address),
    ]);
    expect(r.code, r.out).toBe(0);
    const at = (t: string) => r.out.indexOf(t);
    expect(at("If this address can be used, a mail with a code is on its way. It can take a minute. Look in spam too.")).toBeGreaterThan(-1);
    expect(at("Code from the mail (8 digits, Enter: later):")).toBeGreaterThan(at("a mail with a code is on its way"));
    expect(at("✗ Not the code from the newest mail")).toBeGreaterThan(at("Code from the mail"));
    expect(r.out).toMatch(/\d+ tries are left\. Type the 8 digits again\.|1 try is left\. Type the 8 digits again\./);
    expect(at("✓ Your email s···@mail.example is checked")).toBeGreaterThan(at("✗ Not the code from the newest mail"));
    // One mail, and neither the address nor the code is in a file of this computer.
    expect((await mails(address)).length).toBe(1);
    const state = await fs.readFile(path.join(env.PEERLINK_HOME, "state.json"), "utf8");
    expect(state).not.toContain(address);
    expect(state).not.toContain((await codeOf(address)).replace(" ", ""));
  }, 120_000);
});
