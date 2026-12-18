// The list for "$peerlink" in Codex: Codex shows its skills while a person types "$", so each common peerlink command, and
// each session that the person can write to, is one small skill in $CODEX_HOME/skills. Nothing here sends anything: the
// prompt hook takes the typed line ("$peerlink-to-sara-payments hello", lib.mjs typedCommand) and runs the command.
//
// codex-skills.json in peerlink's home is the record: the folder, and for each skill the words that it stands for. Only
// skills in it (or with peerlink's mark in the file) are ever changed or deleted. Each has allow_implicit_invocation:
// false, so the model does not see the list and cannot choose one by itself.
import { promises as fs } from "node:fs";
import path from "node:path";
import { SLASH, complete, namesFrom } from "../../../plugin-anywhere/hooks/complete.mjs";
import { homeFile, onUpdate, readJson, withLock, writeFileAtomic } from "./fsutil.ts";

const FILE = "codex-skills.json";
/** The record: the skills folder, and name -> the words after "peerlink" ("message sara/payments: "), or null for a command. */
interface SkillsFile {
  v: 1;
  dir: string;
  skills: Record<string, { words: string | null; about: string }>;
}

const MARK = "<!-- Made by peerlink. peerlink writes it again by itself, and `peerlink uninstall` removes it. -->";
/** A folder name that can be no path, and only peerlink's. */
const OWN_NAME = /^peerlink(?:-[a-z0-9]+)*$/;
const MAX_SESSIONS = 6;

const BODY = `${MARK}

The user typed a peerlink command (a line that starts with \`$peerlink\`). peerlink answers such a line by itself, so you read this only when it could not.

- This session has peerlink's \`command\` tool: call it one time with the words of the line, without \`$peerlink\` (\`$peerlink-share with sara\` is \`share with sara\`), and tell the user its answer.
- There is no such tool: do nothing else. Tell the user to type the line again with the word peerlink and a space, for example: \`peerlink status\`
`;

const skillText = (name: string, about: string): string => `---\nname: ${name}\ndescription: ${JSON.stringify(about)}\n---\n${BODY}`;
const POLICY = "policy:\n  allow_implicit_invocation: false\n";

/** A name that another person chose, for a description: letters, digits and a few signs, in one word. */
const plainName = (s: string): string => s.normalize("NFC").replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 40);

/** The skills that must be there now. (The names of the sessions are the same as in Claude Code's "/peerlink-to-" list.) */
export function wantedSkills(files: { contacts?: unknown; state?: unknown; endpoints?: unknown }, me = "Codex"): SkillsFile["skills"] {
  const out: SkillsFile["skills"] = { peerlink: { words: null, about: "All peerlink commands" } };
  for (const [name, about] of Object.entries(SLASH)) out[`peerlink-${name}`] = { words: null, about };
  const names = namesFrom(files);
  // One session of my own in this agent: it would only write to itself.
  const own = names.own.filter((n) => names.agents[n] === me);
  const rows = (complete("peerlink message ", names)?.rows ?? []).filter((r) => !r.line && !(own.length === 1 && r.text === `${own[0]}: `));
  const twice = new Set<string>();
  for (const r of rows) {
    const who = r.text.replace(/:\s*$/, "");
    const slug = who.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50).replace(/-$/, "");
    const name = `peerlink-to-${slug}`;
    if (!slug || !OWN_NAME.test(name)) continue;
    // Two sessions with one name here ("a-b/c", "a/b-c"): none of them, so that no message goes to the wrong one.
    if (out[name]) twice.add(name);
    out[name] = { words: `message ${who}: `, about: `Write to ${who.split("/").map(plainName).join("/")}` };
  }
  for (const n of twice) delete out[n];
  const sessions = Object.keys(out).filter((n) => n.startsWith("peerlink-to-"));
  for (const n of sessions.slice(MAX_SESSIONS)) delete out[n];
  return out;
}

const record = async (): Promise<SkillsFile | null> => {
  const r = await readJson<SkillsFile>(homeFile(FILE)).catch(() => null);
  return r && typeof r.dir === "string" && path.isAbsolute(r.dir) && typeof r.skills === "object" && r.skills !== null ? r : null;
};
const save = (r: SkillsFile): Promise<void> => writeFileAtomic(homeFile(FILE), JSON.stringify(r, null, 2));

/** Is this folder free, or one that peerlink made? (A link is somebody else's.) */
async function mine(dir: string): Promise<"free" | "mine" | "other"> {
  const st = await fs.lstat(dir).catch(() => null);
  if (!st) return "free";
  if (!st.isDirectory()) return "other";
  const text = await fs.readFile(path.join(dir, "SKILL.md"), "utf8").catch(() => null);
  return text?.includes(MARK) ? "mine" : "other";
}

