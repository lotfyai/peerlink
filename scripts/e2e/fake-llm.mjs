// A tiny OpenAI-compatible chat completions server for live agent tests.
// It "obeys" one instruction format so a test can make the agent call a tool:
//   CMD {"tool":"<name>","args":{...}}   in the newest user-role text
// When the newest message is a tool result, it answers "Done." and the turn ends.
// Every request is recorded, so a test can check what the model was shown.
import http from "node:http";

export async function startFakeLlm({ toolDelayMs = 0 } = {}) {
  const requests = [];
  let n = 0;
  const textOf = (m) =>
    typeof m?.content === "string" ? m.content : Array.isArray(m?.content) ? m.content.map((c) => c.text ?? "").join("\n") : "";

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      if (!req.url.endsWith("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      let j = {};
      try {
        j = JSON.parse(body);
      } catch {}
      const messages = j.messages ?? [];
      const rec = { at: Date.now(), messages, tools: (j.tools ?? []).map((t) => t.function?.name), stream: Boolean(j.stream) };
      requests.push(rec);
      const last = messages[messages.length - 1];
      let reply = { text: "ok" };
      if (last?.role === "tool") reply = { text: "Done." };
      else if (rec.tools.length) {
        // The newest user-role text with a CMD line decides the tool call.
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i].role === "assistant") break;
          const m = /CMD (\{.*\})/.exec(textOf(messages[i]));
          if (m) {
            try {
              const c = JSON.parse(m[1]);
              reply = { tool: c.tool, args: c.args ?? {} };
            } catch {}
            break;
          }
        }
      }
      rec.reply = reply;
      if (toolDelayMs) await new Promise((r) => setTimeout(r, toolDelayMs));
      const id = `chatcmpl-${++n}`;
      const created = Math.floor(Date.now() / 1000);
      const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
      if (!j.stream) {
        const message = reply.tool
          ? { role: "assistant", content: null, tool_calls: [{ id: `call_${n}`, type: "function", function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }] }
          : { role: "assistant", content: reply.text };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id, object: "chat.completion", created, model: j.model, choices: [{ index: 0, message, finish_reason: reply.tool ? "tool_calls" : "stop" }], usage }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const chunk = (delta, finish = null, extra = {}) =>
        res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: j.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
      if (reply.tool) {
        chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${n}`, type: "function", function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }] });
        chunk({}, "tool_calls", { usage });
      } else {
        chunk({ role: "assistant", content: reply.text });
        chunk({}, "stop", { usage });
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    /** Every text the model was shown, joined (for "the secret never reached the model" checks). */
    allText: () => requests.map((r) => r.messages.map(textOf).join("\n")).join("\n"),
    close: () => new Promise((r) => server.close(() => r())),
  };
}
