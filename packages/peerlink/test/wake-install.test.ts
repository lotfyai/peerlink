// WAKE: the background service in the computer's own service manager, for the three systems, with a stand-in manager.
// No test here touches launchd, systemd or Task Scheduler of this computer.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SERVICE_LABEL, installService, readServiceFile, removeService, serviceFile, serviceHost, serviceKind, serviceState, testMark, type ServiceHost } from "../src/service-install.ts";

let dir: string;
const calls = (): string[][] => {
  try {
    return readFileSync(path.join(dir, "calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  } catch {
    return [];
  }
};
/** A stand-in computer of one system. The service program is a file that does not exist: nothing starts. */
const host = (platform: NodeJS.Platform, more: NodeJS.ProcessEnv = {}): ServiceHost => {
  // ("fake-files": the stand-in starts no program. Here only the manager's part is looked at.)
  return serviceHost({ PEERLINK_SERVICE_HOST: `fake-files:${dir}`, PEERLINK_SERVICE_PLATFORM: platform, PEERLINK_HOME: path.join(dir, "pl"), USERDOMAIN: "PC", ...more });
};
const prog = { node: "/opt/node dir/bin/node", script: "/home/sara/.peerlink/app/1/dist/service.js" };

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "pl-svc-"));
  process.env.PEERLINK_HOME = path.join(dir, "pl");
});
afterEach(() => {
  delete process.env.PEERLINK_HOME;
  rmSync(dir, { recursive: true, force: true });
});

