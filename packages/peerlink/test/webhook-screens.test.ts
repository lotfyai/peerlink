// The webhook's screens, as a first-time user reads them: every line goes through the real prompt hook
// (plugin/hooks/signal.mjs, as Claude Code starts it), and the test compares the exact text that the person sees.
import { execFileSync, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { secretLine } from "../../../plugin/hooks/root.mjs";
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
      'Which GitHub repository sends the events?\n\n  "my shop" is not owner/name, for example acme/shop.\n  To give it: /peer webhook start github-actions <owner>/<name>',
    );
  });

  it("the repository typed as owner/name or as its address at GitHub", async () => {
    expect(await typed("/peer webhook start github-actions acme/shop")).toMatch(/^✓ Webhook github-actions is ready\n\n {2}Only runs of: +acme\/shop\n/);
    // "webhook stop" with one webhook: the first row keeps it (SEL-037), the second one stops it.
    expect(await typed("/peer webhook stop")).toBe('Stop the webhook "github-actions"?\n\n    1  Not now: keep it\n    2  Stop github-actions\n\n  Type its number: /peer 2');
    expect(await typed("/peer 2")).toMatch(/^✓ The webhook github-actions is off/);
    expect(await typed("/peer webhook start github-actions https://github.com/acme/shop.git")).toMatch(/^✓ Webhook github-actions is ready\n\n {2}Only runs of: +acme\/shop\n/);
    await stop("github-actions");
  });

  it("the remote of the folder: https or ssh, any remote name, also from a subfolder; several remotes are rows", async () => {
    git("init", "-q");
    git("remote", "add", "upstream", "git@github.com:acme/shop.git");
    // (A subfolder: git looks in the folders above.)
    expect(await typed("/peer webhook start github-actions", path.join(dir, "src"))).toMatch(/^✓ Webhook github-actions is ready\n\n {2}Only runs of: +acme\/shop\n/);
    await stop("github-actions");
    git("remote", "add", "origin", "https://github.com/omar/shop");
    git("remote", "add", "gitlab", "https://gitlab.com/omar/shop.git");
    expect(await typed("/peer webhook start github-actions")).toBe(
      "Which GitHub repository sends the events?\n\n    1  Not now\n    2  omar/shop   remote origin\n    3  acme/shop   remote upstream\n\n  Type its number: /peer 2",
    );
    expect(await typed("/peer 3")).toMatch(/^✓ Webhook github-actions is ready\n\n {2}Only runs of: +acme\/shop\n/);
    await stop("github-actions");
    await fs.rm(path.join(dir, ".git"), { recursive: true, force: true });
  });
});

describe("a signing secret in a typed line", () => {
  it("the line is blocked, not only stopped: it never stays in the conversation, so the model never reads the secret", async () => {
    for (const [service, secret] of [["stripe", "whsec_" + "abcdefghijklmnopqrstuvwxyz012345"], ["slack", "0123456789abcdef0123456789abcdef"], ["linear", "lin_wh_0123456789abcdef0123456789"], ["sentry", "5e".repeat(32)]] as const) {
      const o = JSON.parse(await hookOut(`/peer webhook start ${service} ${secret}`)) as Record<string, unknown>;
      expect([service, o.decision, o.continue, o.stopReason], service).toEqual([service, "block", undefined, undefined]);
      expect(String(o.reason)).toMatch(new RegExp(`^✓ Webhook ${service} is ready`));
      await stop(service);
    }
  });
});

