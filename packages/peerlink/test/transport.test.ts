// The small connections between the hooks and the helper: slow commands, letters that a piece boundary cuts in
// two, a helper that ends, the monitor's start, and old monitor files.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HookBridge, socketPath } from "../src/bridge.ts";
import { request } from "../../../plugin/hooks/lib.mjs";

const hooksDir = fileURLToPath(new URL("../../../plugin/hooks/", import.meta.url));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const old = process.env.PEERLINK_HOME;
let home = "";
let bridge: HookBridge | null = null;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-tr-"));
  process.env.PEERLINK_HOME = home;
});
afterEach(async () => {
  bridge?.close();
  bridge = null;
  if (old === undefined) delete process.env.PEERLINK_HOME;
  else process.env.PEERLINK_HOME = old;
  await fs.rm(home, { recursive: true, force: true });
});

describe("hook and helper", () => {
  it("a command that takes longer than 2 seconds still gives its answer", async () => {
    bridge = new HookBridge(async () => {
      await wait(2600);
      return { handled: true, say: "Sent." };
    });
    const reg = await bridge.start({ session: "s", instance: "i" });
    expect(await request(reg, { event: "RunCommand" }, 8000, "timeout")).toEqual({ handled: true, say: "Sent." });
  }, 15_000);

  it("a letter that is cut between two pieces arrives whole, in both directions", async () => {
    let got = "";
    bridge = new HookBridge((s) => {
      got = (s as unknown as { text: string }).text;
      return { say: got };
    });
    const reg = await bridge.start({ session: "s", instance: "i" });
    const bytes = Buffer.from(`${JSON.stringify({ event: "X", text: "سلام" })}\n`);
    const cut = bytes.indexOf(Buffer.from("س")) + 1;
    await new Promise<void>((resolve, reject) => {
      const c = net.connect(reg.sock);
      c.setNoDelay(true);
      c.on("error", reject);
      c.on("connect", async () => {
        c.write(bytes.subarray(0, cut));
        await wait(100);
        c.write(bytes.subarray(cut));
      });
      c.resume().on("close", () => resolve());
    });
    expect(got).toBe("سلام");

    const sock = path.join(home, "cut.sock");
    const answer = Buffer.from(`${JSON.stringify({ say: "سلام" })}\n`);
    const at = answer.indexOf(Buffer.from("س")) + 1;
    const server = net.createServer((c) => {
      c.on("error", () => {});
      c.once("data", async () => {
        c.write(answer.subarray(0, at));
        await wait(100);
        c.end(answer.subarray(at));
      });
    });
    await new Promise<void>((r) => server.listen(sock, r));
    expect(await request({ sock }, { event: "X" }, 3000)).toEqual({ say: "سلام" });
    server.close();
  });

  it("the helper ends with no answer: the hook does not wait for its time limit", async () => {
    const sock = path.join(home, "gone.sock");
    const server = net.createServer((c) => void c.once("data", () => c.destroy()));
    await new Promise<void>((r) => server.listen(sock, r));
    const t0 = Date.now();
    expect(await request({ sock }, { event: "X" }, 8000, "timeout")).toBe(null);
    expect(Date.now() - t0).toBeLessThan(2000);
    server.close();
  });

  it("both agents give the prompt hook more time than peerlink takes", () => {
    const own = Number(/request\(helper, \{ \.\.\.req, [^}]*\}, (?:\(process\.env\.VITEST[^|]*\|\| )?(\d+)/.exec(readFileSync(path.join(hooksDir, "signal.mjs"), "utf8"))![1]);
    // (The timeout of the prompt filter in Codex's hooks.json; waking a helper takes up to 4 s of it.)
    const s = Number(/const HOOK_TIMEOUT_S = (\d+)/.exec(readFileSync(new URL("../src/anywhere.ts", import.meta.url), "utf8"))![1]);
    expect(s * 1000).toBeGreaterThan(own + 4000);
  });

  it.skipIf(process.platform === "win32")("the socket path limit counts bytes, not letters", () => {
    process.env.PEERLINK_HOME = `/tmp/${"م".repeat(45)}`;
    expect(Buffer.byteLength(socketPath())).toBeLessThan(104);
  });
});

describe.skipIf(process.platform === "win32")("monitor files", () => {
  it("a line written before the monitor prints is not skipped; older lines are not repeated", async () => {
    const run = path.join(home, "run");
    await fs.mkdir(run, { recursive: true });
    const log = path.join(run, "monitor-s1.log");
    await fs.writeFile(log, "old line\n");
    // A slow tail: the helper sees the .pid file and writes before tail has opened the log.
    const bin = path.join(home, "bin");
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, "tail"), '#!/bin/sh\nsleep 1\nexec /usr/bin/tail "$@"\n', { mode: 0o755 });
    const p = spawn("sh", [path.join(hooksDir, "monitor.sh")], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLAUDE_CODE_SESSION_ID: "s1" } });
    let out = "";
    p.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    try {
      for (let i = 0; i < 100 && !(await fs.stat(path.join(run, "monitor-s1.pid")).catch(() => null)); i++) await wait(20);
      await fs.appendFile(log, "new line\n");
      for (let i = 0; i < 60 && !out.includes("new line"); i++) await wait(100);
      expect(out).toBe("new line\n");
    } finally {
      p.kill("SIGKILL");
    }
  }, 15_000);

  it("files of a monitor that ended are deleted at the next start; a living one stays", async () => {
    const run = path.join(home, "run");
    await fs.mkdir(run, { recursive: true });
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    for (const [id, pid] of [["dead", dead], ["live", process.pid]] as const) {
      await fs.writeFile(path.join(run, `monitor-${id}.log`), "text\n");
      await fs.writeFile(path.join(run, `monitor-${id}.pid`), `${pid}\n`);
    }
    bridge = new HookBridge(() => undefined);
    await bridge.start({ session: "s", instance: "i" });
    expect((await fs.readdir(run)).filter((f) => f.startsWith("monitor-")).sort()).toEqual(["monitor-live.log", "monitor-live.pid"]);
  });
});
