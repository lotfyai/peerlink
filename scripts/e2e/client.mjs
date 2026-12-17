// Drive a peerlink helper like Claude Code does (MCP over stdio). Used by live tests.
import { createRequire } from "node:module";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const pkg = path.join(root, "packages/peerlink");
const require = createRequire(path.join(pkg, "package.json"));
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { z } = require("zod");

export const CLI = path.join(pkg, "dist/cli.js");

const ChannelEvent = z.object({
  method: z.literal("notifications/claude/channel"),
  params: z.object({ content: z.string(), meta: z.record(z.string(), z.string()).optional() }),
});

export async function startPeer(home, session, env = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, "serve"],
    env: { ...process.env, PEERLINK_HOME: home, PEERLINK_NAME: session, PEERLINK_AGENT: "claude-code", PEERLINK_DELIVERY: "channel", PEERLINK_TEST_OPEN_ACCESS: "1", ...env },
    stderr: "pipe",
  });
  const client = new Client({ name: "e2e-driver", version: "1" }, { capabilities: {} });
  const peer = {
    client,
    transport,
    events: [],
    stderr: "",
    async call(name, args = {}) {
      const r = await client.callTool({ name, arguments: args });
      // The first item is the result; later items are one-line hints (contact requests, self-check).
      const text = r.content.map((c) => c.text).join("\n");
      let data = r.content[0]?.text;
      try { data = JSON.parse(data); } catch {}
      return { data, isError: Boolean(r.isError), text, hints: r.content.slice(1).map((c) => c.text) };
    },
    async waitEvent(pred = () => true, timeoutMs = 60000) {
      const end = Date.now() + timeoutMs;
      for (;;) {
        const i = peer.events.findIndex(pred);
        if (i >= 0) return peer.events.splice(i, 1)[0];
        if (Date.now() > end) throw new Error(`no event in ${timeoutMs} ms; stderr tail: ${peer.stderr.slice(-800)}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
    async close() { await client.close().catch(() => {}); },
  };
  transport.stderr?.on("data", (d) => { peer.stderr += d.toString(); });
  client.setNotificationHandler(ChannelEvent, (n) => peer.events.push({ at: Date.now(), content: n.params.content, meta: n.params.meta ?? {} }));
  await client.connect(transport);
  for (let i = 0; i < 100; i++) {
    const r = await peer.call("my_code");
    if (r.data?.connection === "online") break;
    await new Promise((r2) => setTimeout(r2, 100));
  }
  // As Claude Code's SessionStart hook does: peerlink gives a session no message before its hooks answer.
  await new Promise((resolve) => {
    try {
      const c = net.connect(JSON.parse(readFileSync(path.join(home, "run", `h-${transport.pid}.json`), "utf8")).sock);
      c.on("connect", () => c.write(`${JSON.stringify({ event: "SessionStart", source: "startup" })}\n`));
      c.on("data", () => c.end());
      c.on("close", resolve);
      c.on("error", resolve);
    } catch {
      resolve();
    }
  });
  return peer;
}

/**
 * The address of the session of a project folder (a random id; names never reach the relay), shared with every
 * contact of that home, as its user would do with "peerlink share with <name>". Waits until its helper made it.
 */
export async function sessionOf(home, dir, ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    try {
      const file = path.join(home, "endpoints.json");
      const all = JSON.parse(readFileSync(file, "utf8"));
      const e = Object.values(all.byDir).find((x) => path.basename(x.dir) === path.basename(dir));
      if (!e) continue;
      const codes = JSON.parse(readFileSync(path.join(home, "contacts.json"), "utf8")).contacts.map((c) => c.code);
      if (codes.some((c) => !e.shares.includes(c))) {
        e.shares = [...new Set([...e.shares, ...codes])];
        writeFileSync(file, JSON.stringify(all));
      }
      return e.id;
    } catch {
      /* not yet */
    }
  }
  throw new Error(`no session for ${dir} in ${home}`);
}

/** Wait until the other side accepted this peer's invite (the person sees it in the bar; no event enters the session). */
export async function accepted(peer, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const r = await peer.call("list_contacts");
    if (/pl-[0-9A-Z]{4}-[0-9A-Z]{4}/.test(r.text)) return;
  }
  throw new Error(`nobody accepted the invite; stderr tail: ${peer.stderr.slice(-800)}`);
}

/** Act as the user's own new prompt for this helper (what the UserPromptSubmit hook sends). */
export async function userSays(peer, home) {
  const runDir = path.join(home, "run");
  let file = null;
  for (let i = 0; i < 50 && !file; i++) {
    file = readdirSync(runDir).find((f) => /^h-\d+\.json$/.test(f)) ?? null;
    if (!file) await new Promise((r) => setTimeout(r, 100));
  }
  if (!file) throw new Error(`no helper registry in ${runDir}; stderr: ${peer.stderr.slice(-600)}`);
  const reg = JSON.parse(readFileSync(path.join(runDir, file), "utf8"));
  await new Promise((resolve, reject) => {
    const c = net.connect(reg.sock);
    c.on("connect", () => c.write(`${JSON.stringify({ event: "UserPromptSubmit", user_typed: true, exact: true, msg_ids: [] })}\n`));
    c.on("data", () => {
      c.end();
      resolve();
    });
    c.on("error", reject);
  });
}

/**
 * Send like a user would: look up the contact by name, send, and when peerlink holds the message for
 * the user's yes (the first message to a contact), say yes in a new prompt and confirm it.
 */
export async function sendAs(peer, home, name, text, extra = {}) {
  const found = (await peer.call("find_contact", { words: name })).data;
  const id = found?.exact?.[0]?.contact_id;
  if (!id) throw new Error(`no exact contact "${name}": ${JSON.stringify(found)}`);
  const r = await peer.call("send_message", { contact_id: id, user_words: name, text, ...extra });
  if (r.data?.status !== "needs_confirmation") return r;
  await userSays(peer, home);
  return peer.call("confirm_send", { confirm_id: r.data.confirm_id });
}