it("secretLine: each service's own form, only while its webhook waits, and the name when one waits", () => {
  const now = Date.now();
  const mark = (...waits: Array<[string, string]>) => JSON.stringify({ until: now + 1000, waits: waits.map(([service, name]) => ({ service, name })) });
  const forms = { stripe: "whsec_abcdefghijklmnopqrstuvwxyz012345", gitlab: `whsec_${Buffer.from("a-gitlab-signing-key-0123456789").toString("base64")}`, slack: "0123456789abcdef0123456789abcdef", linear: "lin_wh_0123456789abcdef0123456789", sentry: "5e".repeat(32) };
  for (const [service, key] of Object.entries(forms)) {
    expect(secretLine(` ${key}\n`, mark([service, "a"]), now), service).toBe(`webhook start ${service} a ${key}`);
    expect(secretLine(key, mark([service, "a"], [service, "b"]), now), service).toBe(`webhook start ${service} ${key}`);
    expect(secretLine(`it is ${key}`, mark([service, "a"]), now), service).toBeNull();
    expect(secretLine(key, mark([service, "a"]), now + 2000), service).toBeNull();
    expect(secretLine(key, mark(), now), service).toBeNull();
  }
  expect(secretLine(forms.slack, mark(["sentry", "a"]), now)).toBeNull();
  for (const broken of [null, "", "x", "{}", "[]", '{"until":9e15,"waits":[{}]}', '{"until":9e15,"waits":[{"service":"constructor","name":"a"}]}', '{"until":9e15,"waits":[{"service":"sentry","name":"a; b"}]}']) expect(secretLine(forms.sentry, broken, now), String(broken)).toBeNull();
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
    expect(shown).toMatch(/^Webhook github\n\n {2}At GitHub: +repository > Settings > Webhooks > Add webhook\n {2}Payload URL: +http:\/\/127\.0\.0\.1:\d+\/h\/\S+\n {2}Content type: +application\/json\n {2}Secret: +[0-9a-f]{64}\n/);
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
      await typed("/peer webhook"),
      await typed("/peer webhook start gitlab"),
      await typed("/peer webhook start slack"),
      await typed("/peer webhook start slack 0123456789abcdef0123456789abcdef"),
      await typed("/peer webhook start linear"),
      await typed("/peer webhook start linear lin_wh_0123456789abcdef0123456789"),
      await typed("/peer webhook start sentry"),
      await typed("/peer webhook start sentry sntryi_0123456789abcdef"),
      await typed(`/peer webhook start sentry ${"5e".repeat(32)}`),
      await typed("/peer webhook rotate sentry"),
      await typed("/peer webhook start github-actions acme/shop"),
      await typed("/peer webhook start other"),
      await typed("/peer webhook"),
    ];
    for (const s of screens) for (const l of s!.split("\n")) if (!/^ {5}|https?:\/\/|[0-9a-f]{40,}/.test(l)) expect(l.length, l).toBeLessThanOrEqual(80);
    for (const n of ["github", "stripe", "gitlab", "slack", "linear", "sentry", "github-actions", "events"]) await stop(n);
  });

  it("GitHub: the steps in GitHub's own words, each value on its own line, and the test", async () => {
    const s = (await typed("/peer webhook start github"))!;
    expect(s.replace(/\/h\/\S+/, "/h/X").replace(/[0-9a-f]{64}/, "S").replace(/:\d+\//, ":1/")).toBe(
      [
        "✓ Webhook github is ready",
        "",
        "  At GitHub:      repository > Settings > Webhooks > Add webhook",
        "  Payload URL:    http://127.0.0.1:1/h/X",
        "  Content type:   application/json",
        "  Secret:         S",
        "  Events:         Let me select individual events > Workflow runs",
        "  Wakes it:       only a run that fails",
        "  Test:           GitHub sends a test event (ping) at once",
        "",
        "  Keep the URL and the secret private: with both, anyone can send events.",
        "  To see if an event came: /peer webhook",
      ].join("\n"),
    );
    // GitHub's ping: the webhook's state says that it came.
    expect(await typed("/peer webhook")).toMatch(/\n {4}github +○ waits for its first event/);
    await stop("github");
  });

  /** A screen with its URL as X. */
  const plain = (t: string | null) => String(t).replace(/http:\S+\/h\/\S+/g, "X");

  it("Stripe, Slack, Linear and GitLab make the secret, and want the URL first: the URL, the steps, and the line for the secret", async () => {
    expect(plain(await typed("/peer webhook start stripe"))).toBe(
      [
        "✓ Webhook stripe has a URL now",
        "",
        "  URL:   X",
        "",
        "  1  In Stripe, open Workbench > Webhooks (dashboard.stripe.com/webhooks).",
        "  2  Create an event destination: the events, then Webhook endpoint.",
        "  3  Put the URL into Endpoint URL, and save it.",
        "  4  Open the new destination. Select Reveal secret, and copy it (whsec_...).",
        "  To finish: /peer webhook start stripe <the secret>",
      ].join("\n"),
    );
    for (const [service, word, step] of [["gitlab", "token", "Select Generate signing token, and copy it"], ["slack", "secret", "copy the Signing Secret"], ["linear", "secret", "Copy the signing secret of the webhook"]] as const) {
      const s = plain(await typed(`/peer webhook start ${service}`));
      expect(s, service).toMatch(new RegExp(`^✓ Webhook ${service} has a URL now\\n\\n {2}URL: +X\\n`));
      expect(s.replace(/\s+/g, " "), service).toContain(step);
      expect(s.endsWith(`  To finish: /peer webhook start ${service} <the ${word}>`), s).toBe(true);
    }
    for (const n of ["stripe", "gitlab", "slack", "linear"]) await stop(n);
  });

  it("the owner's case (2026-12-25, 'where is webhook url?'): Sentry gets the URL first, then the secret goes into the same webhook", async () => {
    const urlOf = (t: string | null) => /http:\S+\/h\/\S+/.exec(String(t))?.[0];
    const first = await typed("/peer webhook start sentry");
    const url = urlOf(first)!;
    const steps = [
      "  URL:   X",
      "",
      "  1  In Sentry, open Settings > Custom Integrations > Create New Integration.",
      "  2  Select Internal Integration, and type a name.",
      "  3  Put the URL into Webhook URL.",
      "  4  Set Issue & Event to Read. Select Issues > Created. Save it.",
      "  5  Copy the Client Secret at once: Sentry hides it after 5 minutes.",
      "  To finish: /peer webhook start sentry <the secret>",
    ];
    expect(plain(first)).toBe(["✓ Webhook sentry has a URL now", "", ...steps].join("\n"));
    // Each way back shows the same webhook, and makes no second one.
    for (const line of ["/peer webhook start sentry", "/peer webhook sentry"]) {
      const again = await typed(line);
      expect([line, plain(again), urlOf(again)]).toEqual([line, ["Webhook sentry waits for its secret", "", ...steps].join("\n"), url]);
    }
    expect(await typed("/peer webhook")).toMatch(/\n {4}sentry +○ waits for its secret\n\n {2}To finish sentry: \/peer webhook sentry$/);
    expect(await typed("/peer webhook test sentry")).toBe("✗ No test event sent\n\n  The webhook sentry waits for its secret.\n  To finish it: /peer webhook sentry");
    // An event before the secret: nothing can check it, so nothing reaches the agent, and the sender's network is not paused.
    const send = () => fetch(url, { method: "POST", headers: { "sentry-hook-resource": "issue", "sentry-hook-signature": "ab".repeat(32) }, body: '{"action":"created"}' });
    for (let i = 0; i < 3; i++) {
      const r = await send();
      expect([r.status, ((await r.json()) as { message: string }).message]).toEqual([400, "this webhook waits for its signing secret. Nothing was delivered"]);
    }
    expect(await typed("/peer webhook start sentry sntryi_0123456789abcdef0123456789")).toBe("✗ This is not a Sentry secret\n\n  Copy the Client Secret (64 letters and digits), not the token.\n  To give it: /peer webhook start sentry <the secret>");
    const line = await hookOut(`/peer webhook start sentry ${"5e".repeat(32)}`);
    expect(JSON.parse(line)).toMatchObject({ decision: "block" });
    expect(String(JSON.parse(line).reason)).toMatch(/^✓ Webhook sentry is ready\n\n {2}The next event from Sentry wakes this session\.\n {2}To test it: \/peer webhook test sentry/);
    expect((await send()).status).toBe(401);
    // The same URL, and it works now.
    const s = String(await typed("/peer webhook sentry"));
    expect(urlOf(s)).toBe(url);
    expect(s).toMatch(/^Webhook sentry\n\n {2}At Sentry: +Settings > Custom Integrations > your integration\n {2}Webhook URL: +http\S+\n {2}Webhooks: +Issues > Created, or the boxes you want\n/);
    expect(s).not.toContain("5e5e");
    await stop("sentry");
  });

  it("a secret pasted alone, while its webhook waits: it goes to that webhook, and never to the model; any other text goes to the agent", async () => {
    const key = "7f".repeat(32);
    expect(await typed(key)).toBeNull();
    await typed("/peer webhook start sentry web");
    const marker = await fs.readFile(path.join(home, "run", "secret-open"), "utf8");
    expect(JSON.parse(marker).waits).toEqual([{ service: "sentry", name: "web" }]);
    for (const other of ["7f".repeat(16), `why is ${key} in the log?`, "fix the tests"]) expect(await typed(other), other).toBeNull();
    // (A paste, as Claude Code marks it.)
    const o = JSON.parse(await hookOut(`<pasted_content id="0020">\n${key}\n</pasted_content id="0020">`)) as Record<string, unknown>;
    expect([o.decision, o.continue]).toEqual(["block", undefined]);
    expect(String(o.reason)).toMatch(/^✓ Webhook web is ready\n/);
    expect(JSON.stringify(o)).not.toContain(key);
    // Nothing waits any more: the marker is gone, and such a text is a prompt like any other.
    await expect(fs.stat(path.join(home, "run", "secret-open"))).rejects.toThrow();
    expect(await typed(key)).toBeNull();
    await stop("web");
  });

  it("Slack asks for its word before it has given the secret: the word goes back, and nothing else", async () => {
    const url = /http:\S+\/h\/\S+/.exec(String(await typed("/peer webhook start slack")))![0];
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "url_verification", token: "t", challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P" }) });
    expect([r.status, await r.text()]).toEqual([200, expect.stringContaining("3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P")]);
    expect((await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: '{"type":"event_callback"}' })).status).toBe(400);
    await stop("slack");
  });

  it("two webhooks of one service wait: the secret needs the name; a new secret later keeps the URL", async () => {
    const secret = (x: string) => x.repeat(32);
    const web = String(await typed("/peer webhook start sentry web")), api = String(await typed("/peer webhook start sentry api"));
    expect(web).toMatch(/\n {2}To finish: \/peer webhook start sentry web <the secret>$/);
    expect(await typed(`/peer webhook start sentry ${secret("1a")}`)).toBe("✗ Which webhook gets this secret?\n\n  These wait for one: api, web.\n  To give it: /peer webhook start sentry <name> <the secret>");
    expect(await typed(`/peer webhook start sentry web ${secret("1a")}`)).toMatch(/^✓ Webhook web is ready\n/);
    // One is left: no name is needed.
    expect(await typed(`/peer webhook start sentry ${secret("2b")}`)).toMatch(/^✓ Webhook api is ready\n/);
    // "Rotate client secret" at Sentry: the new one goes into the webhook that works already.
    expect(await typed(`/peer webhook start sentry web ${secret("3c")}`)).toBe("✓ Webhook web has the new secret\n\n  Its URL is the same.\n  To test it: /peer webhook test web");
    expect(String(await typed("/peer webhook web"))).toContain(/http:\S+\/h\/\S+/.exec(web)![0]);
    expect(String(await typed("/peer webhook api"))).toContain(/http:\S+\/h\/\S+/.exec(api)![0]);
    expect(await typed("/peer webhook test web")).toMatch(/^✓ Test event sent to web: issue\.created\n/);
    await p.waitEvent((x) => x.meta.kind === "hook" && x.meta.hook_name === "web");
    // An agent's own call never changes the secret of a webhook that works.
    const asked = await p.callInTurn(`webhook start sentry web ${secret("4d")}`);
    await p.userSays();
    if (asked.data.confirm_id) await confirm(asked.data.confirm_id);
    expect(JSON.parse(await fs.readFile(path.join(home, "hooks.json"), "utf8")).hooks.web.signing_secret).toBe(secret("3c"));
    for (const n of ["web", "api"]) await stop(n);
  });

  it("an agent makes the webhook with the person's instruction, and the person gives the secret: the agent never has it", async () => {
    const asked = await p.callInTurn("webhook start sentry errors");
    await p.userSays();
    const said = await confirm(asked.data.confirm_id);
    expect(String(JSON.parse(said).say)).toMatch(/^✓ Webhook errors has a URL now\n\n {2}Its URL and secret show only to the user, never to an agent\.\n {2}To see them, the user types: (?:peerlink|\/peer) webhook errors$/);
    expect(said).not.toMatch(/\/h\//);
    expect(await typed("/peer webhook errors")).toMatch(/^Webhook errors waits for its secret\n[\s\S]*\n {2}To finish: \/peer webhook start sentry errors <the secret>$/);
    await stop("errors");
  });

  it("Sentry with its secret in the first line: ready at once, with what to select and a real event", async () => {
    const s = (await typed(`/peer webhook start sentry errors ${"5e".repeat(32)}`))!;
    expect(s).toMatch(/^✓ Webhook errors is ready\n\n {2}At Sentry: +Settings > Custom Integrations > your integration\n {2}Webhook URL: +http\S+\n {2}Webhooks: +Issues > Created, or the boxes you want\n {2}Test: +make a new error in your app\n\n/);
    // The person has the secret at Sentry: the screen does not show it again.
    expect(s).not.toContain("5e5e");
    expect(await typed("/peer webhook test errors")).toMatch(/^✓ Test event sent to errors: issue\.created\n/);
    const e = await p.waitEvent((x) => x.meta.kind === "hook" && x.meta.hook_name === "errors");
    expect(e.content).toContain('"issue": "SHOP-42"');
    expect(await typed("/peer webhook stop errors")).toBe("✓ The webhook errors is off\n\n  Delete it at Sentry too: Settings > Custom Integrations.");
  });

  it("a script: the test lines send a real event, the answer is the one the screen names, and the session gets it", async () => {
    const s = (await typed("/peer webhook start other"))!;
    const lines = s.split("\n");
    const at = lines.findIndex((l) => l.startsWith("  Test:"));
    expect(lines[at]).toContain('The answer is {"ok":true}');
    const test = lines.slice(at + 1, at + 7).map((l) => l.slice(5)).join("\n");
    const out = execFileSync("/bin/sh", ["-c", test], { encoding: "utf8" });
    expect(out.trim()).toBe('{"ok":true}');
    await p.waitEvent((e) => e.meta.kind === "hook" && e.meta.hook_name === "events");
    expect(await typed("/peer webhook")).toMatch(/\n {4}events +last event just now/);
    await stop("events");
  });

  it("rotate with no name: rows; rotate and stop say what to change at the service", async () => {
    await typed("/peer webhook start github");
    await typed("/peer webhook start stripe whsec_" + "abcdefghijklmnopqrstuvwxyz012345");
    expect(await typed("/peer webhook rotate")).toBe("Give which webhook a new URL?\n\n    1  Not now\n    2  github\n    3  stripe\n\n  Type its number: /peer 2");
    expect(await typed("/peer 2")).toMatch(/^✓ New URL for github\n\n {2}URL: +http\S+\n {2}Put it at GitHub: {3}Settings > Webhooks > the webhook > Payload URL\n {2}Old URL: +works for 24 more hours$/);
    expect(await typed("/peer webhook stop github")).toBe("✓ The webhook github is off\n\n  Delete it at GitHub too: Settings > Webhooks, then Delete.");
    expect(await typed("/peer webhook stop stripe")).toBe("✓ The webhook stripe is off\n\n  Delete it at Stripe too: Workbench > Webhooks, the destination, then Delete.");
  });

  it("the owner's case: each webhook takes a name at the start, also with a secret or a repository, in any order", async () => {
    const rows = async () => [...String(await typed("/peer webhook")).matchAll(/^ {4}(\S+) +(?:○|last)/gm)].map((m) => m[1]);
    const secret = "whsec_abcdefghijklmnopqrstuvwxyz012345";
    expect(await typed("/peer webhook start github muse")).toMatch(/^✓ Webhook muse is ready\n\n {2}At GitHub: /);
    expect(await typed("/peer webhook start gitlab-server lab")).toMatch(/^✓ Webhook lab is ready\n[\s\S]*Secret token: +[0-9a-f]{64}/);
    expect(await typed(`/peer webhook start stripe shop-pay ${secret}`)).toMatch(/^✓ Webhook shop-pay is ready\n/);
    expect(await typed(`/peer webhook start stripe ${secret} second`)).toMatch(/^✓ Webhook second is ready\n/);
    expect(await typed("/peer webhook start slack team 0123456789abcdef0123456789abcdef")).toMatch(/^✓ Webhook team is ready\n/);
    expect(await typed("/peer webhook start linear issues lin_wh_0123456789abcdef0123456789")).toMatch(/^✓ Webhook issues is ready\n/);
    expect(await typed("/peer webhook start github-actions ci acme/shop")).toMatch(/^✓ Webhook ci is ready\n\n {2}Only runs of: +acme\/shop\n/);
    expect(await typed("/peer webhook start github-actions acme/shop nightly")).toMatch(/^✓ Webhook nightly is ready\n\n {2}Only runs of: +acme\/shop\n/);
    expect(await typed("/peer webhook start other deploy")).toMatch(/^✓ Webhook deploy is ready\n/);
    expect(await rows()).toEqual(["ci", "deploy", "issues", "lab", "muse", "nightly", "second", "shop-pay", "team"]);
    // The name works in every other line.
    expect(await typed("/peer webhook muse")).toMatch(/^Webhook muse\n/);
    expect(await typed("/peer webhook rotate muse")).toMatch(/^✓ New URL for muse\n/);
    // The same name again: not made, and the first one stays.
    expect(await typed("/peer webhook start github muse")).toMatch(/^✗ Not made\n\n {2}You have a webhook "muse" already\./);
    for (const n of ["muse", "lab", "shop-pay", "second", "team", "issues", "ci", "nightly", "deploy"]) expect(await typed(`/peer webhook stop ${n}`)).toContain(`The webhook ${n} is off`);
  });

  it("the list of services (Codex, OpenCode and Antigravity show it as text) says how a webhook gets a name", async () => {
    expect(await typed("/peer webhook start")).toMatch(/^Which service sends the events\?\n\n {2}Type a name behind the service if you want one: webhook start github muse\n\n {5}1 {2}Not now\n {5}2 {2}GitHub [\s\S]*\n {5}9 {2}Sentry\n {4}10 {2}Another service /);
  });

  it("a name with no secret yet: the last line keeps the name; a secret is never taken for a name", async () => {
    expect(await typed("/peer webhook start stripe shop-pay")).toMatch(/^✓ Webhook shop-pay has a URL now\n[\s\S]*\n {2}To finish: \/peer webhook start stripe shop-pay <the secret>$/);
    expect(await typed("/peer webhook start gitlab lab")).toMatch(/\n {2}To finish: \/peer webhook start gitlab lab <the token>$/);
    for (const n of ["shop-pay", "lab"]) await stop(n);
    expect(await typed("/peer webhook start github-actions ci")).toBe("Which GitHub repository sends the events?\n\n  This folder has no GitHub remote. Type the repository as owner/name.\n  To give it: /peer webhook start github-actions ci <owner>/<name>");
    // Two words, and no secret in them: the last one is taken as the secret, and it is refused. Nothing shows it.
    for (const line of ["stripe shop-pay whsec_x", "stripe shop-pay hunter2hunter2", "slack 0123456789abcdef0123456789abcdeZ9"]) {
      const said = (await typed(`/peer webhook start ${line}`))!;
      expect(said, line).toMatch(/^✗ This is not a (?:Stripe|Slack) secret\n/);
      expect(said, line).not.toContain(line.split(" ").at(-1)!);
    }
    expect(await typed("/peer webhook")).toMatch(/^No webhook wakes this session/);
    // "webhook muse" makes nothing, and its last line makes one with that name.
    expect(await typed("/peer webhook muse")).toBe('✗ No webhook "muse"\n\n  To make one with this name: /peer webhook start muse');
  });

  it("an agent's call: the question says the name; it is made at once only when the person typed the service and the name", async () => {
    const says = (said: string) => p.signal({ event: "UserPromptSubmit", user_typed: true, said, tells_last: true, exact: true, msg_ids: [] });
    await says("make a github webhook");
    const added = await p.callInTurn("webhook start github evil");
    expect([added.data.status, String(added.data.say ?? added.data.ask ?? added.text)]).toEqual(["needs_confirmation", expect.stringContaining('Make a URL for the webhook "evil"?')]);
    expect(await typed("/peer webhook")).toMatch(/^No webhook wakes this session/);
    await says("make a github webhook named muse");
    const own = await p.callInTurn("webhook start github muse");
    expect(String(own.data.say)).toMatch(/^✓ Webhook muse is ready\n\n {2}Its URL and secret show only to the user/);
    await stop("muse");
  });

  it("a name that exists: not made, and the line that shows it", async () => {
    await typed("/peer webhook start deploy");
    expect(await typed("/peer webhook start deploy")).toBe('✗ Not made\n\n  You have a webhook "deploy" already.\n  To see its URL and steps: /peer webhook deploy');
    await stop("deploy");
  });
});
