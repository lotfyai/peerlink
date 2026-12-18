// The background service of peerlink (WAKE): how it gets in and out of the computer's own service manager.
//
//   macOS    a launchd agent of this user: ~/Library/LaunchAgents/<label>.plist
//   Linux    a systemd user unit: ~/.config/systemd/user/peerlink.service (it runs while the person is logged in; peerlink
//            never turns "linger" on)
//   Windows  a task of Task Scheduler, at log on of this user, with no window
//
// It is NOT installed at setup. It is installed when the first strong row ("It's me", "Always allow") is chosen on this
// computer, and it is removed when no strong row is left, at `peerlink service stop`, and at uninstall. A person who never
// uses a strong row has no background program of peerlink.
//
// It never keeps the computer awake: no power request, no wake timer, no "run on battery" exception that the person did not
// set. A sleeping computer is "not reachable".
//
// Tests never touch the real service manager: PEERLINK_SERVICE_HOST=fake:<folder> gives a stand-in that writes the same
// files into <folder>, writes each command that it would run into <folder>/calls.log, and starts the service program
// itself (fake-files:<folder> starts nothing). Under a test runner the real manager is refused unless the label is a test label (PEERLINK_SERVICE_LABEL).
import { execFile, spawn } from "node:child_process";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TEST_BUILD } from "./test-build.ts";
import { peerlinkHome } from "./fsutil.ts";
import { askService, serviceInfo } from "./wake-store.ts";

export const SERVICE_LABEL = "com.peerlink-cli.service";
export const TASK_NAME = "peerlink service";
export const UNIT_NAME = "peerlink.service";

export type ServiceKind = "launchd" | "systemd" | "schtasks" | "none";

export interface Ran {
  code: number;
  out: string;
}

/** The computer, as the installer sees it. Tests give a stand-in. */
export interface ServiceHost {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  user: string;
  env: NodeJS.ProcessEnv;
  /** Run a program of the system (launchctl, systemctl, schtasks). Never a shell. */
  run(file: string, args: string[]): Promise<Ran>;
  /** The stand-in only: its folder, and if it starts the service program itself ("fake-files:" does not). */
  fake?: { dir: string; start: boolean };
}

