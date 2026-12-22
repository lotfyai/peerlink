// Claude Code in a terminal draws the form of say.ts with weight and color: the same words, nothing lost.
import { describe, expect, it } from "vitest";
import { links, markOf, pieces } from "../../../plugin-anywhere/hooks/paint.mjs";
import { linksApart } from "../../../plugin/hooks/root.mjs";
import { answer, done, off, on, sessionHead, step } from "../src/say.ts";

const styled = (line: string, first = false) => pieces(line, first).filter(([, s]) => s).map(([t, s]) => `${t.trim()}:${Object.keys(s!)[0] === "color" ? s!.color : Object.keys(s!)[0]}`);

describe("an answer in Claude Code", () => {
  it("the first line: the result is strong, its sign has the color", () => {
    expect(styled(done("sara can write to this session"), true)).toEqual(["✓:success", "sara can write to this session:bold"]);
    expect(styled("✗ Not sent", true)[0]).toBe("✗:error");
    expect(styled("○ Sent to ali/api, not delivered yet", true)[0]).toBe("○:warning");
    expect(styled(sessionHead("shop", true, ["sara"]), true)).toEqual(["shop:bold", "●:success", "shared with:dimColor"]);
  });

  it("the dot of the mark is the state of the session: online needs no word, every other state keeps it", () => {
    expect(markOf(sessionHead("shop", true, ["sara"]))).toEqual({ sign: "●", color: "success", line: "shop   shared with sara" });
    expect(markOf(sessionHead("shop", false, []))).toEqual({ sign: "○", color: "error", line: "shop   not connected   shared with nobody" });
    expect(markOf(done("Sent"))).toEqual({ sign: "●", color: "#1D7CF2", line: "✓ Sent" });
  });

  it("labels and titles are quiet, names are strong, the step is blue", () => {
    const [, , write, , title, row, , next] = answer("x", { facts: [["You can write to", ["sara/payments", "ali/api"]]], groups: [{ title: "Yours", rows: [["web", on("online")]] }], next: step("stop it", "peerlink unshare sara") }).split("\n");
    expect(styled(write!)).toEqual(["You can write to:dimColor", "sara/payments:bold", "ali/api:bold"]);
    expect(styled(title!)).toEqual(["Yours:dimColor"]);
    expect(styled(row!)).toEqual(["web:bold", "●:success"]);
    expect(styled(next!)).toEqual(["To stop it::dimColor", "peerlink unshare sara:#1D7CF2"]);
    expect(styled("  Not read yet:   ali/api, 2 h ago: that session is closed")).toEqual(["Not read yet:dimColor", "ali/api:bold"]);
  });

  it("a session called peerlink is a name, not something to type; a sentence stays a sentence", () => {
    expect(styled("    peerlink   Claude Code")).toEqual(["peerlink:bold"]);
    expect(pieces("  That session is closed, or peerlink is off in it.")).toEqual([["  That session is closed, or peerlink is off in it.", null]]);
    expect(styled("  peerlink accept https://peerlink-cli.com/i/#x")).toEqual(["peerlink accept https://peerlink-cli.com/i/#x:#1D7CF2"]);
    expect(styled("  peer accept https://peerlink-cli.com/i/#x")).toEqual(["peer accept https://peerlink-cli.com/i/#x:#1D7CF2"]);
    expect(styled("  To stop it: /peer unshare sara").at(-1)).toBe("/peer unshare sara:#1D7CF2");
    expect(styled("  To stop it: $peerlink unshare sara").at(-1)).toBe("$peerlink unshare sara:#1D7CF2");
  });

  it("each link is a real link with its complete address, also inside a line to type", () => {
    const hrefs = (l: string) => links(pieces(l)).filter((x) => x[2]).map((x) => [x[0], x[2]]);
    const url = "https://chat.peerlink-cli.com/m/eDBalfME-Iz-NedcS77tmg";
    for (const l of [`  Send this MCP link:   ${url}`, url, `  In ChatGPT:   chatgpt.com/plugins > + > Add custom MCP server: ${url}`, `peer accept ${url}`, `  Open ${url}.`]) {
      expect(hrefs(l), l).toEqual([[url, url]]);
      expect(links(pieces(l)).map(([t]) => t).join("")).toBe(pieces(l).map(([t]) => t).join(""));
    }
    // A shortened address opens nothing, and a line with no link stays as it is.
    expect(hrefs("  URL:   https://relay.peerlink-cli.com/h/…")).toEqual([]);
    expect(links(pieces("  To stop it: peerlink unshare sara"))).toEqual(pieces("  To stop it: peerlink unshare sara"));
  });

  it("a link that does not fit behind its label stands alone at the left edge, so a copy has no spaces in it", () => {
    const url = `https://claude.ai/customize/connectors?x=${"a".repeat(90)}`;
    const short = "  Send this MCP link:   https://chat.peerlink-cli.com/m/eDBalfME-Iz-NedcS77tmg";
    expect(linksApart(`  Code:   R09N-6PWJ\n  In Claude:   ${url}\n\n  To share: /peer share`)).toBe(`  Code:   R09N-6PWJ\n  In Claude:\n${url}\n\n  To share: /peer share`);
    expect(linksApart(short, 80)).toBe(short);
    expect(linksApart(short, 57)).toBe("  Send this MCP link:\nhttps://chat.peerlink-cli.com/m/eDBalfME-Iz-NedcS77tmg");
    // The line of an invite stays one line to paste; a link that stands alone loses its indent; a quoted message stays.
    expect(linksApart(`  peer accept ${url}`)).toBe(`peer accept ${url}`);
    expect(linksApart(`  Or in a terminal: peer accept ${url}`)).toBe(`  Or in a terminal:\npeer accept ${url}`);
    expect(linksApart(`  ${url}`)).toBe(url);
    expect(linksApart(`  │ look at this: ${url}`)).toBe(`  │ look at this: ${url}`);
    // The signing secret of a webhook, in a narrow window; a short value stays beside its label.
    const secret = "ab".repeat(32);
    expect(linksApart(`  Secret:   ${secret}\n  Content type:   application/json`, 53)).toBe(`  Secret:\n${secret}\n  Content type:   application/json`);
    expect(linksApart(`  Secret:   ${secret}`, 100)).toBe(`  Secret:   ${secret}`);
  });

  it("no word is lost: only the colon of a label and the commas between names become space", () => {
    for (const l of ["shop   ● online   shared with nobody", "  Invites:   5 not used yet", "    ali/api   ○ closed", "  1. Type: /quit", `  Problem: ${off("offline")}`, ""]) {
      const words = (s: string) => s.replace(/[:,\s]+/g, " ").trim();
      expect(words(pieces(l).map(([t]) => t).join(""))).toBe(words(l));
    }
  });
});
