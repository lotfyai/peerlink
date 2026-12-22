// WAKE: the helper's side. When the background service is installed and removed, the hand-over of a strong row at a
// normal close, and who takes it back. A test folder, a stand-in service manager, no agent.
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { endpointById, openConversation, updateEndpoint, type Endpoint } from "../src/endpoints.ts";
import { SERVICE_LABEL, installService, serviceHost, type ServiceHost } from "../src/service-install.ts";
import { CMD, INSTALLED_LINE, refreshService, sessionById, adopt, begin, learnRun, noteGrants, busyLine, forgetPerson, forgetWake, handOver, needsYesWords, newWakeAddress, ownGrants, serviceReport, serviceStart, serviceStop, statusRows, stopWork, syncService, waitForRunHere, wakeAddress, wakeDropWords } from "../src/wake-helper.ts";
import { addRunLine, clearMark, isHeld, loadWake, markEnded, soonHeld, updateWake, writeMark } from "../src/wake-store.ts";

let dir: string;
let host: ServiceHost;
const plist = (): string => path.join(dir, "mgr", "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
const calls = (): string[] => {
  try {
    return readFileSync(path.join(dir, "mgr", "calls.log"), "utf8").trim().split("\n").map((l) => (JSON.parse(l) as string[]).slice(0, 2).join(" "));
  } catch {
    return [];
  }
};
type WithRows = Endpoint & { rows?: Record<string, { row: string; since: number; key: string; by?: number }> };
/** A session in a folder, shared with these people; `strong`: who has a strong row, given by the process `by`. */
async function session(name: string, conv: string, shares: string[], strong: string[] = [], by = process.pid, agent: string | null = null): Promise<Endpoint> {
  const folder = path.join(dir, name);
  mkdirSync(folder, { recursive: true });
  const e = await openConversation(folder, agent, null, conv);
  await updateEndpoint(e.id, (x) => {
    x.shares = shares;
    if (strong.length) (x as WithRows).rows = Object.fromEntries(strong.map((c) => [c, { row: "always", since: 1000, key: "k".repeat(16), by }]));
  });
  return (await sessionById(e.id))!;
}
const DEAD = 2 ** 22 + 4321;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "pl-wakeh-"));
  process.env.PEERLINK_HOME = path.join(dir, "pl");
  host = serviceHost({ PEERLINK_SERVICE_HOST: `fake-files:${path.join(dir, "mgr")}`, PEERLINK_SERVICE_PLATFORM: "darwin", PEERLINK_HOME: path.join(dir, "pl") });
  // (The hand-over at a close installs the service when none is there: the same stand-in manager.)
  process.env.PEERLINK_SERVICE_HOST = `fake-files:${path.join(dir, "mgr")}`;
  process.env.PEERLINK_SERVICE_PLATFORM = "darwin";
});
afterEach(() => {
  delete process.env.PEERLINK_HOME;
  delete process.env.PEERLINK_WAKE_RUN;
  delete process.env.PEERLINK_SERVICE_HOST;
  delete process.env.PEERLINK_SERVICE_PLATFORM;
  rmSync(dir, { recursive: true, force: true });
});