describe("wake: the background service on macOS (launchd)", () => {
  it("installs a launchd agent of this user that starts at log on, and starts it now", async () => {
    const h = host("darwin");
    expect(serviceKind(h)).toBe("launchd");
    expect(await installService(h, prog)).toEqual({ ok: true, fresh: true });
    const f = path.join(dir, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
    const text = readFileSync(f, "utf8");
    expect(text).toContain("<key>RunAtLoad</key><true/>");
    expect(text).toContain("<key>SuccessfulExit</key><false/>");
    expect(text).toContain("<string>/opt/node dir/bin/node</string>");
    expect(text).toContain(`<string>${prog.script}</string>`);
    expect(text).toContain(`<key>PEERLINK_HOME</key><string>${path.join(dir, "pl")}</string>`);
    expect(text).toContain("To turn it off: peerlink service stop");
    expect(calls()).toEqual([["launchctl", "bootstrap", `gui/${h.uid}`, f]]);
    expect((await serviceState(h)).installed).toBe(true);
  });

  it("never keeps the computer awake: no power request, no caffeinate, no wake timer", async () => {
    for (const p of ["darwin", "linux", "win32"] as const) {
      const text = serviceFile(host(p), prog)!.text;
      expect(text).not.toMatch(/caffeinate|PreventSleep|NoSleep|StartCalendarInterval|linger|<WakeToRun>true|OnCalendar|Inhibit/i);
    }
    expect(serviceFile(host("win32"), prog)!.text).toContain("<WakeToRun>false</WakeToRun>");
  });

  it("a second install changes nothing and is not 'fresh'; a file of another version is replaced", async () => {
    const h = host("darwin");
    await installService(h, prog);
    expect(await installService(h, prog)).toEqual({ ok: true, fresh: false });
    expect(await installService(h, { ...prog, script: "/home/sara/.peerlink/app/2/dist/service.js" })).toEqual({ ok: true, fresh: false });
    expect(readServiceFile(h)).toContain("/app/2/dist/service.js");
    expect(calls().map((c) => c[1])).toEqual(["bootstrap", "bootstrap", "bootout", "bootstrap"]);
  });

  it("remove: the service is stopped, and its file is gone (nothing starts at the next login)", async () => {
    const h = host("darwin");
    await installService(h, prog);
    expect(await removeService(h)).toEqual({ removed: true });
    expect(existsSync(path.join(dir, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`))).toBe(false);
    expect(calls().at(-1)).toEqual(["launchctl", "bootout", `gui/${h.uid}/${SERVICE_LABEL}`]);
    expect((await serviceState(h)).installed).toBe(false);
    expect(await removeService(h)).toEqual({ removed: false });
  });
});

describe("wake: the background service on Linux (systemd user unit)", () => {
  it("installs a user unit and turns it on now; no linger", async () => {
    const h = host("linux");
    expect(await installService(h, prog)).toEqual({ ok: true, fresh: true });
    const f = path.join(dir, ".config", "systemd", "user", "peerlink.service");
    const text = readFileSync(f, "utf8");
    expect(text).toContain('ExecStart="/opt/node dir/bin/node" "/home/sara/.peerlink/app/1/dist/service.js"');
    expect(text).toContain("Restart=on-failure");
    expect(text).toContain("WantedBy=default.target");
    expect(calls()).toEqual([
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "--now", "peerlink.service"],
    ]);
    expect(calls().flat().join(" ")).not.toMatch(/linger|loginctl/);
  });

  it("remove: disabled, stopped, file gone", async () => {
    const h = host("linux");
    await installService(h, prog);
    await removeService(h);
    expect(existsSync(path.join(dir, ".config", "systemd", "user", "peerlink.service"))).toBe(false);
    expect(calls().slice(2)).toEqual([
      ["systemctl", "--user", "disable", "--now", "peerlink.service"],
      ["systemctl", "--user", "daemon-reload"],
    ]);
  });

  it("a Linux with no systemd for the user: one plain sentence, and no file is left", async () => {
    const h: ServiceHost = { ...host("linux"), run: async () => ({ code: 1, out: "Failed to connect to bus" }) };
    const r = await installService(h, prog);
    expect(r).toEqual({ ok: false, why: "This Linux has no systemd for your user, so peerlink cannot work in the background here." });
    expect(existsSync(path.join(dir, ".config", "systemd", "user", "peerlink.service"))).toBe(false);
  });
});

describe("wake: the background service on Windows (Task Scheduler)", () => {
  it("makes a task at log on of this user, with no window, from a UTF-16 file", async () => {
    const h = host("win32");
    expect(serviceKind(h)).toBe("schtasks");
    const f = serviceFile(h, prog)!;
    expect(await installService(h, prog)).toEqual({ ok: true, fresh: true });
    const raw = readFileSync(f.path);
    // schtasks reads UTF-16 with its mark.
    expect([raw[0], raw[1]]).toEqual([0xff, 0xfe]);
    const text = raw.toString("utf16le");
    expect(text).toContain("<LogonTrigger>");
    expect(text).toContain(`<UserId>PC\\${h.user}</UserId>`);
    expect(text).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(text).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(text).toContain("<Command>conhost.exe</Command>");
    expect(text).toContain("<Arguments>--headless &quot;/opt/node dir/bin/node&quot; &quot;/home/sara/.peerlink/app/1/dist/service.js&quot;</Arguments>");
    expect(text).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    expect(calls()).toEqual([
      ["schtasks", "/Create", "/TN", "peerlink service", "/XML", f.path, "/F"],
      ["schtasks", "/Run", "/TN", "peerlink service"],
    ]);
  });

  it("remove: the task is ended and deleted", async () => {
    const h = host("win32");
    await installService(h, prog);
    await removeService(h);
    expect(calls().slice(2)).toEqual([
      ["schtasks", "/End", "/TN", "peerlink service"],
      ["schtasks", "/Delete", "/TN", "peerlink service", "/F"],
    ]);
    expect(existsSync(serviceFile(h, prog)!.path)).toBe(false);
  });
});

describe("wake: safety of the installer", () => {
  it("under a test runner the real service manager is refused: a test must use the stand-in or a test label", async () => {
    const h = serviceHost({ VITEST: "true" });
    expect(serviceKind(h)).toBe("none");
    expect((await h.run("/bin/launchctl", ["list"])).code).toBe(1);
    expect(await installService(h, prog)).toMatchObject({ ok: false });
  });

  it("a program whose home folder is not this user's own (a test folder, a sandbox; an agent can drop the stand-in variable) never reaches the real service manager", async () => {
    const home = process.env.HOME;
    process.env.HOME = mkdtempSync(path.join(os.tmpdir(), "pl-otherhome-"));
    try {
      // (No VITEST in this environment: only the home check stands between it and launchd.)
      const h = serviceHost({ HOME: process.env.HOME });
      expect(serviceKind(h)).toBe("none");
      expect((await h.run("launchctl", ["bootstrap"])).out).toMatch(/^refused: /);
      const r = await installService(h);
      expect(r.ok).toBe(false);
    } finally {
      rmSync(process.env.HOME!, { recursive: true, force: true });
      process.env.HOME = home;
    }
  });

  it("any mark of a test refuses the product's login service: a test runner, a peerlink folder that is not ~/.peerlink, the test build; a throwaway test label is allowed", async () => {
    const own = os.userInfo().homedir;
    expect(testMark({ VITEST: "true" }, own)).toMatch(/test/);
    expect(testMark({ PEERLINK_HOME: path.join(os.tmpdir(), "pl-x") }, own)).toMatch(/not this user's own ~\/.peerlink/);
    expect(testMark({}, path.join(os.tmpdir(), "pl-home"))).toMatch(/home folder is not this user's own/);
    // (Under vitest this source is the test build's: the test runner's own variable counts.)
    expect(serviceKind(serviceHost({ PEERLINK_HOME: path.join(os.tmpdir(), "pl-x") }))).toBe("none");
    expect(serviceKind(serviceHost({ VITEST: "true", PEERLINK_SERVICE_LABEL: "com.peerlink-cli.test-throwaway" }))).not.toBe("none");
  });

  it("a system with no service manager that peerlink knows: a plain sentence", async () => {
    expect(await installService(host("freebsd"), prog)).toEqual({ ok: false, why: "This system has no service manager that peerlink knows (macOS, Linux with systemd, Windows)." });
  });

  it("a test label gives its own file and task names, so a test can never meet the real service", () => {
    const more = { PEERLINK_SERVICE_LABEL: "com.peerlink-cli.test-1" };
    expect(serviceFile(host("darwin", more), prog)!.path).toMatch(/com\.peerlink-cli\.test-1\.plist$/);
    expect(serviceFile(host("linux", more), prog)!.path).toMatch(/com\.peerlink-cli\.test-1\.service$/);
  });
});
