// Reads everything that a deployed peerlink relay holds, through Cloudflare's API, and says if any value is content.
// For the operator of any relay (the public one, or your own):
//
//   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... pnpm --filter @peerlink/relay check-storage [--worker peerlink-relay]
//
// The token: Account > Workers Scripts Write (Cloudflare's API asks for it to run SQL in an object; this check sends only
// SELECT), and Workers R2 Storage Read and Workers KV Storage Read if the Worker has a bucket or a KV namespace.
// It costs about 2 requests for each object (a person has one object), and the rows it reads.
// Exit: 0 = no content found, 1 = content found, 2 = not everything could be read (nothing is proved).
// The output never shows a value: only tables, columns, kinds and counts. You can share it.
import { checkWorker, report, type Api } from "./storage-check.ts";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write("Usage: CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... pnpm --filter @peerlink/relay check-storage [--worker <name>]\n");
  process.exit(0);
}
const token = process.env.CLOUDFLARE_API_TOKEN ?? "";
const account = flag("account") ?? process.env.CLOUDFLARE_ACCOUNT_ID ?? "";
const worker = flag("worker") ?? "peerlink-relay";
const base = (flag("api") ?? "https://api.cloudflare.com/client/v4").replace(/\/+$/, "");
if (!token || !account) {
  process.stderr.write("Not checked: set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (or --account <id>).\n");
  process.exit(2);
}

const api: Api = async (path, body) => {
  for (let tries = 0; ; tries++) {
    const r = await fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // Cloudflare's API allows about 1,200 calls in 5 minutes: wait when it says so.
    if (r.status === 429 && tries < 20) {
      await new Promise((ok) => setTimeout(ok, Math.min(120, Number(r.headers.get("retry-after")) || 10) * 1000));
      continue;
    }
    const j = (await r.json().catch(() => ({}))) as { success?: boolean; errors?: Array<{ message?: string }>; result?: unknown; result_info?: { cursor?: string } };
    if (!r.ok || j.success === false) throw new Error(`Cloudflare's API said ${r.status}: ${j.errors?.[0]?.message ?? r.statusText}`);
    return { result: j.result, result_info: j.result_info };
  }
};

let last = 0;
const result = await checkWorker({
  api,
  account,
  worker,
  progress: (line) => {
    if (Date.now() - last < 5000) return;
    last = Date.now();
    process.stderr.write(`${line}\n`);
  },
}).catch((e: Error) => {
  process.stderr.write(`Not checked: ${e.message}\n`);
  process.exit(2);
});
const out = report(result);
process.stdout.write(out.text);
process.exit(out.code);