describe("wake: the background service is there only when a session needs it", () => {
  it("no strong row, no service: after a share with 'Ask first' no login item of peerlink is on the computer", async () => {
    await session("shop", "c1", ["pl-sara"]);
    expect(await syncService("Sara", host)).toBeNull();
    expect(existsSync(plist())).toBe(false);
    expect(calls()).toEqual([]);
  });

  it("installed with the first strong row: the service is installed now, with one line that says so and how to stop it", async () => {
    await noteGrants((await session("shop", "c1", ["pl-sara"], ["pl-sara"])).id);
    const line = await syncService("Sara", host);
    expect(line).toBe(`peerlink now works in the background for Sara while the window is closed. To turn it off: peerlink service stop`);
    expect(line).toBe(INSTALLED_LINE("Sara"));
    expect(existsSync(plist())).toBe(true);
    expect(calls()).toEqual(["launchctl bootstrap"]);
  });

  it("a strong row of a helper that is gone and handed nothing over is over: it installs nothing", async () => {
    await noteGrants((await session("shop", "c1", ["pl-sara"], ["pl-sara"], DEAD)).id, null, DEAD);
    expect(await syncService("Sara", host)).toBeNull();
    expect(existsSync(plist())).toBe(false);
  });

  it("a strong row in a session of an agent that cannot be woken installs nothing", async () => {
    await noteGrants((await session("shop", "c1", ["pl-sara"], ["pl-sara"], process.pid, "antigravity")).id);
    expect(await syncService("Sara", host)).toBeNull();
    expect(existsSync(plist())).toBe(false);
  });

  it("removed with the last strong row: the service is stopped and its file is gone", async () => {
    const e = await session("shop", "c1", ["pl-sara"], ["pl-sara"]);
    await noteGrants(e.id);
    await syncService("Sara", host);
    await updateEndpoint(e.id, (x) => void delete (x as WithRows).rows);
    await noteGrants(e.id);
    expect(await syncService(null, host)).toBeNull();
    expect(existsSync(plist())).toBe(false);
    expect(calls().at(-1)).toBe("launchctl bootout");
  });

  it("an update: the service of the version before ends (its folder is gone after setup), and the one of the new version starts only when a session needs it", async () => {
    // (The owner's Mac, 2026-12-22: the file still named app/0.3.0-rc.20, and launchd had started it 698 times for nothing.)
    const old = { node: process.execPath, script: "/home/sara/.peerlink/app/0.3.0-rc.20/dist/service.js" };
    // No service on this computer: an update puts none there.
    await refreshService("/home/sara/.peerlink/app/9.9.9", host);
    expect([existsSync(plist()), calls()]).toEqual([false, []]);
    // Nobody needs it: it goes.
    await installService(host, old);
    await refreshService("/home/sara/.peerlink/app/9.9.9", host);
    expect(existsSync(plist())).toBe(false);
    expect(calls()).toEqual(["launchctl bootstrap", "launchctl bootout"]);
    // A session needs it: the new version's own file.
    await noteGrants((await session("shop", "c1", ["pl-sara"], ["pl-sara"])).id);
    await installService(host, old);
    // (The stand-in does not look for the file; a real computer refuses a program that is not there.)
    await refreshService("/home/sara/.peerlink/app/9.9.9", host);
    const text = readFileSync(plist(), "utf8");
    expect(text).toContain("/home/sara/.peerlink/app/9.9.9/dist/service.js");
    expect(text).not.toContain("0.3.0-rc.20");
    expect(calls().slice(2)).toEqual(["launchctl bootstrap", "launchctl bootout", "launchctl bootstrap"]);
  });

  it("stop all: `peerlink service stop` takes the service off, ends every handed-over grant and gives each session a new address; start turns it on again", async () => {
    const e = await session("shop", "c1", ["pl-sara"], ["pl-sara"]);
    await noteGrants(e.id);
    await syncService("Sara", host);
    await handOver(e.id);
    const before = (await loadWake()).sessions[e.id]!.wake;
    const said = await serviceStop(host);
    expect(said).toContain("Background work: off");
    expect(said).toContain("A closed session stays closed for everybody now.");
    const f = await loadWake();
    expect(f.off).toBe(true);
    expect(f.sessions[e.id]!.grants).toEqual({});
    expect(isHeld(f.sessions[e.id])).toBe(false);
    expect(f.sessions[e.id]!.wake).not.toBe(before);
    expect(existsSync(plist())).toBe(false);
    // Off: a strong row installs nothing, a close hands nothing over, and the session has no second address.
    expect(await syncService("Sara", host)).toBeNull();
    expect((await handOver(e.id)).size).toBe(0);
    expect((await statusRows()).find((r) => r[0] === "Background work")?.[1]).toBe(`off   To turn it on: ${CMD.start}`);
    expect(await serviceReport(host)).toContain("Background work: off");
    // On again: a window that has a strong row (this process) needs it.
    await updateWake((f) => void delete f.off);
    await noteGrants(e.id);
    expect(await serviceStart(host)).toMatch(/Background work/);
    expect((await loadWake()).off).toBeUndefined();
    expect(existsSync(plist())).toBe(true);
  });

  it("with no strong row `peerlink service` says that nothing is installed, and `service start` installs nothing", async () => {
    await session("shop", "c1", ["pl-sara"]);
    // (Nothing is installed yet; the report says it starts by itself: 5f30393a.)
    expect(await serviceReport(host)).toContain("Background work: on, not started yet");
    expect(await serviceStart(host)).toContain("It starts by itself with the rows Read only, Always allow and It's me.");
    expect(existsSync(plist())).toBe(false);
  });
});

