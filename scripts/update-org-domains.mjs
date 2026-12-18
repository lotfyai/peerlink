#!/usr/bin/env node
// The lists of mail domains that can never be an org (packages/relay/src/org-domains.gen.ts): public mail services,
// disposable mail, schools and universities. Three open lists, each at a pinned commit; a person reads the diff of the
// generated file before a relay deploy. No request with user data leaves for a list: this script runs on the
// maintainer's computer and asks GitHub for three public files (and, for new entries only, a public DNS service).
//
//   node scripts/update-org-domains.mjs            fetch the pinned commits and write the file again
//   node scripts/update-org-domains.mjs --no-mx    the same, without the question for the mail server of new entries
//   node scripts/update-org-domains.mjs --force    also when a source lost many entries (read why first)
//
// Rules (DESIGN-org, 4.1):
//   - Entries are only ADDED. A domain that an upstream list dropped stays here. (A company domain that a list has by
//     mistake goes into ALLOW in packages/relay/src/org-own.ts: that list wins.)
//   - The script stops when a source lost more than 2% of its entries, or is much smaller than before: the source is
//     probably broken, and nothing is written.
//   - Every NEW entry whose mail server is the one of a company service (Google Workspace, Microsoft 365) is named: a
//     person reads these one by one before the list goes out.
//   - To take a newer list: change `commit` below, run the script, read the diff, run the relay tests.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** kind: which of the three lists the entries go to. */
export const SOURCES = [
  {
    kind: "public",
    name: "free-email-domains",
    repo: "microlinkhq/free-email-domains",
    commit: "49a839b7dda963f6019437245941a84bb1a88b37",
    file: "domains.json",
    licence: "MIT",
    read: (text) => JSON.parse(text),
  },
  {
    kind: "disposable",
    name: "disposable-email-domains",
    repo: "disposable-email-domains/disposable-email-domains",
    commit: "c08bf2d289b45ef756e28f47f25d0b4ebc0dffe4",
    file: "disposable_email_blocklist.conf",
    licence: "CC0-1.0",
    read: (text) => text.split(/\r?\n/),
  },
  {
    kind: "school",
    name: "university-domains-list",
    repo: "Hipo/university-domains-list",
    commit: "90b1067126ef2726fb087b965dae5991a5a9777b",
    file: "world_universities_and_domains.json",
    licence: "MIT",
    read: (text) => JSON.parse(text).flatMap((u) => (Array.isArray(u?.domains) ? u.domains : [])),
  },
];
export const KINDS = ["disposable", "public", "school"];
/** A source that lost more than this part of what it had is taken as broken. */
export const MAX_LOSS = 0.02;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** One clean domain (lower case, punycode, at least two parts), or null. */
export function cleanDomain(x) {
  if (typeof x !== "string") return null;
  let d = x.trim().toLowerCase().replace(/^@/, "").replace(/\.$/, "");
  if (!d || d.length > 253 || /[\s/\\:?#@[\]%*]/.test(d)) return null;
  try {
    d = new URL(`http://${d}`).hostname;
  } catch {
    return null;
  }
  const labels = d.split(".");
  return labels.length >= 2 && labels.every((l) => LABEL.test(l)) && !/^\d+$/.test(labels.at(-1)) ? d : null;
}

/** The mail servers of a company's own domain at Google or Microsoft (filter 2 lets these pass). */
export const companyMx = (host) => /(?:^|\.)aspmx\.l\.google\.com\.?$|^(?:alt\d\.)?aspmx\d?\.googlemail\.com\.?$|^smtp\.google\.com\.?$|\.mail\.protection\.outlook\.com\.?$/i.test(host.trim().replace(/^\d+\s+/, ""));

/** The three lists in the generated file, each a Set. A file that does not exist yet: three empty sets. */
export function readGenerated(text) {
  const out = { rule: 0, lists: Object.fromEntries(KINDS.map((k) => [k, new Set()])) };
  if (!text) return out;
  out.rule = Number(/export const LIST_RULE = (\d+);/.exec(text)?.[1] ?? 0);
  for (const k of KINDS) {
    const m = new RegExp(`export const ${k.toUpperCase()} =\\s*"([^"]*)";`).exec(text);
    for (const d of (m?.[1] ?? "").split("\\n")) if (d) out.lists[k].add(d);
  }
  return out;
}

/**
 * The lists of before and the fresh ones together. `lost`: for each kind, the entries of before that the source has no more
 * (they stay). `added`: the new entries. Throws when a source looks broken.
 */
export function merge(before, fresh, { force = false } = {}) {
  const lists = {};
  const lost = {};
  const added = {};
  for (const k of KINDS) {
    const old = before.lists[k];
    const now = fresh[k];
    lost[k] = [...old].filter((d) => !now.has(d) && !(k === "public" && fresh.disposable.has(d)));
    if (!force && old.size && (now.size < old.size * 0.5 || lost[k].length > old.size * MAX_LOSS))
      throw new Error(`the source of the list "${k}" has ${now.size} entries and lost ${lost[k].length} of the ${old.size} from before: it looks broken. Nothing was written. (Entries are only added; --force writes the file all the same.)`);
    if (!force && !now.size) throw new Error(`the source of the list "${k}" is empty. Nothing was written.`);
    lists[k] = new Set([...old, ...now]);
  }
  // One place for each domain: disposable wins over public (the answer for it is the stricter one).
  for (const d of lists.disposable) lists.public.delete(d);
  const all = new Set(KINDS.flatMap((k) => [...before.lists[k]]));
  for (const k of KINDS) added[k] = [...lists[k]].filter((d) => !all.has(d)).sort();
  return { lists, lost, added };
}

/** The generated file. Sorted by code units: the relay finds a domain by binary search in the text itself. */
export function render(rule, lists, sources = SOURCES) {
  const text = (set) => [...set].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join("\\n");
  return [
    "// GENERATED by scripts/update-org-domains.mjs. Do not change by hand: run the script (it only adds entries).",
    "// Mail domains that are never an org. Sources and licences: THIRD_PARTY_NOTICES.md.",
    ...sources.map((s) => `//   ${s.kind}: github.com/${s.repo} at ${s.commit} (${s.licence})`),
    "// Each list is one text, sorted, one domain in a line: org-domains.ts searches in it with no array in memory.",
    "/* eslint-disable */",
    `/** Goes up with each change of the lists: an org whose row has an older number is checked again. */`,
    `export const LIST_RULE = ${rule};`,
    `export const LIST_COUNTS = { ${KINDS.map((k) => `${k}: ${lists[k].size}`).join(", ")} };`,
    ...KINDS.map((k) => `export const ${k.toUpperCase()} =\n  "${text(lists[k])}";`),
    "",
  ].join("\n");
}

/** Ask a public DNS service for the mail servers of one domain. null: no answer. */
async function mxOf(domain, fetch_) {
  try {
    const r = await fetch_(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    return j.Status === 0 ? (j.Answer ?? []).filter((a) => a.type === 15).map((a) => String(a.data)) : j.Status === 3 ? [] : null;
  } catch {
    return null;
  }
}

/** The new entries that have the mail server of a company service: for a person to read. At most `max` are asked. */
export async function companyLike(domains, fetch_, max = 3000) {
  const hits = [];
  const asked = domains.slice(0, max);
  for (let i = 0; i < asked.length; i += 20) {
    const part = asked.slice(i, i + 20);
    const answers = await Promise.all(part.map((d) => mxOf(d, fetch_)));
    part.forEach((d, k) => {
      const hosts = answers[k];
      if (hosts?.some(companyMx)) hits.push({ domain: d, mx: hosts.find(companyMx).replace(/^\d+\s+/, "") });
    });
  }
  return { hits, skipped: domains.length - asked.length };
}

export const GENERATED = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "packages", "relay", "src", "org-domains.gen.ts");

/** Fetch, merge, check. Returns the new text and a report; writes nothing itself. */
export async function build({ fetch_ = fetch, before = "", force = false, mx = true, log = () => {} } = {}) {
  const fresh = Object.fromEntries(KINDS.map((k) => [k, new Set()]));
  for (const s of SOURCES) {
    const url = `https://raw.githubusercontent.com/${s.repo}/${s.commit}/${s.file}`;
    const r = await fetch_(url);
    if (!r.ok) throw new Error(`${url} answered ${r.status}. Nothing was written.`);
    const got = s.read(await r.text());
    let bad = 0;
    for (const x of got) {
      const d = cleanDomain(x);
      if (d) fresh[s.kind].add(d);
      else if (String(x).trim() && !String(x).startsWith("#")) bad += 1;
    }
    log(`${s.name}: ${fresh[s.kind].size} domains${bad ? `, ${bad} lines left out (no domain)` : ""}`);
  }
  const old = readGenerated(before);
  const m = merge(old, fresh, { force });
  const changed = KINDS.some((k) => m.added[k].length);
  const rule = old.rule + (changed || !old.rule ? 1 : 0);
  // New public or school entries with a company's mail server: probably a company that a list has by mistake.
  const fresh_ = old.rule ? [...m.added.public, ...m.added.disposable, ...m.added.school] : [];
  const company = mx && fresh_.length ? await companyLike(fresh_, fetch_) : { hits: [], skipped: old.rule ? 0 : -1 };
  return { text: render(rule, m.lists), rule, lists: m.lists, added: m.added, lost: m.lost, company, changed };
}

async function main() {
  const args = process.argv.slice(2);
  const before = await readFile(GENERATED, "utf8").catch(() => "");
  const r = await build({ before, force: args.includes("--force"), mx: !args.includes("--no-mx"), log: (l) => console.log(l) });
  for (const k of KINDS) console.log(`${k}: ${r.lists[k].size} entries, ${r.added[k].length} new, ${r.lost[k].length} no more in the source (kept)`);
  if (r.company.skipped === -1) console.log("First file: no entry is new against an older one, so no mail server was asked.");
  if (r.company.skipped > 0) console.log(`${r.company.skipped} new entries were not asked for their mail server (too many): read them in the diff.`);
  if (r.company.hits.length) {
    console.log(`\nREAD THESE ONE BY ONE: ${r.company.hits.length} new entries have the mail server of a company service.`);
    console.log("A real company among them must go into ALLOW in packages/relay/src/org-own.ts before the deploy:");
    for (const h of r.company.hits) console.log(`  ${h.domain}   ${h.mx}`);
  }
  if (!r.changed && before) return void console.log("\nNothing is new: the file was not changed.");
  await writeFile(GENERATED, r.text);
  console.log(`\nWrote ${path.relative(process.cwd(), GENERATED)} (${(Buffer.byteLength(r.text) / 1024).toFixed(0)} KB, list rule ${r.rule}). Read the diff, then run the relay tests.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((e) => {
    console.error(`update-org-domains: ${e.message}`);
    process.exit(1);
  });
