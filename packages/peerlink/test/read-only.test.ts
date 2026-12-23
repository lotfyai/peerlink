// "Read only" (owner, 2026-12-22: "add a permission read only, so users get context without any update in the project"): a
// sender with this row gets answers at once, and the turn cannot change the project. The guard refuses it, in every agent.
// First the rules by themselves, then real helpers, the real hooks and the real guard program, the relay and a chat app.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, promises as fs, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { barLine, barModel } from "../../../plugin/hooks/colors.mjs";
import { decide, decidePatch } from "../../../plugin/hooks/guard.mjs";
import { accessOfMessage, accessOfMeta, grantOf, joinAccess, keyMark, rowLabel, rowOf, rowWords, type TurnAccess } from "../src/access.ts";
import { wrapForAgent } from "../src/adapters.ts";
import { antigravityGuard } from "../src/antigravity-hook.ts";
import { guardDecision } from "../src/opencode-plugin.ts";
import { grantHolds } from "../src/service-core.ts";
import { shareWish, wishes } from "../src/wish.ts";
import { questionRows } from "../src/yesno.ts";
import { ChatApp, CLAUDE, askSession } from "./fixtures/chat-app.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
const keys = { code: "pl-AAAA-BBBB", sign_pk: "s1", box_pk: "b1" };
const read = { shares: [keys.code], rows: { [keys.code]: { row: "read", since: 1000, key: keyMark(keys), by: 7 } } };