const realRun = (file: string, args: string[]): Promise<Ran> =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: 20_000, windowsHide: true }, (e, stdout, stderr) => {
      const code = e ? (typeof (e as { code?: unknown }).code === "number" ? ((e as { code: number }).code as number) : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}` });
    });
  });

/** The label of the service (a test gives its own, so that it can never meet a real one). */
export const serviceLabel = (env: NodeJS.ProcessEnv = process.env): string => {
  const l = env.PEERLINK_SERVICE_LABEL?.trim();
  return l && /^[A-Za-z0-9][A-Za-z0-9._-]{2,80}$/.test(l) ? l : SERVICE_LABEL;
};

/** Why this program may be a test, or null. (The product's login service is refused then: serviceHost.) */
export function testMark(env: NodeJS.ProcessEnv, home: string): string | null {
  let own: string | null = null;
  try {
    own = os.userInfo().homedir;
  } catch {
    /* no such entry */
  }
  if (!own) return "the user's own home folder is not known";
  if (path.resolve(home) !== path.resolve(own)) return "the home folder is not this user's own";
  if (env.PEERLINK_HOME && path.resolve(env.PEERLINK_HOME) !== path.resolve(own, ".peerlink")) return "the peerlink folder is not this user's own ~/.peerlink";
  if (env.VITEST || env.NODE_TEST_CONTEXT) return "a test must use PEERLINK_SERVICE_HOST=fake:<folder>";
  if (TEST_BUILD) return "this is the test build";
  return null;
}

export function serviceHost(env: NodeJS.ProcessEnv = process.env): ServiceHost {
  const base = { platform: process.platform, home: os.homedir(), uid: typeof process.getuid === "function" ? process.getuid() : 0, user: os.userInfo().username, env };
  const fake = /^fake(-files)?:(.+)$/.exec(env.PEERLINK_SERVICE_HOST ?? "");
  if (fake) {
    const dir = fake[2]!;
    const platform = (env.PEERLINK_SERVICE_PLATFORM as NodeJS.Platform | undefined) ?? base.platform;
    return {
      ...base,
      platform,
      home: dir,
      fake: { dir, start: !fake[1] },
      run: async (file, args) => {
        await fs.mkdir(dir, { recursive: true });
        await fs.appendFile(path.join(dir, "calls.log"), `${JSON.stringify([path.basename(file), ...args])}\n`);
        return { code: 0, out: "" };
      },
    };
  }
  // The product's login service is never installed or loaded where a test can be: with ANY mark of a test (the test build,
  // a test runner, a peerlink folder that is not the real user's own ~/.peerlink, or a home folder that is not the user's
  // own). An agent can drop PEERLINK_SERVICE_HOST from the environment of its tools, so the stand-in is no guard by itself.
  // A real login service in a test is allowed only under a throwaway test label (PEERLINK_SERVICE_LABEL), which that test
  // removes itself.
  const mark = testMark(env, base.home);
  if (mark && serviceLabel(env) === SERVICE_LABEL) return { ...base, platform: "aix", run: async () => ({ code: 1, out: `refused: ${mark}` }) };
  return { ...base, run: realRun };
}

export const serviceKind = (h: ServiceHost): ServiceKind => (h.platform === "darwin" ? "launchd" : h.platform === "linux" ? "systemd" : h.platform === "win32" ? "schtasks" : "none");

/** The program that the service manager starts: this version's own service file, with the Node.js that runs now. */
export function serviceProgram(app?: string): { node: string; script: string } {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/main.js and dist/service.js are in one folder; in the source tree (tests of the unit) the built one is used.
  const dist = app ? path.join(app, "dist") : existsSync(path.join(here, "service.js")) ? here : path.resolve(here, "..", "dist");
  return { node: process.execPath, script: path.join(dist, "service.js") };
}

const xml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The file of the service for this system, and where it goes. */
export function serviceFile(h: ServiceHost, prog = serviceProgram()): { path: string; text: string; encoding: BufferEncoding } | null {
  const label = serviceLabel(h.env);
  const homeVar = h.env.PEERLINK_HOME ? peerlinkHome() : null;
  switch (serviceKind(h)) {
    case "launchd": {
      const env = [...(homeVar ? [["PEERLINK_HOME", homeVar]] : []), ["PEERLINK_SERVICE_SHELL", "1"]] as Array<[string, string]>;
      const text = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- peerlink: a session with "Always allow" or "It's me" can work while its window is closed. To turn it off: peerlink service stop -->
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(prog.node)}</string>
    <string>${xml(prog.script)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env.map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
</dict>
</plist>
`;
      return { path: path.join(h.home, "Library", "LaunchAgents", `${label}.plist`), text, encoding: "utf8" };
    }
    case "systemd": {
      const cfg = h.fake ? path.join(h.home, ".config") : h.env.XDG_CONFIG_HOME && path.isAbsolute(h.env.XDG_CONFIG_HOME) ? h.env.XDG_CONFIG_HOME : path.join(h.home, ".config");
      const q = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
      const text = `# peerlink: a session with "Always allow" or "It's me" can work while its window is closed.
# To turn it off: peerlink service stop
[Unit]
Description=peerlink background service

[Service]
ExecStart=${q(prog.node)} ${q(prog.script)}
${homeVar ? `Environment=${q(`PEERLINK_HOME=${homeVar}`)}\n` : ""}Environment="PEERLINK_SERVICE_SHELL=1"
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
`;
      return { path: path.join(cfg, "systemd", "user", label === SERVICE_LABEL ? UNIT_NAME : `${label}.service`), text, encoding: "utf8" };
    }
    case "schtasks": {
      // conhost --headless: a console program with no window (Windows 10 1809 and newer). WakeToRun false, no power
      // setting changed: the task never wakes the computer and never keeps it awake.
      const args = `--headless "${prog.node}" "${prog.script}"`;
      const text = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>peerlink: a session with "Always allow" or "It's me" can work while its window is closed. To turn it off: peerlink service stop</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xml(h.env.USERDOMAIN ? `${h.env.USERDOMAIN}\\${h.user}` : h.user)}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xml(h.env.USERDOMAIN ? `${h.env.USERDOMAIN}\\${h.user}` : h.user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Hidden>false</Hidden>
    <Enabled>true</Enabled>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>${xml(args)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
      const dir = h.fake ? h.home : path.join(peerlinkHome(), "run");
      return { path: path.join(dir, "service-task.xml"), text, encoding: "utf16le" };
    }
    default:
      return null;
  }
}

