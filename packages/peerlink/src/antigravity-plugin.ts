// Antigravity CLI: the plugin that setup puts in Antigravity's own folder. Every file in it is made here.
//
//   ~/.gemini/config/plugins/peerlink/    plugin.json, mcp_config.json, sleep.sh (the sleeping server), hooks.json with
//                                         hook.sh or hook.cmd (Windows), and skills/<command>/SKILL.md: "/peerlink:message" in agy's "/" list
//   ~/.gemini/config/skills/peerlink/     "/peerlink" itself (a plugin's own commands always have its name in front)
//
// agy loads a plugin from there with no entry in any settings file, so uninstall only deletes these two folders.
// antigravity-commands.json in peerlink's home is the record: the folders that peerlink made, and the words behind each
// "/peerlink:to-<session>" (lib.mjs typedCommand reads them). New contacts and sessions are in the list of the next window.
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { AGY_SLEPT, agyConfigDir } from "./antigravity.ts";
import { wantedSkills } from "./codex-skills.ts";
import { CODEX_TOOLS, SLEEP_ANSWERS_SH } from "./codex-sleeper.ts";
import { homeFile, onUpdate, peerlinkHome, readJson, withLock, writeFileAtomic } from "./fsutil.ts";

const FILE = "antigravity-commands.json";
const HOMEPAGE = "https://peerlink-cli.com";
const WINDOWS = process.platform === "win32";

interface CommandsFile {
  v: 1;
  /** Antigravity's config folder of that setup. */
  dir: string;
  /** Folders that were not there before peerlink: uninstall deletes them when they are empty. */
  made: string[];
  /** The same names as in codex-skills.json ("peerlink-to-sara-payments"): the words after "peerlink", and what the list says. */
  skills: Record<string, { words: string | null; about: string }>;
  /** The root that a person types: "peer"; "peerlink" where another skill of the person has the name peer. */
  root?: "peer" | "peerlink";
}

const MARK = "<!-- Made by peerlink. peerlink writes it again by itself, and `peerlink uninstall` removes it. -->";
const BODY = `${MARK}

The user typed a peerlink command (a line that starts with \`/peer\`). peerlink answers such a line by itself, so you read this only when it could not.

- Call the \`command\` tool of the peerlink server one time, with the words of the line without its first word (\`/peer share with sara\` and \`/peerlink:share with sara\` are \`share with sara\`), and show the user its answer.
- If that does not work, do nothing else. Tell the user to type the line again with the word peerlink and a space, for example: \`peerlink status\`
`;
const skillText = (name: string, about: string): string => `---\nname: ${name}\ndescription: ${JSON.stringify(about)}\ndisable-model-invocation: true\n---\n${BODY}`;