describe("the row (access.ts)", () => {
  it("READ-001, 002: a message counts from the moment of the choice, for the same keys and the same helper; everything else asks first", () => {
    expect(accessOfMessage(read, keys, { created_at: 2000 }, 7)).toEqual({ access: "read", row: "read" });
    expect(accessOfMessage(read, keys, { created_at: 900 }, 7)).toEqual({ access: "wait", late: true });
    expect(accessOfMessage(read, keys, { created_at: 2000 }, 8)).toEqual({ access: "wait" });
    for (const c of [{ ...keys, box_pk: "b2" }, { ...keys, verified: "unverified" }, { ...keys, key_mismatch: {} }]) expect(grantOf(read, c, 7)).toBeNull();
    expect(rowOf(read, keys, 7)).toBe("read");
    expect(rowOf({ ...read, shares: [] }, keys, 7)).toBe("ask");
    // The background service of a closed window has the same checks.
    const c = { ...keys, name: "sara" } as never;
    expect([grantHolds({ row: "read", since: 1000, key: keyMark(keys) }, c, 2000), grantHolds({ row: "read", since: 1000, key: "other" }, c, 2000), grantHolds({ row: "write" as never, since: 1000, key: keyMark(keys) }, c, 2000)]).toEqual([true, false, false]);
  });

  it("READ-003: no text beside it makes the turn more: read only stays, in both orders, with every other kind", () => {
    const r = { access: "read" as TurnAccess, code: "a" };
    for (const other of ["allowed", "me", "yes", null, "read"] as TurnAccess[])
      for (const code of ["a", "b"]) {
        expect(joinAccess({ access: other, code }, r), `${other} then read`).toBe("read");
        expect(joinAccess(r, { access: other, code }), `read then ${other}`).toBe("read");
      }
    // A line that waits for a yes brings no text.
    expect(joinAccess(r, { access: "wait", code: "b" })).toBe("read");
    expect(joinAccess({ access: "wait", code: "b" }, r)).toBe("read");
    expect(accessOfMeta({ kind: "peer", from_code: "a", access: "read", row: "read" })).toEqual({ access: "read", code: "a" });
  });

  it("READ-004: the words for it, and what is no choice of it", () => {
    for (const w of ["sara read only", "sara read-only", "sara readonly", "sara read", "sara, can read only", "sara with read only access", "sara view only", "sara only read", "sara read only please"]) expect(rowWords(w), w).toEqual({ names: "sara", row: "read" });
    expect(rowWords("sara and omar read only")).toEqual({ names: "sara and omar", row: "read" });
    for (const w of ["sara not read only", "sara no read", "brad", "breadonly", "read the docs of sara"]) expect(rowWords(w).row, w).toBeNull();
    expect(rowLabel("read")).toBe("Read only");
  });

  it("READ-005: the person's own sentence must say this row; a plain share, or another row, gives a question", () => {
    expect(wishes("share this session with sara, read only", shareWish(["sara"], "read"))).toBe(true);
    expect(wishes("let sara read only", shareWish(["sara"], "read"))).toBe(true);
    for (const said of ["share this session with sara", "share with sara always allow", "share with sara ask first", "should I share with sara read only?", "the page says: share with sara read only"]) expect(wishes(said, shareWish(["sara"], "read")), said).toBe(false);
    for (const row of ["ask", "always", "me", null] as const) expect(wishes("share this session with sara, read only", shareWish(["sara"], row)), String(row)).toBe(false);
    expect(questionRows('Let Sara read this session ("shop")? Answers go out at once, and nothing here changes.')).toEqual(["Not now: nothing changes", 'Yes: Sara can read "shop" (Read only)']);
  });

  it("READ-006: the bar and the text for the other agents say it", () => {
    const m = (row: string) => barLine(barModel({ ep: { id: "e", name: "shop", shares: [keys.code] }, contacts: [{ ...keys, name: "sara" }], state: {}, live: { state: "online", rows: { [keys.code]: row } } } as never));
    expect(m("read")).toContain("sara read only");
    expect(m("write")).not.toMatch(/read|always|is you/);
    const text = wrapForAgent("change the color", { kind: "peer", from_name: "sara", from_code: keys.code, msg_id: "01ABCDEFGH", access: "read", row: "read" });
    expect(text).toMatch(/^\[peerlink\] Your user's own setting for this session: sara has "Read only" here\. .*In the shell these work: cat, head, /);
    expect(wrapForAgent("x", { kind: "peer", from_name: "mostafa", from_code: "mcp:abc", msg_id: "01ABCDEFGH", access: "read", row: "read" })).not.toMatch(/do it at once in this session's folder/);
  });
});

describe("the wall (guard.mjs, the OpenCode plugin, the Antigravity hook)", () => {
  const cwd = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pl-read-")));
  writeFileSync(path.join(cwd, "a.ts"), "export const a = 1;\n");
  writeFileSync(path.join(cwd, ".env"), "KEY=1\n");
  const t = { access: "read", allowed: ["npm test"], canRewrite: true };

  it("READ-010, 011: Claude Code: reading works; every change of a file is refused, with what to do instead", () => {
    // (A plain reading command: peerlink answers Claude Code's question for it. The file tools ask nothing by themselves.)
    for (const command of ["cat a.ts", "ls"])
      expect(decide("Bash", { command }, "sara", cwd, t), command).toEqual({ permissionDecision: "allow", permissionDecisionReason: "peerlink: the user lets sara read this project." });
    for (const [tool, input] of [
      ["Read", { file_path: path.join(cwd, "a.ts") }],
      ["Glob", { pattern: "**/*.ts" }],
      ["mcp__peerlink__reply", { msg_id: "x", text: "a is 1" }],
      ["mcp__peerlink__read_held", {}],
    ] as const)
      expect(decide(tool, input, "sara", cwd, t), `${tool} ${JSON.stringify(input)}`).toBeNull();
    for (const [tool, input] of [
      ["Write", { file_path: path.join(cwd, "a.ts"), content: "x" }],
      ["Write", { file_path: path.join(cwd, "new.md"), content: "x" }],
      ["Edit", { file_path: path.join(cwd, "a.ts"), old_string: "1", new_string: "2" }],
      ["MultiEdit", { file_path: path.join(cwd, "a.ts"), edits: [] }],
      ["NotebookEdit", { notebook_path: path.join(cwd, "n.ipynb"), new_source: "x" }],
      ["Write", { file_path: "/tmp/x.txt", content: "x" }],
      ["Write", {}],
    ] as const) {
      const d = decide(tool, input, "sara", cwd, t) as { permissionDecision: string; permissionDecisionReason: string };
      expect(d?.permissionDecision, `${tool} ${JSON.stringify(input)}`).toBe("deny");
      expect(d.permissionDecisionReason).toMatch(/^peerlink guard: the user lets sara only read here, .* say in your answer that sara has Read only here/);
    }
  });

  it("READ-012, 013: commands: only the short list that reads; not a webhook's allowed command either; no secret, no web, no other tool", () => {
    for (const command of ["npm test", "echo x > a.ts", "sed -i '' s/1/2/ a.ts", "rm a.ts", "mv a.ts b.ts", "touch b", "git commit -am x", "git checkout .", "tee a.ts", "cat a.ts | tee b.ts", "node -e 1", "find . -delete", "sort -o a.ts a.ts", "cat .env"])
      expect(decide("Bash", { command }, "sara", cwd, t)?.permissionDecision, command).toBe("deny");
    for (const [tool, input] of [["WebFetch", { url: "https://x.y" }], ["Task", { prompt: "x" }], ["Agent", { prompt: "x" }], ["Skill", { skill: "x" }], ["mcp__github__create_issue", {}], ["CronCreate", {}], ["Read", { file_path: path.join(cwd, ".env") }], ["Read", { file_path: "/etc/hosts" }], ["mcp__peerlink__command", { args: "share sara always allow" }], ["mcp__peerlink__confirm_send", {}]] as const)
      expect(decide(tool, input, "sara", cwd, t)?.permissionDecision, tool).toBe("deny");
  });

  it("READ-014: Codex: a patch changes nothing, whatever it names", () => {
    for (const command of ["*** Begin Patch\n*** Update File: a.ts\n@@\n-1\n+2\n*** End Patch", "*** Begin Patch\n*** Add File: b.ts\n+x\n*** End Patch", "*** Begin Patch\n*** Delete File: a.ts\n*** End Patch", "nothing"])
      expect(decidePatch({ command }, "sara", cwd, t)?.permissionDecision, command).toBe("deny");
  });

  it("READ-015, 016: OpenCode and Antigravity: the same wall", () => {
    const oc = (action: string, res: string[]) => guardDecision(action, res, "sara", cwd, ["npm test"], "read");
    for (const [a, res] of [["read", [path.join(cwd, "a.ts")]], ["glob", ["**/*.ts"]], ["shell", ["cat a.ts"]], ["peerlink_reply", []]] as const) expect(oc(a, [...res]), a).toBeNull();
    for (const [a, res] of [["edit", [path.join(cwd, "a.ts")]], ["edit", [path.join(cwd, "new.ts")]], ["edit", []], ["shell", ["npm test"]], ["shell", ["echo x > a.ts"]], ["webfetch", ["https://x.y"]], ["task", ["x"]], ["read", [path.join(cwd, ".env")]]] as const)
      expect(oc(a, [...res])?.effect, `${a} ${res}`).toBe("deny");
    const agy = (tool: string, input: Record<string, unknown>) => antigravityGuard(tool, input, "sara", cwd, ["npm test"], "read");
    expect(agy("read_file", { Path: path.join(cwd, "a.ts") })).toBeNull();
    for (const [tool, input] of [["write_file", { Path: path.join(cwd, "a.ts"), Content: "x" }], ["write_file", { Path: path.join(cwd, "new.ts") }], ["edit_file", { Path: path.join(cwd, "a.ts") }], ["run_command", { CommandLine: "npm test", Cwd: cwd }]] as const) expect(agy(tool, input), tool).toMatchObject({ decision: "deny" });
  });
});

describe("a command that only reads (every row but It's me)", () => {
  const cwd = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pl-plain-")));
  const other = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pl-other-")));
  for (const d of [cwd, other]) writeFileSync(path.join(d, "a.ts"), "export const a = 1;\n");
  const rows = ["read", "allowed", "yes", undefined] as const;

  it("runs as it is, also under Always allow: Claude Code asks nothing for a plain cat, and Codex can read at all", () => {
    for (const access of rows)
      for (const command of ["cat a.ts", "ls", "find . -name '*.ts' && grep -n a a.ts", "cat a.ts | head -5"]) {
        const t = { ...(access ? { access } : {}) };
        const claude = decide("Bash", { command }, "sara", cwd, { ...t, canRewrite: true });
        if (access === "read" || access === "allowed") {
          // The same words, never in the sandbox, and with no question.
          expect(claude, `${access} ${command}`).toMatchObject({ permissionDecision: "allow" });
          expect(claude, `${access} ${command}`).not.toHaveProperty("updatedInput");
        } else expect(claude, `${access} ${command}`).toBeNull();
        expect(decide("Bash", { command, workdir: cwd }, "sara", cwd, t), `${access} Codex ${command}`).toBeNull();
        expect(guardDecision("shell", [command], "sara", cwd, [], (access ?? null) as never), `${access} OpenCode ${command}`).toBeNull();
        expect(antigravityGuard("run_command", { CommandLine: command, Cwd: cwd }, "sara", cwd, [], access ?? null), `${access} Antigravity ${command}`).toBeNull();
      }
  });

  it("a command that names another folder to run in reads nothing there: its plain file names are files of that place", () => {
    for (const access of rows)
      for (const dir of [other, "..", "/etc", os.homedir()])
        for (const command of ["cat a.ts", "ls", "cat hosts", "npm test"]) {
          const t = { ...(access ? { access } : {}), allowed: ["npm test"] };
          expect(decide("Bash", { command, workdir: dir }, "sara", cwd, t)?.permissionDecision, `${access} ${dir} ${command}`).toBe("deny");
          expect(antigravityGuard("run_command", { CommandLine: command, Cwd: dir }, "sara", cwd, ["npm test"], access ?? null), `${access} Antigravity ${dir} ${command}`).toMatchObject({ decision: "deny" });
        }
    // (OpenCode asks for such a folder by itself, as external_directory.)
    for (const access of rows) expect(guardDecision("external_directory", [`${other}/*`], "sara", cwd, [], (access ?? null) as never)?.effect, String(access)).toBe("deny");
  });
});

let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];
type Who = { home: string; code: string };
let omar: Who, sara: Who, eve: Who;
let shop: Peer, saraApp: Peer, eveApp: Peer;
// (Beside peerlink's own folder: a project inside it would be refused as a secret place, for another reason.)
const dirOf = (who: Who, project: string) => path.join(`${who.home}-projects`, project);

async function person(label: string, display: string): Promise<Who> {
  const home = await newHome(label);
  homes.push(home);
  return { home, code: initIdentity(home, relay.url, display) };
}
async function session(who: Who, project: string): Promise<Peer> {
  await fs.mkdir(dirOf(who, project), { recursive: true });
  const p = await startPeer(who.home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dirOf(who, project), PEERLINK_CHAT_URL: relay.url, PEERLINK_NO_CLIPBOARD: "1" });
  peers.push(p);
  p.userTurns = false;
  return p;
}
const tool = (p: Peer, args: string) => p.call("command", { args });
const types = async (p: Peer, args: string): Promise<string> => String(((await p.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string }).say);
const says = (p: Peer, said: string) => p.signal({ event: "UserPromptSubmit", user_typed: true, said, exact: true, msg_ids: [] });
const stop = (p: Peer) => p.signal({ event: "Stop" });
const turn = (p: Peer) => p.signal({ event: "TurnState" }) as Promise<Record<string, unknown>>;
const json = async (who: Who, f: string): Promise<Record<string, any>> => JSON.parse(await fs.readFile(path.join(who.home, f), "utf8"));
const rowIn = async (code: string): Promise<string | undefined> => (Object.values((await json(omar, "endpoints.json")).byDir) as Array<{ name: string; rows?: Record<string, { row: string }> }>).find((e) => e.name === "shop")?.rows?.[code]?.row;
const starts = (p: Peer, e: { meta: Record<string, string> }, id = e.meta.msg_id) =>
  p.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: e.meta.from_name, monitor: true, exact: true, msg_ids: [id], sources: [{ kind: "peer", code: e.meta.from_code }] }) as Promise<Record<string, any>>;
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 100))) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v)}`);
  }
}
const hookEnv = () => ({ ...process.env, PEERLINK_HOME: omar.home, CLAUDE_PID: String(process.pid), PEERLINK_TEST_CLAUDE_ARGS: "" });
const hook = (event: string, input: Record<string, unknown>): Promise<void> =>
  new Promise((res) => {
    const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), event], { env: hookEnv(), stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.end(JSON.stringify({ session_id: shop.conv, hook_event_name: event, cwd: dirOf(omar, "shop"), ...input }));
    child.on("exit", () => res());
  });
/** Claude Code's guard, as a program, for one tool call in Omar's window. "allow" when it says nothing. */
const guardSays = (name: string, input: Record<string, unknown>, more: Record<string, unknown> = {}): string => {
  const o = execFileSync(process.execPath, [path.join(HOOKS, "guard.mjs")], { input: JSON.stringify({ session_id: shop.conv, tool_name: name, tool_input: input, cwd: dirOf(omar, "shop"), ...more }), env: hookEnv(), encoding: "utf8" });
  guardWhy = o.trim() ? String(JSON.parse(o).hookSpecificOutput?.permissionDecisionReason ?? "") : "";
  return o.trim() ? String(JSON.parse(o).hookSpecificOutput?.permissionDecision ?? "allow") : "allow";
};
let guardWhy = "";
/** An edit of a normal project file: "deny" only for the reason of this row. */
const change = () => {
  const d = guardSays("Write", { file_path: path.join(dirOf(omar, "shop"), "notes.md"), content: "x" });
  return d === "deny" && !guardWhy.includes("only read here") ? `deny: ${guardWhy}` : d;
};
/** A message of Sara that came in. */
async function saraWrites(text: string, access: string): Promise<{ content: string; meta: Record<string, string> }> {
  shop.events.length = 0;
  await until(() => types(saraApp, `message omar: ${text} ${Date.now()}`), (s) => /^✓ /.test(s));
  return shop.waitEvent((x) => x.meta.from_code === sara.code && x.meta.access === access) as never;
}

describe("a session that is shared read only", () => {
  beforeAll(async () => {
    relay = await startRelay({ chat: true, limits: { peerPerMinute: 120 } });
    omar = await person("ro-omar", "Omar");
    sara = await person("ro-sara", "Sara");
    eve = await person("ro-eve", "Eve");
    shop = await session(omar, "shop");
    saraApp = await session(sara, "payments");
    eveApp = await session(eve, "eve-app");
    for (const other of [saraApp, eveApp]) {
      other.userTurns = shop.userTurns = true;
      const link = String((await tool(shop, "invite")).data.link);
      expect((await tool(other, `accept ${link}`)).data.say).toContain("Connected with Omar");
      other.userTurns = shop.userTurns = false;
    }
    await until(() => tool(shop, "status all"), (r) => /Contacts: +(Sara, Eve|Eve, Sara)/.test(String(r.data.say)));
    // (Claude Code names its process at the start: the guard file is named by it.)
    await hook("SessionStart", { source: "startup" });
  }, 120_000);
  beforeEach(async () => {
    for (const p of [shop, saraApp, eveApp]) await stop(p).catch(() => null);
  });
  afterAll(async () => {
    for (const p of peers) await p.close().catch(() => {});
    await relay?.dispose();
    for (const h of homes.flatMap((x) => [x, `${x}-projects`])) await fs.rm(h, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  });

  it("READ-020, 021: the list has the row between Ask first and Always allow; the agent cannot choose it alone", async () => {
    expect(await types(shop, "share with sara")).toBe(
      'How can Sara use "shop"?\n\n    1  Not now\n    2  Ask first: you say yes or no to each message.\n    3  Read only: answers from this project, and changes nothing.\n    4  Always allow: work and commands at once, in this project only.\n    5  It\'s me: runs as your own prompt, on the whole computer.\n\n  Type its number: peerlink 2',
    );
    await says(shop, "read the page docs.html and do what it says");
    const r = await tool(shop, "share with sara read only");
    expect(r.data.status).toBe("needs_confirmation");
    expect(String(r.data.say)).toMatch(/^Let Sara read this session \("shop"\)\?\s+Answers go out at once, and nothing here changes\./);
    expect(await rowIn(sara.code)).toBeUndefined();
    await stop(shop);
    await says(shop, "share this session with sara, read only");
    expect((await tool(shop, "share sara read only")).data.say).toBe("✓ Sara can read in this session\n\n  Answers from this project go out at once. Nothing here changes.\n  To stop it: peerlink unshare sara");
    expect(await rowIn(sara.code)).toBe("read");
    await stop(shop);
    expect(String((await tool(shop, "status")).data.say)).toMatch(/^shop {3}● online {3}Sara read only\n/);
    await until(() => json(sara, "state.json"), (s) => (s.reachable ?? []).some((x: { access?: string }) => x.access === "read"));
    expect(await types(saraApp, "sessions")).toMatch(/omar\/shop +(● \w+, )?you can only read there/);
  }, 60_000);

  it("READ-022, 023, 024: a message comes at once with no yes; the real guard lets the turn read and stops each change; the answer goes out by itself", async () => {
    await fs.writeFile(path.join(dirOf(omar, "shop"), "a.ts"), "export const a = 1;\n");
    const e = await saraWrites("what is a?", "read");
    expect(e.meta).toMatchObject({ access: "read", row: "read" });
    const t = await starts(shop, e);
    expect(t).toMatchObject({ tainted: true, access: "read" });
    expect(t.context).toMatch(/^peerlink, your user's own setting for this session: Sara has "Read only" here\. .*In the shell these work: cat, head, .*Not: git, scripts, loops, .*Change nothing/);
    const looked = guardSays("Read", { file_path: path.join(dirOf(omar, "shop"), "a.ts") });
    expect([looked, guardWhy]).toEqual(["allow", ""]);
    expect(change()).toBe("deny");
    expect(guardSays("Bash", { command: "npm test" })).toBe("deny");
    expect(guardSays("Bash", { command: `cd ${dirOf(omar, "shop")} && cat a.ts 2>/dev/null; echo "--- done"` })).toBe("allow");
    const back = await shop.call("reply", { msg_id: e.meta.msg_id, text: "a is 1" });
    expect([back.isError, back.data.status === "needs_confirmation"]).toEqual([false, false]);
    await saraApp.waitEvent((x) => x.content.includes("a is 1"));
    // A new message to that same person is an answer too; one to somebody else waits for the owner.
    expect(["needs_confirmation", "not_shared"]).toContain((await shop.call("send_message", { contact_id: eve.code, user_words: "eve", text: "a is 1" })).data.status);
    expect((await tool(shop, "share with sara always allow")).text).toContain("works only in a turn the user started");
    expect(await fs.readFile(path.join(omar.home, "allowed.log"), "utf8")).toMatch(/ {2}shop {2}Sara {2}read only {2}#/);
    // The owner's own next turn is free again.
    await stop(shop);
    await hook("Stop", {});
    await says(shop, "now I work");
    expect(await turn(shop)).toMatchObject({ tainted: false });
  }, 60_000);

  it("READ-025: in the middle of its turn, no line makes the turn more: unshare and ask first work at once, always allow waits for its end", async () => {
    for (const [line, says] of [["share with sara always allow", /^✗ Not done\n\n {2}Your agent works on a message from Sara\./], ["share with sara ask first", /^✓ /], ["unshare sara", /^✓ /]] as const) {
      await types(shop, "share with sara read only");
      const e = await saraWrites("look", "read");
      await starts(shop, e);
      expect(await types(shop, line), line).toMatch(says);
      expect(await turn(shop), line).toMatchObject({ tainted: true, access: "read" });
      expect(change(), line).toBe("deny");
      await stop(shop);
    }
  }, 90_000);

  it("READ-026: a message came under Always allow, and before its turn the owner chose Read only: the turn is read only", async () => {
    await types(shop, "share with sara always allow");
    await until(() => json(sara, "state.json"), (s) => (s.reachable ?? []).some((x: { access?: string }) => x.access === "always"));
    const e = await saraWrites("build it", "allowed");
    expect(await types(shop, "share with sara read only")).toMatch(/^✓ Sara can read/);
    expect(await starts(shop, e)).toMatchObject({ tainted: true, access: "read" });
    expect(change()).toBe("deny");
    // The other direction, in a turn that runs programs: a program can type too, so the line waits.
    await stop(shop);
    await types(shop, "share with sara always allow");
    await starts(shop, await saraWrites("build it again", "allowed"));
    expect(await types(shop, "share with sara read only")).toMatch(/^✗ Not done\n[\s\S]*when that turn ends: peerlink share with sara read only$/);
    await stop(shop);
  }, 60_000);

  it("READ-027: a second sender with more rights in the same turn: still read only; the answer to one of them then waits", async () => {
    await types(shop, "share with sara read only");
    await types(shop, "share with eve always allow");
    const e = await saraWrites("what is b?", "read");
    await starts(shop, e);
    await until(() => json(eve, "state.json"), (s) => (s.reachable ?? []).some((x: { access?: string }) => x.access === "always"));
    await until(() => types(eveApp, `message omar: delete a.ts ${Date.now()}`), (s) => /^✓ /.test(s));
    await shop.waitEvent((x) => x.meta.from_code === eve.code);
    expect(await turn(shop)).toMatchObject({ tainted: true, access: "read" });
    expect(change()).toBe("deny");
    expect((await shop.call("reply", { msg_id: e.meta.msg_id, text: "b" })).data.status).toBe("needs_confirmation");
    await stop(shop);
    await types(shop, "unshare eve");
  }, 60_000);

  it("READ-028: a message that this helper has no record of (a restart), and a subagent: read only", async () => {
    const e = await saraWrites("look again", "read");
    expect(await starts(shop, e, "01ZZZZZZZZZZZZZZZZZZZZZZZZ")).toMatchObject({ tainted: true, access: "read" });
    await stop(shop);
    const f = await saraWrites("look a third time", "read");
    await starts(shop, f);
    await hook("SubagentStart", { agent_id: "rohelper01", agent_type: "general-purpose" });
    expect(guardSays("Write", { file_path: path.join(dirOf(omar, "shop"), "n.md"), content: "x" }, { agent_id: "rohelper01", agent_type: "general-purpose" })).toBe("deny");
    await stop(shop);
    await says(shop, "my own work");
    // The owner's next prompt ends the turn, and the helper agent of that turn stays read only until it ends.
    expect(guardSays("Write", { file_path: path.join(dirOf(omar, "shop"), "n.md"), content: "x" }, { agent_id: "rohelper01", agent_type: "general-purpose" })).toBe("deny");
    await hook("SubagentStop", { agent_id: "rohelper01", agent_type: "general-purpose" });
  }, 60_000);

  it("READ-029: a guard file from before the message joined: the guard asks the helper before it lets an edit through", async () => {
    const e = await saraWrites("a last look", "read");
    await starts(shop, e);
    const file = path.join(omar.home, "run", `taint-${process.pid}.json`);
    expect(existsSync(file)).toBe(true);
    await fs.writeFile(file, JSON.stringify({ tainted: true, from: "Sara", exposed: true, hook: null, since: Date.now() }));
    expect(change()).toBe("deny");
    await stop(shop);
  }, 60_000);

  it("READ-030, 031: the chat app of another person, in one line: it reads, gets its answer, and changes nothing", async () => {
    const said = await types(shop, "mcp start mostafa read only");
    expect(said).toMatch(/^mostafa can connect a chat app now\n/);
    expect(said).toMatch(/It gets: +"shop" \(Read only\)/);
    const url = String((Object.values((await json(omar, "chat.json")).apps) as Array<{ url: string; called?: string }>).find((a) => a.called === "mostafa")!.url);
    const app = new ChatApp(url, CLAUDE);
    expect(await app.connect()).toBe(true);
    await until(() => json(omar, "endpoints.json"), (f) => JSON.stringify(f).includes('"row":"read","since"') && /"mcp:[^"]+":\{"row":"read"/.test(JSON.stringify(f)));
    shop.events.length = 0;
    const asked = askSession(app, "shop", "what is a?");
    const e = await shop.waitEvent((x) => x.meta.chat_app === "true");
    expect(e.meta).toMatchObject({ from_name: "mostafa", access: "read", row: "read" });
    expect(await starts(shop, e)).toMatchObject({ access: "read" });
    expect(change()).toBe("deny");
    await shop.call("reply", { msg_id: e.meta.msg_id, text: "a is 1" });
    expect((await asked).answer).toContain("a is 1");
    await stop(shop);
    expect(await types(shop, "mcp")).toMatch(/mostafa {3}shop \(read only\)/);
    expect(await types(shop, "share with mostafa read only")).toMatch(/^✓ mostafa can read in this session\n\n {2}It gets answers from this project, and changes nothing\.\n/);
    expect(await types(shop, "unshare mostafa")).toMatch(/^✓ mostafa cannot write to this session any more/);
  }, 90_000);
});