describe("wake: a strong row holds after the window closed, by a hand-over", () => {
  it("at a normal close the helper hands over its own rows of people, and only those", async () => {
    const e = await session("shop", "c1", ["pl-sara", "pl-omar", "pl-lina"], ["pl-sara"]);
    await updateEndpoint(e.id, (x) => {
      const rows = (x as WithRows).rows!;
      rows["pl-omar"] = { row: "me", since: 2000, key: "o".repeat(16), by: DEAD }; // given by a helper that is gone
      rows["pl-gone"] = { row: "always", since: 1, key: "g".repeat(16), by: process.pid }; // not shared with any more
      rows["local:eother00000000000000"] = { row: "me", since: 1, key: "local", by: process.pid }; // an own session here
    });
    const now = (await endpointById(e.id))!;
    expect(Object.keys(ownGrants(now))).toEqual(["pl-sara"]);
    const kept = await handOver(now.id);
    expect([...kept]).toEqual(["pl-sara"]);
    const r = (await loadWake()).sessions[e.id]!;
    expect(isHeld(r)).toBe(true);
    expect(r).toMatchObject({ conv: "c1", dir: e.dir, agent: "claude-code", grants: { "pl-sara": { row: "always", since: 1000, key: "k".repeat(16) } } });
    expect(r.wake).toMatch(/^e[a-z0-9]{19}$/);
    // Paths of the agent's own folders only: no key, no token.
    expect(Object.keys(r.env ?? {}).every((k) => /^(?:CLAUDE_CONFIG_DIR|CODEX_HOME|XDG_[A-Z]+_HOME|OPENCODE_CONFIG(?:_DIR)?|GEMINI_CLI_HOME|PEERLINK_(?:HOME|BIN_DIR|LAUNCHER))$/.test(k))).toBe(true);
  });

  it("with no background service on the computer (it cannot be installed), a strong row ends at the close: nothing is held", async () => {
    const e = await session("shop", "c1", ["pl-sara"], ["pl-sara"]);
    // (No stand-in manager: under vitest the real one is refused, as on a Linux with no user systemd.)
    delete process.env.PEERLINK_SERVICE_HOST;
    expect((await handOver(e.id)).size).toBe(0);
    const r = (await loadWake()).sessions[e.id]!;
    expect(isHeld(r)).toBe(false);
    expect(r.grants).toEqual({});
  });

  it("nothing is handed over: no conversation id, an agent that cannot be woken, or no strong row of this helper", async () => {
    const e = await session("shop", "c1", ["pl-sara"], ["pl-sara"]);
    await updateEndpoint(e.id, (x) => void (x.convs = []));
    expect((await handOver(e.id)).size).toBe(0);
    expect((await handOver((await session("agy", "c2", ["pl-sara"], ["pl-sara"], process.pid, "antigravity")).id)).size).toBe(0);
    expect((await handOver((await session("old", "c3", ["pl-sara"], ["pl-sara"], DEAD)).id)).size).toBe(0);
    expect(Object.values((await loadWake()).sessions).filter((r) => isHeld(r))).toEqual([]);
  });

  it("a helper that is killed hands nothing over: its record has no word of a normal end, and the next helper of that session finds no row", async () => {
    const e = await session("shop", "c1", ["pl-sara"], ["pl-sara"], DEAD - 2);
    // While its window was open, that helper wrote its grants into the record. Then it was killed.
    await noteGrants(e.id, null, DEAD - 2);
    let r = (await loadWake()).sessions[e.id]!;
    expect(r.holder).toBe(DEAD - 2);
    expect(isHeld(r)).toBe(false);
    expect(await syncService("Sara", host)).toBeNull();
    // The helper that the keeper starts again, or a new window of that conversation:
    expect(await begin(e.id, "c1")).toEqual({ run: null, busy: null, adopted: [] });
    r = (await loadWake()).sessions[e.id]!;
    expect(r.grants).toEqual({});
    expect(ownGrants(await sessionById(e.id))).toEqual({});
  });

  it("the agent's own end hook says that the window ended in the normal way (Claude Code ends its helper before that hook): then the session is held", async () => {
    const e = await session("shop", "c1", ["pl-sara"], ["pl-sara"], DEAD - 3);
    await noteGrants(e.id, null, DEAD - 3);
    // (The window's agent process, as its SessionStart hook named it.)
    await updateWake((f) => void (f.sessions[e.id]!.agent_pid = 4242));
    expect(await markEnded({ conv: "another conversation", agentPid: 4242 })).toBe(0);
    // The end hook of another agent process (another window of that conversation), or one that names no process: nothing.
    expect(await markEnded({ conv: "c1", agentPid: 999 })).toBe(0);
    expect(await markEnded({ conv: "c1" })).toBe(0);
    expect(isHeld((await loadWake()).sessions[e.id])).toBe(false);
    expect(await markEnded({ conv: "c1", agentPid: 4242 })).toBe(1);
    expect(isHeld((await loadWake()).sessions[e.id])).toBe(true);
    // The same word for a session whose helper still lives holds nothing before that helper is gone.
    const f = await session("lab", "c2", ["pl-sara"], ["pl-sara"]);
    await noteGrants(f.id);
    expect((await loadWake()).sessions[f.id]!.keeper).toBe(process.pid);
    expect(await markEnded({ dir: f.dir, agent: "claude-code" })).toBe(1);
    const r = (await loadWake()).sessions[f.id]!;
    expect(isHeld(r)).toBe(false);
    expect(soonHeld(r)).toBe(true);
  });

  it("a helper behind another keeper (a new window of that conversation) does not take the rows of a helper that is gone", async () => {
    const e = await session("shop", "c1", ["pl-sara"], ["pl-sara"], DEAD - 4);
    await noteGrants(e.id, null, DEAD - 4);
    await updateWake((f) => void (f.sessions[e.id]!.keeper = DEAD - 5));
    expect(await begin(e.id, "c1")).toEqual({ run: null, busy: null, adopted: [] });
    // (The flow test wake-flow "kept at a keeper restart" shows the other side with the real keeper. A keeper with the same
    // process id and another start time is another keeper: the record names both.)
    expect((await loadWake()).sessions[e.id]!.grants).toEqual({});
  });

  it("a window that opens the same conversation again takes the rows back as its own, and the service lets the session go", async () => {
    const e = await session("shop", "c1", ["pl-sara"], ["pl-sara"], DEAD - 1);
    // (The helper that held the row closed in the normal way.)
    await handOver(e.id, null, DEAD - 1);
    expect(ownGrants(await endpointById(e.id))).toEqual({});
    const b = await begin(e.id, "c1");
    expect(b).toEqual({ run: null, busy: null, adopted: ["pl-sara"] });
    expect(ownGrants(await endpointById(e.id))).toEqual({ "pl-sara": { row: "always", since: 1000, key: "k".repeat(16) } });
    // The window's helper holds them again: the record names it, and the service lets the session go.
    const r = (await loadWake()).sessions[e.id]!;
    expect(isHeld(r)).toBe(false);
    expect(r.holder).toBe(process.pid);
    expect(Object.keys(r.grants)).toEqual(["pl-sara"]);
  });

  it("new conversation: a helper of another conversation in that folder takes nothing, and the old session is over for the service", async () => {
    const e = await session("shop", "c1", ["pl-sara"], ["pl-sara"]);
    await handOver(e.id);
    expect(await begin(e.id, "c-other")).toEqual({ run: null, busy: null, adopted: [] });
    expect(await begin(e.id, null)).toEqual({ run: null, busy: null, adopted: [] });
    expect(isHeld((await loadWake()).sessions[e.id])).toBe(true);
    await forgetWake(e.id);
    expect((await loadWake()).sessions[e.id]).toBeUndefined();
  });

  it("a grant is never taken back for somebody that the session is not shared with any more", async () => {
    const e = await session("shop", "c1", ["pl-sara"], ["pl-sara"]);
    expect(await adopt(e.id, { "pl-sara": { row: "always", since: 5, key: "a".repeat(16) }, "pl-eve": { row: "always", since: 5, key: "b".repeat(16) }, "pl-bad": { row: "owner", since: 5, key: "c" } })).toEqual(["pl-sara"]);
    expect(Object.keys(((await endpointById(e.id)) as WithRows).rows!)).toEqual(["pl-sara"]);
  });

  it("unshare: a strong row that is taken away leaves the record, and the session gets a new second address", async () => {
    const e = await session("shop", "c1", ["pl-sara", "pl-omar"], ["pl-sara", "pl-omar"]);
    await handOver(e.id);
    const first = (await loadWake()).sessions[e.id]!.wake;
    const second = await newWakeAddress(e.id, ["pl-omar"]);
    expect(second).toMatch(/^e[a-z0-9]{19}$/);
    expect(second).not.toBe(first);
    let r = (await loadWake()).sessions[e.id]!;
    expect(Object.keys(r.grants)).toEqual(["pl-sara"]);
    expect(isHeld(r)).toBe(true);
    // Block or remove: everywhere, and a session with no grant left is not held.
    expect(await forgetPerson("pl-sara")).toEqual([e.id]);
    r = (await loadWake()).sessions[e.id]!;
    expect(r.grants).toEqual({});
    expect(isHeld(r)).toBe(false);
    expect(r.wake).not.toBe(second);
  });

  it("the second address is made with the first strong row of a session, and it stays the same until a row is taken away", async () => {
    const e = await session("shop", "c1", ["pl-sara"], ["pl-sara"]);
    const a = await wakeAddress(e, "c1");
    expect(a).toMatch(/^e[a-z0-9]{19}$/);
    expect(await wakeAddress(e, "c1")).toBe(a);
    expect(await wakeAddress(await session("agy", "c2", ["pl-sara"], ["pl-sara"], process.pid, "antigravity"), "c2")).toBeNull();
  });
});