const taskName = (h: ServiceHost): string => (serviceLabel(h.env) === SERVICE_LABEL ? TASK_NAME : serviceLabel(h.env));
const unitName = (h: ServiceHost): string => (serviceLabel(h.env) === SERVICE_LABEL ? UNIT_NAME : `${serviceLabel(h.env)}.service`);

export interface ServiceState {
  kind: ServiceKind;
  /** Its file is on this computer (it starts at the next login). */
  installed: boolean;
  /** Its process runs now, and how much memory it holds. */
  pid: number | null;
  rssMb: number | null;
  file: string | null;
}

/** The memory that a process holds, in MB, or null. */
export async function rssOf(pid: number): Promise<number | null> {
  try {
    if (process.platform === "win32") {
      const r = await realRun("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
      const m = /"([\d.,\s\u00a0]+) K"/.exec(r.out);
      return m ? Math.round(Number(m[1]!.replace(/[^\d]/g, "")) / 1024) : null;
    }
    const r = await realRun("ps", ["-o", "rss=", "-p", String(pid)]);
    const kb = Number(r.out.trim());
    return r.code === 0 && Number.isFinite(kb) && kb > 0 ? Math.round(kb / 1024) : null;
  } catch {
    return null;
  }
}

export async function serviceState(h: ServiceHost = serviceHost()): Promise<ServiceState> {
  const f = serviceFile(h);
  const kind = serviceKind(h);
  // Windows keeps the task itself; the XML file is only what peerlink gave to it.
  const installed = Boolean(f && existsSync(f.path));
  const info = serviceInfo();
  return { kind, installed, pid: info?.pid ?? null, rssMb: info ? await rssOf(info.pid) : null, file: f?.path ?? null };
}

export type InstallResult = { ok: true; fresh: boolean } | { ok: false; why: string };

async function startFake(h: ServiceHost, prog: { node: string; script: string }): Promise<void> {
  if (serviceInfo()) return;
  // (The stand-in keeps the service's own output in its test folder: no message text is in it, service-core.ts logs names.)
  const out = await fs.open(path.join(h.fake!.dir, "service.log"), "a");
  const child = spawn(prog.node, [prog.script], { detached: true, stdio: ["ignore", out.fd, out.fd], env: { ...h.env, PEERLINK_SERVICE_FAKE_STARTED: "1", PEERLINK_SERVICE_LOG: "1" } });
  await out.close();
  child.on("error", () => {});
  child.unref();
  await fs.appendFile(path.join(h.fake!.dir, "calls.log"), `${JSON.stringify(["(the stand-in started the service)", String(child.pid)])}\n`);
}

/** Wait until the service answers on its socket. */
export async function waitService(ms = 8000, h?: ServiceHost): Promise<boolean> {
  // (A stand-in that starts no program: nothing to wait for.)
  if (h?.fake && !h.fake.start) return false;
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    if (serviceInfo() && (await askService({ event: "Ping" }, 500))) return true;
  }
  return false;
}

