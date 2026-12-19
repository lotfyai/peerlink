// "A newer peerlink is out": the owner's order (2026-12-19), "add version checks to ask users to update peerlink".
// At most once a day this computer asks npm's public registry for peerlink's newest version of its own kind (a release
// asks for "latest", a test version for "next"), and keeps the answer in ~/.peerlink/update-check.json. Nothing about
// the person goes with the question: it is the same request as any npm install. When a newer version is out, the person
// sees one line, at most once a day: in the session (never in the model's text), in `peerlink status` and in doctor.
import { homeFile, readJson } from "./fsutil.ts";
import { inTestBuild } from "./test-build.ts";
import { VERSION, npmTag, olderRelease, setupLine } from "./version.ts";
import { writeFile } from "node:fs/promises";

const DAY = 24 * 3_600_000;
const REGISTRY = "https://registry.npmjs.org/-/package/peerlink-cli/dist-tags";

interface Kept {
  checked_at: number;
  newest: string | null;
  /** The last day on which the line was shown in a session. */
  told_at?: number;
}

const file = (): string => homeFile("update-check.json");
const off = (): boolean => process.env.PEERLINK_NO_UPDATE_CHECK === "1" || inTestBuild();
const isVersion = (v: unknown): v is string => typeof v === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.]{1,40})?$/.test(v);

async function kept(): Promise<Kept | null> {
  const j = (await readJson(file()).catch(() => null)) as Partial<Kept> | null;
  return j && typeof j.checked_at === "number" ? { checked_at: j.checked_at, newest: isVersion(j.newest) ? j.newest : null, ...(typeof j.told_at === "number" ? { told_at: j.told_at } : {}) } : null;
}
async function keep(k: Kept): Promise<void> {
  await writeFile(file(), JSON.stringify(k), { mode: 0o600 }).catch(() => {});
}

/** The newest version of this version's kind, from npm (at most once a day), or null (off, no answer, not newer). */
export async function newerVersion(now = Date.now(), fetcher: typeof fetch = fetch): Promise<string | null> {
  const newest = await npmNewest(now, fetcher);
  return typeof newest === "string" && newest !== "unknown" && olderRelease(VERSION, newest) ? newest : null;
}

/**
 * The newest peerlink of this version's kind on npm: a version, or "unknown" (off, or npm did not answer). `fresh`: ask now
 * (setup's hand-over must not use a day-old answer).
 */
export async function npmNewest(now = Date.now(), fetcher: typeof fetch = fetch, fresh = false): Promise<string | "unknown"> {
  if (off()) return "unknown";
  let k = await kept();
  let answered = false;
  if (!k || fresh || now - k.checked_at > DAY) {
    let newest: string | null = k?.newest ?? null;
    try {
      const r = await fetcher(REGISTRY, { signal: AbortSignal.timeout(3000), headers: { accept: "application/json" } });
      const tags = r.ok ? ((await r.json()) as Record<string, unknown>) : {};
      const tag = tags[npmTag(VERSION)];
      // (A test version also hears of the release of its own number or a newer one.)
      const release = tags.latest;
      newest = [tag, release].filter(isVersion).sort((a, b) => (olderRelease(a, b) ? 1 : -1))[0] ?? newest;
      answered = r.ok;
    } catch {
      // No answer: ask again tomorrow; nothing is shown.
    }
    k = { checked_at: now, newest, ...(k?.told_at ? { told_at: k.told_at } : {}) };
    await keep(k);
    if (fresh && !answered) return "unknown";
  }
  return k.newest ?? "unknown";
}

/** The line for the person. */
export const updateLine = (newest: string): string => `peerlink ${newest} is out. To update: ${setupLine(newest)}`;

/** The line once a day for a session: null when there is none, or it was shown today already. */
export async function updateNoticeToday(now = Date.now()): Promise<string | null> {
  const newest = await newerVersion(now);
  if (!newest) return null;
  const k = await kept();
  if (k?.told_at && now - k.told_at < DAY) return null;
  if (k) await keep({ ...k, told_at: now });
  return updateLine(newest);
}