describe("wake: two writers, and the words", () => {
  it("two writers: a window that opens a conversation in which a run works takes nothing and hears who it works for", async () => {
    const e = await session("shop", "c1", ["pl-sara"], ["pl-sara"]);
    await handOver(e.id);
    const since = new Date(2026, 11, 18, 14, 2).getTime();
    await writeMark({ run: "r1", service: process.pid, agent_pid: null, endpoint: e.id, conv: "c1", for: "Sara", since });
    const b = await begin(e.id, "c1");
    expect(b).toEqual({ run: null, busy: { for: "Sara", since }, adopted: [] });
    expect(busyLine(b.busy!)).toBe("peerlink works in this conversation for Sara right now, since 14:02. It ends by itself; to end it now: peerlink stop work");
    expect(isHeld((await loadWake()).sessions[e.id])).toBe(true);
    // The helper of that run itself is told that it is the run's.
    process.env.PEERLINK_WAKE_RUN = "r1";
    // (It takes the record's grants as its own at once: a message that reaches it directly is never "ask first".)
    expect(await begin(e.id, "c1")).toEqual({ run: "r1", busy: null, adopted: ["pl-sara"] });
  });

  it("Codex gives peerlink's server no PEERLINK_WAKE_RUN in a plain `codex exec` run: the helper learns its run from the run's mark when the run's agent process is one of its parents; another window learns nothing", async () => {
    const e = await session("shop", "c1", ["pl-sara"], ["pl-sara"]);
    await handOver(e.id);
    delete process.env.PEERLINK_WAKE_RUN;
    delete process.env.PEERLINK_WAKE_CONV;
    const mark = { run: "r1", service: process.pid, endpoint: e.id, conv: "c1", for: "Sara", since: Date.now() };
    // Another window of the conversation: the run's agent is not one of its parents.
    await writeMark({ ...mark, agent_pid: 999_999 });
    expect(await learnRun("c1", async () => [process.ppid, 1])).toBeNull();
    expect(process.env.PEERLINK_WAKE_RUN).toBeUndefined();
    expect(await begin(e.id, "c1")).toMatchObject({ run: null, busy: { for: "Sara" } });
    // No run in another conversation.
    expect(await learnRun("c2", async () => [999_999])).toBeNull();
    // The run's own helper: Codex started its server below the run's agent.
    await writeMark({ ...mark, agent_pid: process.ppid });
    expect(await learnRun("c1", async () => [12345, process.ppid, 1])).toBe("r1");
    expect([process.env.PEERLINK_WAKE_RUN, process.env.PEERLINK_WAKE_CONV]).toEqual(["r1", "c1"]);
    // From here on it is the run's helper, as with the variable: it takes the grants at once.
    expect(await begin(e.id, "c1")).toEqual({ run: "r1", busy: null, adopted: ["pl-sara"] });
    delete process.env.PEERLINK_WAKE_CONV;
  });

  it("the run ends first: a window of that agent in that folder waits until the run ended; another folder or agent does not wait", async () => {
    const e = await session("oc", "ses_1", ["pl-sara"], ["pl-sara"], process.pid, "opencode");
    const mark = { run: "r1", service: process.pid, agent_pid: null, endpoint: e.id, conv: "ses_1", dir: e.dir, agent: "opencode" as const, for: "Sara", since: new Date(2026, 11, 18, 14, 2).getTime() };
    await writeMark(mark);
    const said: string[] = [];
    expect(await waitForRunHere("opencode", dir, { say: (l) => said.push(l) })).toBe(true);
    expect(await waitForRunHere("codex", e.dir, { say: (l) => said.push(l) })).toBe(true);
    expect(said).toEqual([]);
    let ended = 0;
    const t0 = Date.now();
    setTimeout(() => {
      ended = Date.now();
      clearMark("ses_1");
    }, 400);
    expect(await waitForRunHere("opencode", e.dir, { tickMs: 20, say: (l) => said.push(l) })).toBe(true);
    // It came back only after the run's mark was gone.
    expect(ended).toBeGreaterThan(t0);
    expect(Date.now()).toBeGreaterThanOrEqual(ended);
    expect(said[0]).toBe("peerlink works in this folder for Sara, since 14:02");
    expect(said).toContain("  To end it now, in another terminal: peerlink stop work");
    expect(said.at(-1)).toBe("peerlink finished that work.");
  });

  it("history: one line for each run in the status, the newest first, and nothing when there was none", async () => {
    expect(await statusRows()).toEqual([]);
    const at = new Date(2026, 11, 18, 14, 2).getTime();
    await addRunLine({ who: "Sara", session: "shop", at: Date.now() - 3_600_000, ms: 120_000, end: "replied" });
    await addRunLine({ who: "Omar", session: "lab", at: Date.now() - 60_000, ms: 4000, end: "needs_yes" });
    const row = (await statusRows()).find((r) => r[0] === "Work while the window was closed")!;
    expect((row[1] as string[])[0]).toMatch(/^Omar \d\d:\d\d, 4 s, a step needed your yes and was not done$/);
    expect((row[1] as string[])[1]).toMatch(/^Sara \d\d:\d\d, 2 min, replied$/);
    void at;
  });

  it("stop work with no run says so", async () => {
    expect(await stopWork("c1")).toBe("No work runs in the background now.");
  });

  it("the sender's words for what the service said: fixed sentences, and a step only as the agent named it", () => {
    expect(wakeDropWords("closed", undefined, "Bob")).toBe("Bob's session is closed, and it does not open for you. Bob must be there for your messages");
    expect(wakeDropWords("not_opened", "the conversation is gone", "Bob")).toBe("Bob's computer could not open the session: the conversation is gone. Nothing was done");
    expect(wakeDropWords("no_progress", undefined, "Bob")).toBe("Bob's session made no progress for 15 minutes and was stopped. Ask Bob to look");
    expect(wakeDropWords("far_limit", undefined, "Bob")).toBe("Bob's session worked for 6 hours and was stopped. Ask Bob to look");
    expect(wakeDropWords("stopped", undefined, "Bob")).toBe("Bob stopped the work");
    expect(wakeDropWords("full", undefined, "Bob")).toBeNull();
    expect(needsYesWords("Bob", "curl https://example.com")).toBe("`curl https://example.com` needed Bob's yes, so it was not done");
    expect(needsYesWords("Bob", "a `b`\u0007\nc")).toBe("`a  b   c` needed Bob's yes, so it was not done");
    expect(needsYesWords("Bob", undefined)).toBe("a step needed Bob's yes, so it was not done");
  });
});

describe("S2 of the sixth pass: a strong row taken away while the record of the background work cannot change", () => {
  it("fails closed: \"Not done completely\", with the one step that ends it now", async () => {
    const e = await session("shop", "c1", ["pl-sara"], ["pl-sara"]);
    await noteGrants(e.id);
    expect(Boolean((await loadWake()).sessions[e.id])).toBe(true);
    // Another program holds the lock of wake.json (a live process, a fresh lock): the record cannot change for 10 s.
    writeFileSync(path.join(dir, "pl", "wake.lock"), `${process.pid} held`);
    const { PeerApp } = await import("../src/app.ts");
    const logs: string[] = [];
    const me = { log: (l: string) => void logs.push(l), tellContact: async () => {} };
    await expect(PeerApp.prototype.strongRowLost.call(me as never, e.id, ["pl-sara"])).rejects.toThrow(/^✗ Not done completely[\s\S]*service can still open this session[\s\S]*peerlink service stop/);
    expect(logs.join("\n")).toMatch(/^wake: /);
    rmSync(path.join(dir, "pl", "wake.lock"), { force: true });
  }, 30_000);
});