/** Put the service on this computer and start it now. `fresh`: it was not there before. */
export async function installService(h: ServiceHost = serviceHost(), prog = serviceProgram()): Promise<InstallResult> {
  const kind = serviceKind(h);
  const f = serviceFile(h, prog);
  if (!f || kind === "none") return { ok: false, why: "This system has no service manager that peerlink knows (macOS, Linux with systemd, Windows)." };
  if (!h.fake && !existsSync(prog.script)) return { ok: false, why: "peerlink's own service file is missing. Run: npx -y peerlink-cli setup" };
  const before = existsSync(f.path) ? await fs.readFile(f.path, f.encoding).catch(() => "") : null;
  const same = before !== null && before.replace(/^\uFEFF/, "") === f.text;
  const fresh = before === null;
  if (!same) {
    await fs.mkdir(path.dirname(f.path), { recursive: true });
    await fs.writeFile(f.path, f.encoding === "utf16le" ? `\uFEFF${f.text}` : f.text, { encoding: f.encoding, mode: 0o600 });
  }
  const label = serviceLabel(h.env);
  let r: Ran = { code: 0, out: "" };
  if (kind === "launchd") {
    const target = `gui/${h.uid}`;
    // A file that changed (another version, another folder): the old one goes first.
    if (!same && !fresh) await h.run("/bin/launchctl", ["bootout", `${target}/${label}`]);
    r = await h.run("/bin/launchctl", ["bootstrap", target, f.path]);
    // "already loaded" (5, or 37 on older systems) is no fault: then it only has to run.
    if (r.code !== 0) r = await h.run("/bin/launchctl", ["kickstart", `${target}/${label}`]);
  } else if (kind === "systemd") {
    r = await h.run("systemctl", ["--user", "daemon-reload"]);
    if (r.code === 0) r = await h.run("systemctl", ["--user", "enable", "--now", unitName(h)]);
  } else {
    r = await h.run("schtasks", ["/Create", "/TN", taskName(h), "/XML", f.path, "/F"]);
    if (r.code === 0) r = await h.run("schtasks", ["/Run", "/TN", taskName(h)]);
  }
  if (r.code !== 0) {
    await fs.rm(f.path, { force: true }).catch(() => {});
    return {
      ok: false,
      why:
        kind === "systemd"
          ? "This Linux has no systemd for your user, so peerlink cannot work in the background here."
          : `The system did not take peerlink's background service (${r.out.trim().split("\n")[0]?.slice(0, 160) || `code ${r.code}`}).`,
    };
  }
  if (h.fake?.start) await startFake(h, prog);
  return { ok: true, fresh };
}

/** Stop the service now and take it off the computer: nothing of it starts at the next login. */
export async function removeService(h: ServiceHost = serviceHost()): Promise<{ removed: boolean }> {
  const kind = serviceKind(h);
  const f = serviceFile(h);
  const label = serviceLabel(h.env);
  // The service ends its runs and says goodbye by itself; the manager then stops what is left.
  await askService({ event: "Stop" }, 4000);
  const was = Boolean(f && existsSync(f.path));
  if (kind === "launchd") await h.run("/bin/launchctl", ["bootout", `gui/${h.uid}/${label}`]);
  else if (kind === "systemd") {
    if (was) await h.run("systemctl", ["--user", "disable", "--now", unitName(h)]);
  } else if (kind === "schtasks") {
    if (was) {
      await h.run("schtasks", ["/End", "/TN", taskName(h)]);
      await h.run("schtasks", ["/Delete", "/TN", taskName(h), "/F"]);
    }
  }
  if (f) await fs.rm(f.path, { force: true }).catch(() => {});
  if (kind === "systemd" && was) await h.run("systemctl", ["--user", "daemon-reload"]);
  // It ends by itself after "Stop" (its runs first). A process that does not, and that the manager did not know (the
  // stand-in, or a start by hand), is ended.
  for (const end = Date.now() + 3000; serviceInfo() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  const left = serviceInfo();
  if (left && left.pid !== process.pid) {
    try {
      process.kill(left.pid, "SIGTERM");
    } catch {
      /* gone */
    }
    for (const end = Date.now() + 2000; serviceInfo() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  }
  return { removed: was };
}

/** What the installer's file says today, for a test and for `peerlink doctor`. */
export const readServiceFile = (h: ServiceHost = serviceHost()): string | null => {
  const f = serviceFile(h);
  try {
    return f ? readFileSync(f.path, f.encoding).replace(/^\uFEFF/, "") : null;
  } catch {
    return null;
  }
};
