// The webhook's screens, as a first-time user reads them: every line goes through the real prompt hook
// (plugin/hooks/signal.mjs, as Claude Code starts it), and the test compares the exact text that the person sees.
import { execFileSync, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
let relay: LocalRelay;
let home: string;
/** The project folder of the session; `cwd`: where the person stands (a subfolder can be). */
let dir: string;
let p: Peer;

/** The line through the hook, as Claude Code runs it: the text for the person, or null when the line goes to the model. */
async function typed(prompt: string, cwd = dir): Promise<string | null> {
  const raw = await hookOut(prompt, cwd);
  if (!raw.trim()) return null;
  const o = JSON.parse(raw) as { stopReason?: string; systemMessage?: string; reason?: string };
  return (o.stopReason ?? o.reason ?? o.systemMessage ?? "").replace(/(?:\n\/?peer(?:link)?: [^\n]*)+$/, "");
}
/** Everything that the hook prints for the line. */
async function hookOut(prompt: string, cwd = dir): Promise<string> {
  await p.signal({ event: "Stop" });
  return new Promise<string>((res) => {
    const env: Record<string, string | undefined> = { ...process.env, PEERLINK_HOME: p.home, PEERLINK_TEST_CLAUDE_ARGS: "", CLAUDE_PID: String(process.pid) };
    const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "UserPromptSubmit"], { env, cwd, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stdin.end(JSON.stringify({ session_id: "s", hook_event_name: "UserPromptSubmit", prompt, peerlink_root: "/peer" }));
    child.on("exit", () => res(out));
  });
}
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
const stop = async (name: string) => expect(await typed(`/peer webhook stop ${name}`)).toMatch(new RegExp(`^✓ The webhook ${name} is off`));

beforeAll(async () => {
  relay = await startRelay();
  home = await newHome("webhook-screens");
  initIdentity(home, relay.url, "Omar");
  dir = path.join(`${home}-projects`, "shop");
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir }, { cwd: dir });
}, 60_000);

afterAll(async () => {
  await p?.close();
  await relay?.dispose();
  await fs.rm(home, { recursive: true, force: true });
  await fs.rm(`${home}-projects`, { recursive: true, force: true });
});

describe("GitHub Actions: the repository", () => {
  it("a folder with no repository: a question, never a failure, and its last line is the same line with the value to add", async () => {
    expect(await typed("/peer webhook start github-actions")).toBe(
      "Which GitHub repository sends the events?\n\n  This folder has no GitHub remote. Type the repository as owner/name.\n  To give it: /peer webhook start github-actions <owner>/<name>",
    );
    // Words that name no repository: the same question, with what was wrong.
    expect(await typed("/peer webhook start github-actions my shop")).toBe(
      'Which GitHub repository sends the events?\n\n  "my shop" is not a repository. Type it as owner/name, for example acme/shop.\n  To give it: /peer webhook start github-actions <owner>/<name>',
    );
  });

  it("the repository typed as owner/name or as its address at GitHub", async () => {
    expect(await typed("/peer webhook start github-actions acme/shop")).toMatch(/^✓ Webhook github-actions is ready\n\n {2}Only runs of acme\/shop come in\./);
    await stop("github-actions");
    expect(await typed("/peer webhook start github-actions https://github.com/acme/shop.git")).toMatch(/^✓ Webhook github-actions is ready\n\n {2}Only runs of acme\/shop come in\./);
    await stop("github-actions");
  });

  it("the remote of the folder: https or ssh, any remote name, also from a subfolder; several remotes are rows", async () => {
    git("init", "-q");
    git("remote", "add", "upstream", "git@github.com:acme/shop.git");
    // (A subfolder: git looks in the folders above.)
    expect(await typed("/peer webhook start github-actions", path.join(dir, "src"))).toMatch(/^✓ Webhook github-actions is ready\n\n {2}Only runs of acme\/shop come in\./);
    await stop("github-actions");
    git("remote", "add", "origin", "https://github.com/omar/shop");
    git("remote", "add", "gitlab", "https://gitlab.com/omar/shop.git");
    expect(await typed("/peer webhook start github-actions")).toBe(
      "Which GitHub repository sends the events?\n\n    1  omar/shop   remote origin\n    2  acme/shop   remote upstream\n\n  Type the number: /peer 1",
    );
    expect(await typed("/peer 2")).toMatch(/^✓ Webhook github-actions is ready\n\n {2}Only runs of acme\/shop come in\./);
    await stop("github-actions");
    await fs.rm(path.join(dir, ".git"), { recursive: true, force: true });
  });
});

describe("a signing secret in a typed line", () => {
  it("the line is blocked, not only stopped: it never stays in the conversation, so the model never reads the secret", async () => {
    for (const [service, secret] of [["stripe", "whsec_abcdefghijklmnopqrstuvwxyz012345"], ["slack", "0123456789abcdef0123456789abcdef"], ["linear", "lin_wh_0123456789abcdef0123456789"]] as const) {
      const o = JSON.parse(await hookOut(`/peer webhook start ${service} ${secret}`)) as Record<string, unknown>;
      expect([service, o.decision, o.continue, o.stopReason], service).toEqual([service, "block", undefined, undefined]);
      expect(String(o.reason)).toMatch(new RegExp(`^✓ Webhook ${service} is ready`));
      await stop(service);
    }
  });
});
