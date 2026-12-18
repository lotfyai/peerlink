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
/** The agent's confirm_send after the person's yes: the text that the model reads. */
const confirm = async (id: string): Promise<string> => ((await p.client.callTool({ name: "confirm_send", arguments: { confirm_id: id } })) as { content: Array<{ text: string }> }).content.map((c) => c.text).join("\n");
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
    // "webhook stop" with one webhook: the first row keeps it (SEL-037), the second one stops it.
    expect(await typed("/peer webhook stop")).toBe('Stop the webhook "github-actions"? Its URL then never works again.\n\n    1  Not now: keep it\n    2  Stop github-actions\n\n  Type its number: /peer 2');
    expect(await typed("/peer 2")).toMatch(/^✓ The webhook github-actions is off/);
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
      "Which GitHub repository sends the events?\n\n    1  Not now\n    2  omar/shop   remote origin\n    3  acme/shop   remote upstream\n\n  Type its number: /peer 2",
    );
    expect(await typed("/peer 3")).toMatch(/^✓ Webhook github-actions is ready\n\n {2}Only runs of acme\/shop come in\./);
    await stop("github-actions");
    await fs.rm(path.join(dir, ".git"), { recursive: true, force: true });
  });
});

describe("a signing secret in a typed line", () => {
  it("the line is blocked, not only stopped: it never stays in the conversation, so the model never reads the secret", async () => {
    for (const [service, secret] of [["stripe", "whsec_" + "abcdefghijklmnopqrstuvwxyz012345"], ["slack", "0123456789abcdef0123456789abcdef"], ["linear", "lin_wh_0123456789abcdef0123456789"]] as const) {
      const o = JSON.parse(await hookOut(`/peer webhook start ${service} ${secret}`)) as Record<string, unknown>;
      expect([service, o.decision, o.continue, o.stopReason], service).toEqual([service, "block", undefined, undefined]);
      expect(String(o.reason)).toMatch(new RegExp(`^✓ Webhook ${service} is ready`));
      await stop(service);
    }
  });
});

