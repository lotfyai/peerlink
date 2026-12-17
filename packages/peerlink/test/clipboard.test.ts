// The invite link goes to the clipboard through the system's copy command. Tested with fake copy
// commands on PATH, so the real clipboard is never touched.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { copyToClipboard } from "../src/clipboard.ts";

let dir: string;
const saved = { PATH: process.env.PATH, NO: process.env.PEERLINK_NO_CLIPBOARD, SSH: process.env.SSH_CONNECTION, TTY: process.env.SSH_TTY };

beforeAll(async () => {
  delete process.env.SSH_CONNECTION;
  delete process.env.SSH_TTY;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-clip-"));
  for (const name of ["pbcopy", "wl-copy", "xclip", "xsel"]) {
    await fs.writeFile(path.join(dir, name), `#!/bin/sh\ncat > "${dir}/copied.txt"\n`, { mode: 0o755 });
  }
});

afterAll(async () => {
  process.env.PATH = saved.PATH;
  if (saved.NO === undefined) delete process.env.PEERLINK_NO_CLIPBOARD;
  else process.env.PEERLINK_NO_CLIPBOARD = saved.NO;
  if (saved.SSH !== undefined) process.env.SSH_CONNECTION = saved.SSH;
  if (saved.TTY !== undefined) process.env.SSH_TTY = saved.TTY;
  await fs.rm(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("clipboard", () => {
  it("copies the whole link, with no line break", async () => {
    process.env.PATH = `${dir}${path.delimiter}${saved.PATH}`;
    delete process.env.PEERLINK_NO_CLIPBOARD;
    const link = "https://peerlink-cli.com/i/abc#k=def.ghi&r=relay.peerlink-cli.com";
    expect(await copyToClipboard(link)).toBe(true);
    expect(await fs.readFile(path.join(dir, "copied.txt"), "utf8")).toBe(link);
  });

  it("over SSH nothing is copied: the clipboard there is the other computer's", async () => {
    process.env.SSH_CONNECTION = "192.0.2.1 50000 192.0.2.2 22";
    expect(await copyToClipboard("x")).toBe(false);
    delete process.env.SSH_CONNECTION;
  });

  it("is off when PEERLINK_NO_CLIPBOARD=1 (tests and scripts)", async () => {
    process.env.PEERLINK_NO_CLIPBOARD = "1";
    expect(await copyToClipboard("x")).toBe(false);
  });
});
