// Programs that npm installed on Windows, and the peerlink command for cmd, PowerShell and Git Bash. The rules run on every
// system; what really starts is checked on Windows.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { bashLauncher, cmdLauncher, cmdPath, isOwnLauncher, launcherTwin } from "../src/install.ts";
import { programVersion, runProgram, shimTarget, startable, whichBin, whyNoVersion } from "../src/program.ts";

const NPM = (target: string) => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*\r\n`;
let tmp = "";
beforeAll(async () => void (tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pl prog "))));
afterAll(() => fs.rm(tmp, { recursive: true, force: true }));

describe("a program that npm installed on Windows", () => {
  it("reads what the .cmd file starts: npm, a real program, pnpm; another .cmd file is not started", () => {
    const dir = "C:\\Users\\José\\AppData\\Roaming\\npm";
    expect(shimTarget(NPM("node_modules\\@openai\\codex\\bin\\codex.js"), dir)).toBe(`${dir}\\node_modules\\@openai\\codex\\bin\\codex.js`);
    expect(shimTarget(`@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n`, dir)).toBe(`${dir}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`);
    expect(shimTarget(`@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\..\\x\\codex.js" %*\r\n) ELSE (\r\n  node  "%~dp0\\..\\x\\codex.js" %*\r\n)`, "C:\\a\\b")).toBe("C:\\a\\x\\codex.js");
    expect(shimTarget("@echo off\r\npowershell -File x.ps1 %*\r\n", dir)).toBeNull();
  });

  it("the .cmd beside npm's Unix script is found, with no ending typed and with the full path", async () => {
    const dir = path.join(tmp, "npm");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "codex"), "#!/bin/sh\nexit 9\n");
    await fs.writeFile(path.join(dir, "codex.cmd"), NPM("cli.js"));
    const before = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${before}`;
    try {
      expect(whichBin("codex", true).toLowerCase()).toBe(path.join(dir, "codex.cmd").toLowerCase());
      expect(whichBin(path.join(dir, "codex"), true).toLowerCase()).toBe(path.join(dir, "codex.cmd").toLowerCase());
      expect(whichBin("codex", false)).toBe(path.join(dir, "codex"));
    } finally {
      process.env.PATH = before;
    }
    // What it starts is not there: no guess, and never a shell.
    if (process.platform === "win32") expect(() => startable(path.join(dir, "codex"), [], true)).toThrow(/cannot read what/);
  });

  it.runIf(process.platform === "win32")("starts it with no shell: signs that cmd reads (& % ^ |), quotes and other letters arrive as they are", async () => {
    const dir = path.join(tmp, "real npm");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "tool.js"), `if (process.argv[2] === "--version") console.log("tool 1.2.3"); else console.log(JSON.stringify(process.argv.slice(2)));`);
    await fs.writeFile(path.join(dir, "tool.cmd"), NPM("tool.js"));
    expect(await programVersion(path.join(dir, "tool"))).toBe("1.2.3");
    const text = `hi & calc | %PATH% ^ "quoted" 'x' مرحبا é \\" end\\`;
    expect(JSON.parse((await runProgram(path.join(dir, "tool"), ["queue", "--message", text])).stdout)).toEqual(["queue", "--message", text]);
  });

  it("a program that does not start: what it said, for the screen", async () => {
    const f = path.join(tmp, "bad.js");
    await fs.writeFile(f, "");
    expect(await programVersion(path.join(tmp, "not-there"))).toBeNull();
    expect(whyNoVersion(path.join(tmp, "not-there"))).toMatch(/ENOENT/);
  });
});

describe("the peerlink command on Windows", () => {
  const env = { USERPROFILE: "C:\\Users\\José", APPDATA: "C:\\Users\\José\\AppData\\Roaming", ProgramFiles: "C:\\Program Files" };
  it("two files: peerlink.cmd for cmd and PowerShell, and peerlink for Git Bash", () => {
    expect(launcherTwin("C:\\x\\npm\\peerlink.cmd")).toBe("C:\\x\\npm\\peerlink");
    for (const text of [cmdLauncher("C:\\app"), bashLauncher("C:\\app")]) expect(isOwnLauncher(text)).toBe(true);
    expect(cmdLauncher("C:\\app")).toMatch(/^@echo off\r\n[\s\S]* %\*\r\n$/);
    expect(bashLauncher("C:\\app")).not.toContain("\r");
    expect(bashLauncher("C:\\Users\\me\\app")).toContain(`'C:/Users/me/app/dist/cli.js' "$@"`);
  });
  it("a user name with other letters stays in its variable (cmd reads the file in an old code page)", () => {
    expect(cmdPath("C:\\Users\\José\\.peerlink\\app\\1\\dist\\cli.js", env)).toBe("%USERPROFILE%\\.peerlink\\app\\1\\dist\\cli.js");
    expect(cmdPath("C:\\Program Files\\nodejs\\node.exe", env)).toBe("%ProgramFiles%\\nodejs\\node.exe");
    expect(cmdPath("D:\\100%\\x", env)).toBe("D:\\100%%\\x");
    // Outside those folders: from the folder of the .cmd file, when that part has no such letter.
    expect(cmdPath("D:\\José\\peer 1%\\bin\\x.mjs", env, "D:\\José\\cmd")).toBe("%~dp0..\\peer 1%%\\bin\\x.mjs");
    expect(cmdPath("D:\\José\\x.mjs", env, "C:\\cmd")).toBe("D:\\José\\x.mjs");
    expect(cmdPath("D:\\plain\\x.mjs", env, "D:\\cmd")).toBe("D:\\plain\\x.mjs");
  });
  it.runIf(process.platform !== "win32")("the sh script passes every argument as it is", async () => {
    const f = path.join(tmp, "peerlink-sh");
    const cli = path.join(tmp, "dist", "cli.js");
    await fs.mkdir(path.dirname(cli), { recursive: true });
    await fs.writeFile(cli, "console.log(JSON.stringify(process.argv.slice(2)))");
    // (path.win32.join writes backslashes; the script turns them.)
    await fs.writeFile(f, bashLauncher(tmp));
    expect(JSON.parse(spawnSync("sh", [f, "message", "sara: /help & 'x' \"y\""], { encoding: "utf8" }).stdout)).toEqual(["message", "sara: /help & 'x' \"y\""]);
    expect(JSON.parse(spawnSync("sh", [f], { encoding: "utf8" }).stdout)).toEqual(["help"]);
  });
});