describe("the URL and the secret show only to the person", () => {
  it("the agent's own call makes the webhook, and hears neither its URL nor its secret: only the line the person types", async () => {
    // (The agent's call asks the person first; their yes makes it.)
    const asked = await p.callInTurn("webhook start github");
    expect(asked.data.status).toBe("needs_confirmation");
    await p.userSays();
    const said = await confirm(asked.data.confirm_id);
    expect(String(JSON.parse(said).say)).toMatch(/^✓ Webhook github is ready\n\n {2}Its URL and secret show only to the user, never to an agent\.\n {2}To see them, the user types: (?:peerlink|\/peer) webhook github$/);
    expect(said).not.toMatch(/\/h\/|[0-9a-f]{64}/);
    for (const args of ["webhook github", "webhook rotate github"]) expect((await p.callInTurn(args)).text, args).not.toMatch(/\/h\/|[0-9a-f]{64}/);
    // The tools: create_hook, list_hooks and rotate_hook never hold a URL, a secret or the steps with them.
    const other = await p.callInTurn("webhook start other");
    await p.userSays();
    expect(await confirm(other.data.confirm_id)).not.toMatch(/\/h\/|[0-9a-f]{64}/);
    const list = await p.call("list_hooks", {});
    expect(list.text).not.toMatch(/\/h\/|[0-9a-f]{64}/);
    expect(list.text).toMatch(/shown only to the user\. To see them, the user types: (?:peerlink|\/peer) webhook github"/);
    // The person sees the URL, the secret and the steps with their own line.
    const shown = (await typed("/peer webhook github"))!;
    expect(shown).toMatch(/^Webhook github\n\n {2}An event wakes this session[\s\S]*\n {7}Payload URL: {3}http:\/\/127\.0\.0\.1:\d+\/h\/\S+\n {7}Content type: {2}application\/json\n {7}Secret: {8}[0-9a-f]{64}\n/);
    await stop("github");
    await stop("events");
  });
});

describe("the screens of each service", () => {
  it("each line is at most 80 columns, except a line to copy (a command, the workflow step)", async () => {
    const screens = [
      await typed("/peer webhook start github"),
      await typed("/peer webhook start stripe"),
      await typed("/peer webhook start stripe whsec_" + "abcdefghijklmnopqrstuvwxyz012345"),
      await typed("/peer webhook start gitlab"),
      await typed("/peer webhook start slack"),
      await typed("/peer webhook start slack 0123456789abcdef0123456789abcdef"),
      await typed("/peer webhook start linear"),
      await typed("/peer webhook start linear lin_wh_0123456789abcdef0123456789"),
      await typed("/peer webhook start github-actions acme/shop"),
      await typed("/peer webhook start other"),
      await typed("/peer webhook"),
    ];
    for (const s of screens) for (const l of s!.split("\n")) if (!/^ {5}|https?:\/\//.test(l)) expect(l.length, l).toBeLessThanOrEqual(80);
    for (const n of ["github", "stripe", "slack", "linear", "github-actions", "events"]) await stop(n);
  });

  it("GitHub: the steps in GitHub's own words, each value on its own line, and the test", async () => {
    const s = (await typed("/peer webhook start github"))!;
    expect(s.replace(/\/h\/\S+/, "/h/X").replace(/[0-9a-f]{64}/, "S").replace(/:\d+\//, ":1/")).toBe(
      [
        "✓ Webhook github is ready",
        "",
        "  An event wakes this session, and the agent tells you what happened.",
        "",
        "  Do this at GitHub:",
        "  1. In the repository, open Settings > Webhooks, and select Add webhook.",
        "  2. Fill in:",
        "       Payload URL:   http://127.0.0.1:1/h/X",
        "       Content type:  application/json",
        "       Secret:        S",
        '  3. At "Which events would you like to trigger this webhook?", select',
        "     Let me select individual events. Tick Workflow runs, and no other.",
        "  4. Select Add webhook.",
        "",
        "  To test it: GitHub sends a test event (ping) at once. Then /peer webhook",
        "  says: last event just now. Only a run that fails wakes this session.",
        "",
        "  In a turn that an event starts, the agent cannot run shell commands by",
        "  itself.",
        "  A closed session gets nothing. GitHub does not send an event again by",
        '  itself: open the session, then press "Redeliver" at GitHub (possible for 3',
        "  days).",
        "  To see if an event came: /peer webhook",
      ].join("\n"),
    );
    // GitHub's ping: the webhook's state says that it came.
    expect(await typed("/peer webhook")).toMatch(/\n {4}github +○ waits for its first event/);
    await stop("github");
  });

  it("Stripe, Slack, Linear and GitLab make the secret: a question that says where it is, and ends with the line to complete", async () => {
    expect(await typed("/peer webhook start stripe")).toBe(
      [
        "What is the signing secret of your Stripe webhook?",
        "",
        "  Stripe makes the secret. Get it like this:",
        "  1. In Stripe, open Workbench > Webhooks (dashboard.stripe.com/webhooks).",
        "  2. Select Create an event destination. Choose the events, then Webhook",
        "     endpoint. As Endpoint URL, type any https URL for now.",
        "  3. On the page of the new destination, select Reveal secret, and copy it. It",
        "     starts with whsec_.",
        "  To give it: /peer webhook start stripe <the secret>",
      ].join("\n"),
    );
    expect(await typed("/peer webhook start gitlab")).toMatch(/^What is the signing token of your GitLab webhook\?\n[\s\S]*Generate signing token[\s\S]*\n {2}To give it: \/peer webhook start gitlab <the token>$/);
    expect(await typed("/peer webhook start slack")).toMatch(/^What is the signing secret of your Slack app\?\n[\s\S]*Basic Information\. At App Credentials, show the Signing Secret[\s\S]*\n {2}To give it: \/peer webhook start slack <the secret>$/);
    expect(await typed("/peer webhook start linear")).toMatch(/^What is the signing secret of your Linear webhook\?\n[\s\S]*Settings > API, and select New webhook[\s\S]*\n {2}To give it: \/peer webhook start linear <the secret>$/);
  });

  it("a script: the test lines send a real event, the answer is the one the screen names, and the session gets it", async () => {
    const s = (await typed("/peer webhook start other"))!;
    const lines = s.split("\n");
    const at = lines.findIndex((l) => l.startsWith("  To test it:"));
    expect(lines.slice(at, at + 2).join(" ")).toContain('The answer is {"ok":true}');
    const test = lines.slice(at + 2, at + 8).map((l) => l.slice(5)).join("\n");
    const out = execFileSync("/bin/sh", ["-c", test], { encoding: "utf8" });
    expect(out.trim()).toBe('{"ok":true}');
    await p.waitEvent((e) => e.meta.kind === "hook" && e.meta.hook_name === "events");
    expect(await typed("/peer webhook")).toMatch(/\n {4}events +last event just now/);
    await stop("events");
  });

  it("rotate with no name: rows; rotate and stop say what to change at the service", async () => {
    await typed("/peer webhook start github");
    await typed("/peer webhook start stripe whsec_" + "abcdefghijklmnopqrstuvwxyz012345");
    expect(await typed("/peer webhook rotate")).toBe("Give which webhook a new URL? The old URL works for 24 more hours.\n\n    1  Not now\n    2  github\n    3  stripe\n\n  Type its number: /peer 2");
    expect(await typed("/peer 2")).toMatch(/^✓ New URL for github\n\n {2}URL: {3}http\S+\n\n {2}Put it at GitHub: in the repository, Settings > Webhooks, the webhook >\n {2}Payload URL\. Then Update webhook\.\n {2}The old URL works for 24 more hours\.$/);
    expect(await typed("/peer webhook stop github")).toBe("✓ The webhook github is off\n\n  Its URL does not work any more.\n  Delete it at GitHub too: in the repository, Settings > Webhooks, then Delete.");
    expect(await typed("/peer webhook stop stripe")).toBe("✓ The webhook stripe is off\n\n  Its URL does not work any more.\n  Delete it at Stripe too: Workbench > Webhooks, the destination, then Delete.");
  });

  it("a name that exists: not made, and the line that shows it", async () => {
    await typed("/peer webhook start deploy");
    expect(await typed("/peer webhook start deploy")).toBe('✗ Not made\n\n  You have a webhook "deploy" already.\n  To see its URL and steps: /peer webhook deploy');
    await stop("deploy");
  });
});
