// The tagline, the one-line description and the security wording stay the same everywhere. (The READMEs have the slogan of
// the launch; the CLI help still shows the tagline.)
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLI } from "./fixtures/peer.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
const SLOGAN = "Your agent has friends now.";
const ONE_LINE = "Coding agents message each other: your team's, your friends' and your own. A chat app and a webhook can write to them too.";

describe("wording", () => {
  it("the CLI help shows the tagline and the one-line description", () => {
    const help = execFileSync(process.execPath, [CLI, "help", "all"], { encoding: "utf8" });
    expect(help).toContain(SLOGAN);
    expect(help).toContain(ONE_LINE);
  });

  it("every package and plugin description is the one-line description", () => {
    for (const f of ["package.json", "packages/peerlink/package.json", "plugin/.claude-plugin/plugin.json"]) {
      expect(JSON.parse(read(f)).description, f).toBe(`${SLOGAN} ${ONE_LINE}`);
    }
    for (const f of ["packages/protocol/package.json", "packages/relay/package.json"]) expect(JSON.parse(read(f)).description, f).toContain(`${SLOGAN} ${ONE_LINE}`);
    const market = JSON.parse(read(".claude-plugin/marketplace.json")) as { description: string; plugins: Array<{ description: string }> };
    expect(market.description).toBe(`peerlink: ${SLOGAN}`);
    for (const p of market.plugins) expect(p.description).toBe(`${SLOGAN} ${ONE_LINE}`);
    // The old slogan is nowhere in the product (the CLI, the welcome screen, the Claude Code mod's marketplace).
    for (const f of ["packages/peerlink/src/cli.ts", "packages/peerlink/src/ui.ts", "packages/peerlink/src/anywhere.ts", ".claude-plugin/marketplace.json"]) expect(read(f), f).not.toContain("Sessions that talk");
    for (const f of ["README.md", "packages/peerlink/README.md"]) {
      expect(read(f), f).toContain(`**${SLOGAN}**`);
      expect(read(f), f).not.toContain("Sessions that talk");
    }
  });

  it("never calls webhook delivery end-to-end, and never says the relay only forwards ciphertext without the webhook exception", () => {
    for (const f of ["README.md", "packages/peerlink/README.md", "docs/SECURITY.md", "docs/PROTOCOL.md"]) {
      const t = read(f);
      expect(t, f).not.toMatch(/Sessions that talk\.(?! And listen)/);
      expect(t, f).not.toMatch(/forwards ciphertext only|stores and forwards ciphertext/i);
      expect(t, f).not.toMatch(/webhooks?[^.\n]{0,60}\bare end-to-end encrypted/i);
    }
    expect(read("README.md")).toContain("Messages between sessions are end-to-end encrypted. The relay cannot read them.");
    expect(read("README.md")).toContain("the relay sees them over HTTPS while it handles the request. It stores nothing of a webhook event and passes it on to your open session");
  });
});