/** Delete one skill: peerlink's two files, then the folders when nothing else is in them. */
async function drop(root: string, name: string): Promise<void> {
  if (!OWN_NAME.test(name)) return;
  const dir = path.join(root, name);
  if ((await mine(dir)) !== "mine") return;
  await fs.rm(path.join(dir, "SKILL.md"), { force: true });
  await fs.rm(path.join(dir, "agents", "openai.yaml"), { force: true });
  await fs.rmdir(path.join(dir, "agents")).catch(() => {});
  await fs.rmdir(dir).catch(() => {});
}

async function put(root: string, name: string, about: string): Promise<void> {
  const dir = path.join(root, name);
  if ((await mine(dir)) === "other") return;
  await fs.mkdir(path.join(dir, "agents"), { recursive: true });
  // The policy first: the skill is never there without it.
  await fs.writeFile(path.join(dir, "agents", "openai.yaml"), POLICY);
  await fs.writeFile(path.join(dir, "SKILL.md"), skillText(name, about));
}

const json = (name: string): Promise<unknown> => readJson<unknown>(homeFile(name)).catch(() => null);

/** Make the folder fit the contacts and sessions of now. Without a record (Codex is not set up) it does nothing. `all`: write every file again. */
export async function syncCodexSkills(all = false): Promise<void> {
  const before = await record();
  if (!before) return;
  const want = wantedSkills({ contacts: await json("contacts.json"), state: await json("state.json"), endpoints: await json("endpoints.json") });
  if (!all && JSON.stringify(want) === JSON.stringify(before.skills)) return;
  await withLock("codex-skills", async () => {
    const now = await record();
    if (!now) return; // uninstalled meanwhile
    // Saved first: a stop in the middle leaves no folder that nobody knows.
    await save({ ...now, skills: want });
    for (const name of Object.keys(now.skills)) if (!Object.hasOwn(want, name)) await drop(now.dir, name);
    for (const [name, s] of Object.entries(want)) if (all || now.skills[name]?.about !== s.about) await put(now.dir, name, s.about);
  });
}

/**
 * peerlink's own skills in a skills folder: a peerlink name and peerlink's mark in SKILL.md. Also those that no record
 * names (an older version's words, such as "$peerlink-task", when codex-skills.json was lost). Never a skill of the person.
 */
async function ownSkills(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) if (OWN_NAME.test(name) && (await mine(path.join(dir, name))) === "mine") out.push(name);
  return out;
}

/** Setup: the skills in this Codex folder. (The folder changed since the last setup: they leave the old one.) */
export async function installCodexSkills(codexDir: string): Promise<void> {
  const dir = path.join(codexDir, "skills");
  const old = await record();
  if (old && old.dir !== dir) await removeCodexSkills();
  await save({ v: 1, dir, skills: (await record())?.skills ?? {} });
  await syncCodexSkills(true);
  // What an older setup left here that no record names: only the names of this version stay.
  await withLock("codex-skills", async () => {
    const want = (await record())?.skills ?? {};
    for (const name of await ownSkills(dir)) if (!Object.hasOwn(want, name)) await drop(dir, name);
  });
}

/** Uninstall: every skill that peerlink made, and the folder when it is empty. `dir`: the skills folder when no record names one. */
export async function removeCodexSkills(dir?: string): Promise<void> {
  const r = await record();
  const at = r?.dir ?? dir;
  if (!at) return;
  await withLock("codex-skills", async () => {
    for (const name of new Set([...Object.keys(r?.skills ?? {}), ...(await ownSkills(at))])) await drop(at, name).catch(() => {});
    await fs.rmdir(at).catch(() => {});
    await fs.rm(homeFile(FILE), { force: true });
  });
}

let timer: NodeJS.Timeout | null = null;
/** While a helper runs: new contacts and sessions are in Codex's list a moment later. */
export function keepCodexSkills(): void {
  onUpdate((name) => {
    if (timer || !["contacts", "state", "endpoints"].includes(name)) return;
    timer = setTimeout(() => {
      timer = null;
      void syncCodexSkills().catch(() => {});
    }, 500);
    timer.unref();
  });
}
/** Before this process ends: a change that still waits is written now. */
export async function flushCodexSkills(): Promise<void> {
  if (!timer) return;
  clearTimeout(timer);
  timer = null;
  await syncCodexSkills().catch(() => {});
}
