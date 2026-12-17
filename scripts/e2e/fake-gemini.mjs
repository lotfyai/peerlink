// A tiny fake of the Gemini API (generateContent / streamGenerateContent) for live
// Antigravity CLI tests, used through GOOGLE_GEMINI_BASE_URL. Same rule as fake-llm.mjs:
//   CMD {"tool":"<name>","args":{...}}  in the newest user text -> a function call;
//   a function response as the newest part -> "Done." and the turn ends.
// JSON-mode requests (the agent's own checks) get a small JSON answer.
import http from "node:http";

export async function startFakeGemini() {
  const requests = [];
  const textOf = (c) => (c?.parts ?? []).map((p) => p.text ?? (p.functionResponse ? JSON.stringify(p.functionResponse) : "")).join("\n");

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      let j = {};
      try {
        j = JSON.parse(body || "{}");
      } catch {}
      if (/:countTokens$/.test(url.pathname)) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ totalTokens: 10 }));
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ models: [{ name: "models/gemini-2.5-flash" }] }));
        return;
      }
      const contents = j.contents ?? [];
      const tools = (j.tools ?? []).flatMap((t) => (t.functionDeclarations ?? []).map((f) => f.name));
      const jsonMode = j.generationConfig?.responseMimeType === "application/json" || Boolean(j.generationConfig?.responseJsonSchema || j.generationConfig?.responseSchema);
      const params = Object.fromEntries((j.tools ?? []).flatMap((t) => (t.functionDeclarations ?? []).map((f) => [f.name, Object.keys(f.parameters?.properties ?? f.parametersJsonSchema?.properties ?? {})])));
      const rec = { at: Date.now(), path: url.pathname, contents, tools, params, jsonMode };
      requests.push(rec);
      const last = contents[contents.length - 1];
      let reply = { text: "ok" };
      if (jsonMode) reply = { text: JSON.stringify({ next_speaker: "user", reasoning: "The turn is done.", complexity_reasoning: "simple", complexity_score: 1 }) };
      else if (last?.parts?.some((p) => p.functionResponse)) reply = { text: "Done." };
      else if (tools.length) {
        for (let i = contents.length - 1; i >= 0; i--) {
          if (contents[i].role === "model") break;
          const m = /CMD (\{.*\})/.exec(textOf(contents[i]));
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
      const part = reply.tool ? { functionCall: { name: reply.tool, args: reply.args } } : { text: reply.text };
      const chunk = {
        candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP", index: 0 }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
        modelVersion: "gemini-2.5-flash",
      };
      if (/:streamGenerateContent$/.test(url.pathname)) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify(chunk)}\r\n\r\n`);
      } else {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(chunk));
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    allText: () => requests.map((r) => r.contents.map(textOf).join("\n")).join("\n"),
    close: () => new Promise((r) => server.close(() => r())),
  };
}
