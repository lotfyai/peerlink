// The networks from which GitHub, Stripe, GitLab.com, Linear and Sentry send their webhooks, from each service's own published
// list. It writes src/hook-ranges.ts, which the relay bundles: the relay itself never asks a service at run time.
//
//   node scripts/hook-ranges.mjs          (in packages/relay; then run the tests and deploy)
//
// Run it before each deploy. A service names new networks in advance (Stripe: 7 days, through its mailing list; Linear:
// 4 weeks; GitHub: in its changelog). The relay uses the list only after a webhook got an event with a wrong signature
// (src/hook-gate.ts), so an old list never stops a normal day; but on such a day a new network of the service is refused.
// Slack publishes no list: Slack webhooks have none. A GitLab on a company's own server has none either.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const SOURCES = {
  // https://docs.github.com/en/rest/meta/meta ("hooks"); https://github.blog/changelog/2026-10-29-webhook-ip-ranges-added-to-the-meta-api
  github: { url: "https://api.github.com/meta", page: "https://docs.github.com/en/rest/meta/meta", read: (j) => j.hooks },
  // https://docs.stripe.com/ips#webhook-notifications
  stripe: { url: "https://stripe.com/files/ips/ips_webhooks.json", page: "https://docs.stripe.com/ips#webhook-notifications", read: (j) => j.WEBHOOKS },
  // https://linear.app/docs/security ("all outbound traffic (webhooks, integrations, etc.)")
  linear: { url: "https://linear.app/.well-known/appspecific/app.linear.ips.json", page: "https://linear.app/docs/security", read: (j) => j.ips },
  // https://docs.sentry.io/security-legal-pii/security/ip-ranges/ ("outbound requests": the three regions of sentry.io)
  sentry: { url: "https://docs.sentry.io/api/ip-ranges/", page: "https://docs.sentry.io/security-legal-pii/security/ip-ranges/", read: (j) => Object.values(j.data.outbound_requests).flat() },
  // GitLab.com has no file: its page names two ranges ("Connections from webhooks or repository mirroring come from these IP addresses").
  gitlab: { url: null, page: "https://docs.gitlab.com/user/gitlab_com/#ip-range", read: () => ["34.74.90.64/28", "34.74.226.0/24"] },
};

const CIDR = /^(?:\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?|[0-9a-f:]+(?:\/\d{1,3})?)$/i;
const out = {};
for (const [kind, s] of Object.entries(SOURCES)) {
  let list;
  if (s.url) {
    const r = await fetch(s.url, { headers: { "user-agent": "peerlink-relay-range-update", accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`${kind}: ${s.url} answered ${r.status}`);
    list = s.read(await r.json());
  } else list = s.read();
  if (!Array.isArray(list) || !list.length || !list.every((x) => typeof x === "string" && CIDR.test(x))) throw new Error(`${kind}: the list of ${s.url ?? s.page} has another form now: read the page`);
  out[kind] = { page: s.page, ranges: [...new Set(list.map((x) => x.toLowerCase()))].sort() };
}

const day = new Date().toISOString().slice(0, 10);
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/hook-ranges.ts");
writeFileSync(
  file,
  `// Made by scripts/hook-ranges.mjs on ${day} from each service's own list. Do not change it by hand: run the script.\n` +
    `// The networks from which each service sends its webhooks (src/hook-gate.ts uses them).\n` +
    `export const RANGES_READ = "${day}";\n\n` +
    `export const HOOK_RANGES = ${JSON.stringify(out, null, 2)} as const satisfies Record<string, { page: string; ranges: readonly string[] }>;\n`,
);
console.log(`wrote ${file}: ${Object.entries(out).map(([k, v]) => `${k} ${v.ranges.length}`).join(", ")}`);