const pluginDir = (dir: string): string => path.join(dir, "plugins", "peerlink");
/** "/peer": a skill in the person's own folder has its bare name. (`root`: "peerlink" where another skill has the name peer.) */
const slashDir = (dir: string, root: "peer" | "peerlink" = "peer"): string => path.join(dir, "skills", root);
/** "peerlink-message" -> "message": agy shows it as "/peerlink:message". */
const folderOf = (name: string): string | null => /^peerlink-([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(name)?.[1] ?? null;

const shq = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/**
 * hook.sh. agy calls hooks for every tool in every window, so most calls end here, with no Node.js: only a typed peerlink
 * command, a conversation that has a session, a window whose helper is awake, and a guarded turn go on. In a guarded turn no answer means "deny".
 */
export function hookSh(run: string, node: string, script: string, home: string | undefined): string {
  return `#!/bin/sh
# peerlink in Antigravity CLI (written by "peerlink setup").
run=${shq(run)}
node=${shq(node)}
script=${shq(script)}
${home ? `export PEERLINK_HOME=${shq(home)}\n` : ""}input=$(cat)
# $1: a file name in front of the process id of agy. (There can be a shell between agy and this script.)
has() {
  [ -e "$run/$1$PPID$2" ] && return 0
  for f in "$run/$1"*"$2"; do [ -e "$f" ] || return 1; break; done
  up=$(ps -o ppid= -p "$PPID" 2>/dev/null | tr -d ' ')
  [ -n "$up" ] && [ -e "$run/$1$up$2" ]
}
guarded=
has taint- .json && guarded=1
if [ -z "$guarded" ] && ! has agy- ''; then
  [ "$1" = PreInvocation ] || { echo '{}'; exit 0; }
  id=\${input#*'"conversationId":'}
  id=\${id# }
  id=\${id#'"'}
  id=\${id%%'"'*}
  case $id in *[!A-Za-z0-9_-]* | '') id=none ;; esac
  case $input in *[Pp][Ee][Ee][Rr][Ll][Ii][Nn][Kk]* | *'"/'[Pp][Ee][Ee][Rr]*) ;; *) grep -qF "\"$id\"" "$run/../endpoints.json" 2>/dev/null || { echo '{}'; exit 0; } ;; esac
fi
answer=
[ -x "$node" ] && [ -f "$script" ] && answer=$(printf '%s' "$input" | "$node" "$script" "$1" 2>/dev/null)
if [ -n "$answer" ]; then printf '%s\\n' "$answer"
elif [ -n "$guarded" ] && [ "$1" = PreToolUse ]; then echo '{"decision":"deny","reason":"peerlink guard: this turn handles the message of another person, and the guard could not run, so this tool call is blocked."}'
else echo '{}'; fi
`;
}

/**
 * sleep.sh: the server of a window, asleep (about 2 MB; a Node.js process has about 32). It gives agy the list of tools and
 * nothing else. The hook of a typed peerlink command writes what it knows to run/w-<pid> and sends a signal: then this
 * process becomes the helper (exec: the same process id, and the same pipe to agy).
 */
export function sleepSh(app: string, node: string, home: string, ownHome: string | undefined): string {
  return `#!/bin/sh
# peerlink in Antigravity CLI, asleep (written by "peerlink setup").
app=${shq(app)}
node=${shq(node)}
h=${shq(home)}
tools=${shq(JSON.stringify(CODEX_TOOLS))}
caps=
${ownHome ? `export PEERLINK_HOME=${shq(ownHome)}\n` : ""}export PEERLINK_AGENT=antigravity
# A Claude Code session that started the terminal of this agy: its names are not this window's.
for x in $(env | sed -n 's/^\\(CLAUDE[A-Za-z0-9_]*\\)=.*/\\1/p'); do unset "$x"; done
umask 077
mkdir -p "$h/run" 2>/dev/null
z=$h/run/agysleep-$$.json
init= l= busy= wake=
go() {
  # (Before the first word of agy there is nothing to go on with.)
  [ -n "$init" ] && [ -f "$h/run/w-$$" ] || return 0
  rm -f "$z"
  printf '%s\\n' "$init" > "$h/run/i-$$"
  ${AGY_SLEPT}=1 exec /bin/sh "$app/dist/keeper.sh" "$node" "$app/dist/cli.js"
}
# (Never in the middle of an answer: then after it.)
trap '[ -n "$busy" ] && wake=1 || go' USR1
trap 'rm -f "$z"; exit 0' TERM INT HUP
printf '{"pid":%s,"agy":%s,"app":%s}\\n' "$$" "$PPID" ${shq(JSON.stringify(app))} > "$z.new" && mv -f "$z.new" "$z"
while IFS= read -r l || [ -n "$l" ]; do
  case $l in *'"id":'*'"method":'* | *'"method":'*'"id":'*) ;; *) l=; continue ;; esac
  busy=1
  id=\${l#*'"id":'}
  id=\${id%%[,\\}]*}
${SLEEP_ANSWERS_SH}  l= busy=
  [ -n "$wake" ] && wake= && go
done
rm -f "$z"
exit 0
`;
}

/** hook.cmd (Windows). cmd.exe knows no process id, so any awake window or guarded turn on this computer starts Node.js. */
export function hookCmd(run: string, node: string, script: string, home: string | undefined, p: (f: string) => string): string {
  const deny = '{"decision":"deny","reason":"peerlink guard: this turn can hold the message of another person, and the guard could not run, so this tool call is blocked."}';
  return [
    "@echo off",
    'REM peerlink in Antigravity CLI (written by "peerlink setup").',
    ...(home ? [`set "PEERLINK_HOME=${p(home)}"`] : []),
    `if not "%~1"=="PreInvocation" if not exist "${p(run)}\\agy-*" if not exist "${p(run)}\\taint-*.json" goto none`,
    `"${p(node)}" "${p(script)}" %~1 && exit /b 0`,
    `if "%~1"=="PreToolUse" if exist "${p(run)}\\taint-*.json" goto deny`,
    ":none",
    "echo {}",
    "exit /b 0",
    ":deny",
    `echo ${deny}`,
    "exit /b 0",
    "",
  ].join("\r\n");
}

const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;

function pluginFiles(dir: string, app: string, version: string, p: (f: string) => string): Record<string, string> {
  const home = process.env.PEERLINK_HOME;
  const script = path.join(app, "dist", "antigravity-hook.js");
  const run = homeFile("run");
  // A hook runs in the plugin's folder (cmd.exe on Windows, sh elsewhere).
  const hook = (event: string): Record<string, unknown> => ({ type: "command", command: WINDOWS ? `.\\hook.cmd ${event}` : `sh ./hook.sh ${event}`, timeout: event === "PreInvocation" ? 30 : 15 });
  return {
    "plugin.json": json({ name: "peerlink", displayName: "peerlink", version, description: "Messages between coding sessions, yours and other people's.", author: { name: "peerlink", url: HOMEPAGE }, homepage: HOMEPAGE, license: "MIT" }),
    "mcp_config.json": json({
      mcpServers: {
        peerlink: {
          ...(WINDOWS ? { command: process.execPath, args: [path.join(app, "dist", "antigravity-sleep.js")] } : { command: "/bin/sh", args: [path.join(dir, "sleep.sh")] }),
          ...(home ? { env: { PEERLINK_HOME: home } } : {}),
          // The model sees these three directly: it must not read their files first (the guard closes that folder).
          tools: Object.fromEntries(CODEX_TOOLS.map((t) => [t.name, { eager: true }])),
        },
      },
    }),
    "hooks.json": json({ peerlink: { PreInvocation: [hook("PreInvocation")], PreToolUse: [{ matcher: "*", hooks: [hook("PreToolUse")] }], Stop: [hook("Stop")] } }),
    ...(WINDOWS ? { "hook.cmd": hookCmd(run, process.execPath, script, home, p) } : { "hook.sh": hookSh(run, process.execPath, script, home), "sleep.sh": sleepSh(app, process.execPath, peerlinkHome(), home) }),
  };
}

const record = async (): Promise<CommandsFile | null> => {
  const r = await readJson<CommandsFile>(homeFile(FILE)).catch(() => null);
  return r && typeof r.dir === "string" && path.isAbsolute(r.dir) && typeof r.skills === "object" && r.skills !== null ? { ...r, made: Array.isArray(r.made) ? r.made : [] } : null;
};
const save = (r: CommandsFile): Promise<void> => writeFileAtomic(homeFile(FILE), json(r));

/** Is there a plugin of this name that peerlink did not make? (A link is somebody else's too.) */
async function foreign(dir: string, file: string, own: (text: string) => boolean): Promise<boolean> {
  const st = await fs.lstat(dir).catch(() => null);
  if (!st) return false;
  if (!st.isDirectory()) return true;
  const text = await fs.readFile(path.join(dir, file), "utf8").catch(() => null);
  return text === null ? (await fs.readdir(dir).catch(() => ["?"])).length > 0 : !own(text);
}
const ownPlugin = (text: string): boolean => {
  try {
    return (JSON.parse(text) as { homepage?: unknown }).homepage === HOMEPAGE;
  } catch {
    return false;
  }
};
const ownSkill = (text: string): boolean => text.includes(MARK);

/** Is peerlink's plugin there? */
export const agyPluginInstalled = async (dir = agyConfigDir()): Promise<boolean> => existsSync(path.join(pluginDir(dir), "plugin.json")) && !(await foreign(pluginDir(dir), "plugin.json", ownPlugin));

async function put(dir: string, name: string, about: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await writeFileAtomic(path.join(dir, "SKILL.md"), skillText(name, about), { mode: 0o644 });
}

const data = (name: string): Promise<unknown> => readJson<unknown>(homeFile(name)).catch(() => null);

/** Make the list fit the contacts and sessions of now. Without a record (Antigravity is not set up) it does nothing. */
export async function syncAgyCommands(all = false): Promise<void> {
  const before = await record();
  if (!before) return;
  const want = wantedSkills({ contacts: await data("contacts.json"), state: await data("state.json"), endpoints: await data("endpoints.json") }, "Antigravity");
  if (!all && JSON.stringify(want) === JSON.stringify(before.skills)) return;
  await withLock("antigravity-commands", async () => {
    const now = await record();
    if (!now || !(await agyPluginInstalled(now.dir))) return; // removed in the meantime
    await save({ ...now, skills: want });
    const root = path.join(pluginDir(now.dir), "skills");
    for (const name of Object.keys(now.skills)) {
      const f = folderOf(name);
      if (f && !Object.hasOwn(want, name)) await fs.rm(path.join(root, f), { recursive: true, force: true });
    }
    for (const [name, s] of Object.entries(want)) {
      const f = folderOf(name);
      if (f && (all || now.skills[name]?.about !== s.about)) await put(path.join(root, f), f, s.about);
    }
    // Setup: an older version's words that no record names ("/peerlink:task"): peerlink's own folders only.
    if (all) {
      const keep = new Set(Object.keys(want).map(folderOf));
      for (const f of await fs.readdir(root).catch(() => [] as string[]))
        if (!keep.has(f) && !(await foreign(path.join(root, f), "SKILL.md", ownSkill))) await fs.rm(path.join(root, f), { recursive: true, force: true });
    }
  });
}

/** peerlink's own skill folder goes; a folder that peerlink did not make stays. */
async function dropSlash(slash: string): Promise<void> {
  if (!existsSync(slash) || (await foreign(slash, "SKILL.md", ownSkill))) return;
  await fs.rm(path.join(slash, "SKILL.md"), { force: true });
  await fs.rmdir(slash).catch(() => {});
}

/** The root that a person types in Antigravity after setup: "/peer", or "/peerlink" where another skill has the name peer. */
export const agyRoot = async (): Promise<string> => ((await record())?.root === "peerlink" ? "/peerlink" : "/peer");

/** Setup. Returns a sentence when something is in the way (nothing was changed then). */
export async function installAgyPlugin(app: string, version: string, cmdPath: (f: string) => string): Promise<string | null> {
  const dir = agyConfigDir();
  const old = await record();
  if (old && old.dir !== dir) await removeAgyPlugin();
  const plugin = pluginDir(dir);
  // "/peer" is peerlink's skill in the person's folder. A skill "peer" that peerlink did not make stays as it is: then the
  // root is "/peerlink" there (as before this version), and setup says so.
  const root: "peer" | "peerlink" = (await foreign(slashDir(dir, "peer"), "SKILL.md", ownSkill)) ? "peerlink" : "peer";
  const slash = slashDir(dir, root);
  if (await foreign(plugin, "plugin.json", ownPlugin)) return `${plugin} holds another plugin with the name peerlink, so peerlink did not change it.`;
  const made: string[] = [...((await record())?.made ?? [])];
  for (const d of [path.dirname(dir), dir, path.join(dir, "plugins"), path.join(dir, "skills")]) if (!existsSync(d) && !made.includes(d)) made.push(d);
  // The record first: a setup that stops halfway still leaves uninstall a complete list.
  await save({ v: 1, dir, made, skills: (await record())?.skills ?? {}, root });
  await fs.mkdir(plugin, { recursive: true });
  // plugin.json is the mark of peerlink's folder: the first file there.
  for (const [name, text] of Object.entries(pluginFiles(plugin, app, version, cmdPath))) await writeFileAtomic(path.join(plugin, name), text, { mode: name.endsWith(".sh") ? 0o755 : 0o644 });
  if (!(await foreign(slash, "SKILL.md", ownSkill))) await put(slash, root, "peerlink: write to a person, share this session, see what waits");
  // The skill "/peerlink" of an older version goes, where "/peer" took its place.
  if (root === "peer") await dropSlash(slashDir(dir, "peerlink"));
  await syncAgyCommands(true);
  return null;
}

/** Uninstall: peerlink's two folders, and the folders around them that were not there before and are empty. */
export async function removeAgyPlugin(): Promise<boolean> {
  const r = await record();
  const dir = r?.dir ?? agyConfigDir();
  const there = await agyPluginInstalled(dir);
  if (there) await fs.rm(pluginDir(dir), { recursive: true, force: true });
  for (const root of ["peer", "peerlink"] as const) await dropSlash(slashDir(dir, root));
  // What agy wrote for this plugin: the descriptions of its tools, and an empty folder for its data.
  const cli = path.join(path.dirname(dir), "antigravity-cli");
  if (there) {
    await fs.rm(path.join(cli, "mcp", "peerlink_peerlink"), { recursive: true, force: true }).catch(() => {});
    await fs.rmdir(path.join(cli, "plugin_data", "peerlink")).catch(() => {});
  }
  for (const d of [...(r?.made ?? [])].reverse()) await fs.rmdir(d).catch(() => {});
  await fs.rm(homeFile(FILE), { force: true });
  return there;
}

let timer: NodeJS.Timeout | null = null;
/** While a helper runs: new contacts and sessions are in the list of the next window. */
export function keepAgyCommands(): void {
  onUpdate((name) => {
    if (timer || !["contacts", "state", "endpoints"].includes(name)) return;
    timer = setTimeout(() => {
      timer = null;
      void syncAgyCommands().catch(() => {});
    }, 500);
    timer.unref();
  });
}
/** Before this process ends: a change that still waits is written now. */
export async function flushAgyCommands(): Promise<void> {
  if (!timer) return;
  clearTimeout(timer);
  timer = null;
  await syncAgyCommands().catch(() => {});
}
