// The documents say what the code does: the facts that went wrong before are compared with the code here.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_LIMITS, MAX_TEXT_BYTES } from "@peerlink/protocol";
import { helpText } from "../src/help.ts";
import { allowRules } from "../src/install.ts";
import { CLI } from "./fixtures/peer.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
const DOCS = ["README.md", "packages/peerlink/README.md", "docs/README.md", "docs/SECURITY.md", "docs/PROTOCOL.md", "docs/RELEASING.md", "docs/GUIDE.md", "docs/CODING-AGENTS.md", "docs/SELF-HOSTING.md", "docs/TROUBLESHOOTING.md"];

describe("documents", () => {
  it("name no private path and no private note (the repository is public)", () => {
    for (const f of DOCS) expect(read(f), f).not.toMatch(/\/Users\/|\/home\/[a-z]|peerlink-private|CASES\.md|DECISIONS\.md|scratchpad|owner decision|review finding/i);
  });

  it("CODING-AGENTS.md shows exactly the allow rules that peerlink writes into a project", () => {
    const shown = read("docs/CODING-AGENTS.md").match(/"mcp__plugin_peerlink_peerlink__[a-z_]+"/g)!.map((x) => x.slice(1, -1));
    expect([...shown].sort()).toEqual([...allowRules()].sort());
  });

  it("every peerlink tool that CODING-AGENTS.md names exists", () => {
    const line = /## What your coding agent can do with peerlink\n\n(.+)/.exec(read("docs/CODING-AGENTS.md"))![1]!;
    const server = read("packages/peerlink/src/server.ts");
    const names = [...line.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThan(20);
    for (const n of names) expect(server, n).toContain(`"${n}"`);
  });

  it("the limits in PROTOCOL.md and SECURITY.md are the relay's defaults", () => {
    const l = DEFAULT_LIMITS;
    const kb = (n: number) => `${n / 1024} KB`;
    const limits = /## Limits \(defaults\)\n\n(.+)/.exec(read("docs/PROTOCOL.md"))![1]!;
    for (const part of [
      `${kb(l.maxEnvelopeBytes)} envelope, ${kb(MAX_TEXT_BYTES)} text`,
      `${l.peerPerMinute} messages/min per sender`,
      `${l.peerPerDayPair}/day per pair`,
      `${l.hookPerMinute} hook requests/min per hook from one network, real events at that for ${l.hookDisableAfterMinutes} minutes turn it off`,
      `${l.maxPendingRequests} pending requests per recipient, ${l.maxRequestsPerSender} per sender (the newest)`,
      `${l.requestsPerSenderDay} new requests/day per sender, ${l.requestsPerRecipientDay} per recipient, ${l.requestsPerNetworkDay} from one network`,
      `one code and day: ${l.messagesPerDay} messages, ${l.receiptsPerDay} receipts, ${l.envelopeBytesPerDay / 1e6} MB of envelopes, ${l.opsPerDay} operations that can write, ${l.loginsPerDay} logins, ${l.framesPerDay} frames`,
      `one network and day: ${l.networkRequestsPerDay} requests, ${l.unknownRequestsPerDay} without a pass, ${l.fileBytesPerNetworkDay / 1e9} GB of files`,
      `proof of work ${l.powBits} bits`,
      `at most ${l.newCodesPerIpDay} new codes per network per day`,
      `${l.maxSessions} open sessions per code`,
    ])
      expect(limits).toContain(part);
    const abuse = read("docs/SECURITY.md");
    for (const part of [`with at most ${l.newCodesPerIpDay},`, `${l.hookEventsPerMinuteTotal} a minute and ${l.hookEventsPerDay} a day for all hooks`, `envelopes up to ${kb(l.maxEnvelopeBytes)}`]) expect(abuse).toContain(part);
  });

  it("every link between the documents leads to a file and a heading that exist", () => {
    const slug = (h: string) => h.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s/g, "-");
    const heads = (f: string) => [...read(f).replace(/```[\s\S]*?```/g, "").matchAll(/^#{1,4} (.+)$/gm)].map((m) => slug(m[1]!));
    for (const f of DOCS)
      for (const m of read(f).matchAll(/\]\((?!https?:)([^)#\s]*)(?:#([^)]+))?\)/g)) {
        const to = m[1] ? path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1])) : f;
        expect(existsSync(path.join(ROOT, to)), `${f}: ${m[0]}`).toBe(true);
        if (m[2]) expect(heads(to), `${f}: ${m[0]}`).toContain(m[2]);
      }
  });

  it("the npm page: every link is complete (npm resolves no relative one), and leads to a file and a heading that exist", () => {
    const text = read("packages/peerlink/README.md"), repo = "https://github.com/lotfyai/peerlink/blob/main/", raw = "https://raw.githubusercontent.com/lotfyai/peerlink/main/";
    const slug = (h: string) => h.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s/g, "-");
    const links = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!);
    expect(links.length).toBeGreaterThan(10);
    for (const l of links) {
      expect(l).toMatch(/^https:\/\//);
      if (!l.startsWith(repo) && !l.startsWith(raw)) continue;
      const [file, head] = l.slice(l.startsWith(raw) ? raw.length : repo.length).split("#") as [string, string?];
      expect(existsSync(path.join(ROOT, file)), l).toBe(true);
      if (head) expect([...read(file).replace(/```[\s\S]*?```/g, "").matchAll(/^#{1,4} (.+)$/gm)].map((m) => slug(m[1]!)), l).toContain(head);
    }
  });

  it("every command in the READMEs is a command of peerlink", () => {
    const cli = execFileSync(process.execPath, [CLI, "help", "all"], { encoding: "utf8" });
    const known = new Set(`${helpText(null, "peerlink", true)} ${cli} opencode hook`.match(/[a-z]+/g));
    // (In a session a line starts with "/peer"; in a terminal with the name of the program. "hook send" is for scripts: the help leaves it out.)
    for (const [f, least] of [["README.md", 20], ["packages/peerlink/README.md", 10]] as const) {
      const used = [...read(f).matchAll(/`(?:\/peer|\$?peerlink) ([a-z]+)|^peerlink ([a-z]+)(?=\s*(?:#|$))/gm)].map((m) => (m[1] ?? m[2])!);
      expect(used.length, f).toBeGreaterThan(least);
      for (const w of used) expect(known.has(w), `${f}: ${w}`).toBe(true);
    }
  });

  it("no document names an old slash command; the word in front is /peer, and the README warns about /share", () => {
    for (const f of DOCS) {
      const text = read(f);
      // ("/peerlink" stands only as the name that peerlink uses where another tool has "/peer".)
      expect(text, f).not.toMatch(/[`"' (]\/peerlink-[a-z]|\$peer-[a-z]|\$peer [a-z]/);
      for (const m of text.matchAll(/[`"' (]\/peerlink(?![\w./-])[^\n]{0,80}/g)) expect(text.slice(Math.max(0, m.index - 200), m.index + 120), `${f}: ${m[0]}`).toMatch(/another tool|of your own|leaves it alone|skills\/peerlink|\/peerlink:/);
    }
    expect(read("README.md")).toMatch(/`\/share` alone is not peerlink/);
    expect(read("README.md")).toContain("`/peer share sara`");
  });

  it("the README stays short: the details are in docs", () => {
    expect(read("README.md").split("\n").length).toBeLessThan(200);
  });

  it("setup asks no question, and no document says it does", () => {
    for (const f of DOCS) expect(read(f), f).not.toMatch(/one question about|if you said yes|asks the approval level|start Claude Code with peerlink/i);
  });
});

describe("the relay's configuration", () => {
  it("stores no request URL anywhere: a webhook URL holds its secret", () => {
    const c = read("packages/relay/wrangler.jsonc");
    expect(c).toMatch(/"logs": \{ "invocation_logs": false \}/);
    expect(c).toMatch(/"traces": \{ "enabled": false \}/);
    expect(c).toMatch(/"issues": \{ "enabled": false \}/);
    expect(c).toMatch(/"logpush": false/);
    // And no log line of the relay's own code names a URL, a path or a code.
    for (const f of ["index", "mailbox", "presence", "directory", "util", "hooks"])
      for (const m of read(`packages/relay/src/${f}.ts`).matchAll(/console\.\w+\((.*)\)/g)) expect(m[1], f).not.toMatch(/\burl\b|\.url|pathname|fromCode|me\.code|\btoken\b|\bsecret\b/i);
  });
});
