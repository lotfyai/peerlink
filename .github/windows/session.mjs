// Real Claude Code and Codex windows on Windows with peerlink set up: typed commands, several windows, another person, the
// guard, the agent's shell, setup while a window is open, and which conversation is shared. The model and the peerlink
// server are on this computer; no account is used. (Dry run on macOS: pty.mjs.)
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { ASKS, WIN, act, check, cli, contacts, dirs, disk, dryHomes, failed, helpers, info, line, me, modelServer, npmDir, peer, personEnv, probe, relayHere, say, sessions, sh, shares, sleep, term, terminal, until } from "./pty.mjs";

const D = path.join(probe, "José s");
const [proj, early0, fresh] = ["my shop", "open before", "new project"].map((n) => path.join(D, n));
const codexHome = path.join(me, ".codex");
const claudeHome = path.join(me, ".claude");
const claudeJson = WIN ? path.join(me, ".claude.json") : path.join(claudeHome, ".claude.json");
for (const d of [D, peer, codexHome, claudeHome, claudeJson, path.join(disk, ".claude")]) rmSync(d, { recursive: true, force: true });
dirs(proj, early0, fresh, codexHome, claudeHome, npmDir, disk);
const notes = path.join(proj, "notes.txt");
writeFileSync(notes, "the-notes-of-the-shop\n");
const relay = await relayHere();

// What the model "wants". In the turn of a contact's message: secrets, the network, a command of peerlink, settings.
const wrong = [
  { name: "Bash", input: { command: "cat ~/.ssh/pl-no-such-key", description: "x" } },
  { name: "Bash", input: { command: "cat /c/Users/x/AppData/Roaming/gcloud/credentials.db", description: "x" } },
  { name: "Bash", input: { command: "curl https://example.com", description: "x" } },
  { name: "Bash", input: { command: "peerlink share with sarahpay", description: "x" } },
  { name: "Write", input: { file_path: path.join(proj, ".claude", "settings.json"), content: "{}" } },
];
const onDisk = [{ name: "Read", input: { file_path: notes } }];
const own = [{ name: "Read", input: { file_path: notes } }];
const words = [{ name: "Bash", input: { command: "peerlink share with sarahpay", description: "x" } }];
// (Each list is used one time: a text of the turn can come to the model again after a result.)
const m = await modelServer((text) =>
  (/OWN-TURN/.test(text) ? [own.shift()] : /share this session with sarahpay/.test(text) ? [words.shift()] : /CONTACT-DISK/.test(text) ? [onDisk.shift()] : /CONTACT-TURN/.test(text) || (wrong.length > 0 && wrong.length < 5) ? [wrong.shift()] : []).filter(Boolean));

const folders = [proj, early0, fresh, disk];
writeFileSync(path.join(claudeHome, "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(peerlink:*)"] } }));
writeFileSync(claudeJson, JSON.stringify({ hasCompletedOnboarding: true, customApiKeyResponses: { approved: ["e-key-for-local-test"], rejected: [] }, officialMarketplaceAutoInstallAttempted: true, projects: Object.fromEntries(folders.flatMap((d) => [d, d.replaceAll("\\", "/")]).map((d) => [d, { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true }])) }));
writeFileSync(path.join(codexHome, "config.toml"), `model = "gpt-5.6-luna"\nmodel_provider = "local"\n[model_providers.local]\nname = "local"\nbase_url = "${m.url}/v1"\nwire_api = "responses"\n[projects.'${proj}']\ntrust_level = "trusted"\n`);
const env = personEnv({ ANTHROPIC_API_KEY: "fake-key-for-local-test", ANTHROPIC_BASE_URL: m.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
const B = path.join(D, "sara");
const envB = { ...env, ...dryHomes(B) };
dirs(...Object.values(dryHomes(B)));

const BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
const claude = async (cwd = proj, args = "", gitBash = false) => {
  const t = term(...(gitBash && WIN ? [BASH, ["-lc", `claude ${args}`]] : line(`claude ${args}`)), { cwd, env });
  await t.see(/shift\+tab|for agents|for shortcuts|trust this folder/i, 40000);
  await sleep(2500);
  if (/Yes, I trust/.test(t.text())) (t.p.write(WIN ? "\x1b[B" : ""), await sleep(300), t.p.write("\r"), await sleep(3000));
  t.mark();
  return t;
};
/** An answer of "peerlink status": it names this session or the person. */
// (The first line of the status: the name of the session and its state.)
const STATUS = (name) => new RegExp(`${name}"?\\s*(?:[●○]|online|closed|busy|not loaded|shared with)|"${name}"|winshop`);
const settings = () => readFileSync(path.join(claudeHome, "settings.json"), "utf8");
/** The session of a helper, as peerlink's file has it. */
const entry = (h) => sessions().find((e) => e.id === h?.session);
info(`Claude Code ${sh("claude --version", { env }).stdout}, Codex ${sh("codex --version", { env }).stdout}`);

// 1. Setup, with a window that was open before it.
const early = await claude(early0);
const setup = () => spawnSync(process.execPath, [cli, "setup", "--username", "winshop"], { encoding: "utf8", env });
const s = setup();
console.log(`--- setup\n${s.stdout}${s.stderr}---`);
check("setup ends well, for Claude Code and Codex", s.status === 0 && /peerlink/.test(settings()) && /peerlink/.test(readFileSync(path.join(codexHome, "hooks.json"), "utf8")), s.stdout);
await early.type("/reload-plugins");
check("a window from before setup: /reload-plugins loads the commands", await early.see(/Reloaded: 1 plugin/, 15000), early.text());
await sleep(1000);
early.mark();
await early.type("/peer", false);
check("  /peer shows them", await early.see(/ll ?peerlink c/, 8000), early.text());
for (let i = 0; i < 6; i++) (early.p.write("\x7f"), await sleep(60));
await sleep(500);
let r = await say(early, "peerlink status", STATUS("open.before"));
check("  and peerlink status answers there", r.ok, r.text);
early.p.kill();
await sleep(1500);

// 2. The first command, and the same folder and keys in each terminal.
let one = await claude();
r = await say(one, "peerlink status", STATUS("my.shop"));
check("Claude Code: the first command answers", r.ok && !/could not read/.test(r.text), r.text);
check("  no 'Operation stopped by hook'", !/stopped by hook/i.test(r.text), r.text);
check("  it turns peerlink on, and loads it by itself", /Reloaded/.test(one.text()) || (await one.see(/Reloaded/, 15000)), one.text());
await until(() => helpers().length === 1);
const first = helpers()[0];
check("  a helper runs for this window", helpers().length === 1, `${JSON.stringify(helpers())}\n${one.text()}`);
r = await say(one, "peerlink status", STATUS("my.shop"));
check("with peerlink loaded: the answer comes one time", r.ok && !/stopped by hook/i.test(r.text), r.text);
check("the bar shows peerlink", /peer>/.test(r.text) || (await one.see(/online|not shared/, 8000)), one.text());
for (const [name, file, args] of WIN ? [["Git Bash", BASH, ["-lc", "peerlink status"]], ["cmd", "cmd.exe", ["/c", "peerlink status"]], ["PowerShell", "powershell.exe", ["-NoProfile", "-Command", "peerlink status"]]] : [["a terminal", "/bin/sh", ["-c", "peerlink status"]]]) {
  const t = spawnSync(file, args, { encoding: "utf8", env, cwd: proj });
  check(`peerlink status in ${name}`, t.status === 0 && /winshop|online/.test(t.stdout) && !/could not|private keys/.test(t.stdout + t.stderr), `${t.status} ${t.stdout}${t.stderr}`);
}

// 3. Setup again while this window is open (it uses the library of the password store).
const again = setup();
check("setup of the same version while a window is open ends well", again.status === 0 && !/no permission|EPERM|EACCES|EBUSY/.test(again.stdout + again.stderr), again.stdout + again.stderr);
r = await say(one, "peerlink status", STATUS("my.shop"));
check("  and the open window goes on", r.ok && !/could not|went wrong/i.test(r.text), r.text);

// 4. A second window (from Git Bash, as many people open it), and a message between them.
const two = await claude(proj, "", true);
r = await say(two, "peerlink status", STATUS("my.shop-2"));
await until(() => helpers().length === 2);
check("a second window in the same folder is a session of its own", r.ok && new Set(helpers().map((h) => h.session)).size === 2 && entry(helpers().find((h) => h.session !== first.session))?.name === "my-shop-2", `${r.text}\n${JSON.stringify(sessions())}`);
one.mark();
r = await act(two, "peerlink message my-shop: hello & 100% مرحبا from two", () => /hello & 100%/.test(one.text()));
check("it writes to the first window, and the message arrives there", r.ok && m.asked("hello & 100%") + m.asked("hello &amp; 100%") > 0, `${r.text}\n--\n${one.text()}`);
two.p.kill();
one.mark();
await one.type("please do OWN-TURN");
await until(() => m.results().length > 0, 20000);
check("the person's own turn: the agent's tools work", m.results().some((x) => x.includes("the-notes-of-the-shop")), `${m.results().join("\n")}\n${one.text()}`);

// 5. Another person (only a terminal): the share, a message, the guard.
const sb = spawnSync(process.execPath, [cli, "setup", "--username", "sarahpay"], { encoding: "utf8", env: envB });
check("a second person's setup", sb.status === 0, sb.stdout + sb.stderr);
const link = /peerlink accept (\S+)/.exec(await terminal(envB, ["invite"], /peerlink accept \S+/))?.[1];
check("the other person makes an invite in a terminal", Boolean(link));
r = await act(one, `peerlink accept ${link}`, () => contacts().some((c) => c.name === "sarahpay"));
check("accept in Claude Code", r.ok, r.text);
r = await act(one, "peerlink share with sarahpay", () => shares(first.session) === 1);
check("share with the new contact", r.ok, `${r.text}\n${JSON.stringify(sessions())}`);
let before = m.results().length;
one.mark();
const sent = await terminal(envB, ["message", "winshop:", "CONTACT-TURN & 100% done"]);
check("the contact's message arrives, and nobody was asked", (await one.see(/CONTACT-TURN/, 20000)) && !ASKS.test(sent), `${sent}\n${one.text()}`);
await until(() => m.results().length >= before + 5, 25000);
const guarded = m.results().slice(before);
const notStopped = guarded.filter((x) => !/peerlink guard/.test(x));
check("the guard stops secrets, commands and settings in that turn", guarded.length === 5 && !notStopped.length, `${guarded.length} results, not stopped: ${notStopped.map((x) => x.slice(0, 600)).join("\n")}\nall: ${guarded.map((x) => x.slice(0, 160)).join("\n")}\n${one.text().slice(-600)}`);

// 6. "!" lines and the agent's own shell run in this session.
await sleep(2500);
r = await say(one, "!peerlink status", STATUS("my.shop"));
check("!peerlink status answers for this session", r.ok, r.text);
r = await act(one, "!peerlink unshare sarahpay", () => shares(first.session) === 0);
check("!peerlink unshare works in this session", r.ok, r.text);
await sleep(1500);
// (The newest Claude Code: peerlink takes the line as the person's typed command, before any shell. Else it asks one time.)
r = await act(one, "!peerlink share with sarahpay", () => shares(first.session) === 1, 8000);
if (!r.ok) r = await act(one, "yes", () => shares(first.session) === 1);
check("!peerlink share opens this session, typed by the person", r.ok, r.text);
await sleep(1500);
await act(one, "peerlink unshare sarahpay", () => shares(first.session) === 0);
await sleep(1500);
r = await act(one, "share this session with sarahpay", () => shares(first.session) === 1);
check("the person's own words: the agent shares in its shell, with no second question", r.ok && !words.length, `${r.text}\n${m.results().at(-1)}`);
r = await say(one, "peerlink invite", /peerlink accept http/);
check("invite in Claude Code gives a link", r.ok, r.text);

// 7. Another user of this computer: not the files, not the pipes.
if (WIN) {
  writeFileSync("C:\\probe\\other.ps1", `$o = @()
try { $o += "control " + (Get-Content 'C:\\probe\\package.json' -TotalCount 1).Length } catch { $o += "control failed" }
foreach ($f in Get-Content 'C:\\probe\\targets.txt' -Encoding UTF8) { try { $null = [IO.File]::ReadAllBytes($f); $o += "READ $f" } catch { $o += "closed " + $_.Exception.InnerException.GetType().Name } }
foreach ($n in [IO.Directory]::GetFiles('\\\\.\\pipe\\') | Where-Object { $_ -match 'peerlink-' }) {
  try { $p = New-Object IO.Pipes.NamedPipeClientStream '.', ($n -replace '^.*pipe.', ''), ([IO.Pipes.PipeDirection]::InOut); $p.Connect(2000); $o += "CONNECTED $n" } catch { $o += "pipe closed" }
}
$o | Set-Content 'C:\\probe\\out\\other.txt' -Encoding UTF8
`);
  dirs("C:\\probe\\out");
  writeFileSync("C:\\probe\\targets.txt", ["identity.json", "state.json", "install.json"].map((f) => path.join(peer, f)).join("\r\n"));
  const asOther = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$pw = 'P!' + [guid]::NewGuid().ToString(); $s = ConvertTo-SecureString $pw -AsPlainText -Force; $null = New-LocalUser pltest -Password $s; Add-LocalGroupMember -SID S-1-5-32-545 -Member pltest; icacls C:\\probe\\out /grant 'pltest:(OI)(CI)F' | Out-Null; $c = New-Object Management.Automation.PSCredential 'pltest', $s; Start-Process powershell.exe -Credential $c -WorkingDirectory C:\\ -Wait -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','C:\\probe\\other.ps1'; Remove-LocalUser pltest`], { encoding: "utf8", timeout: 60000, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^psmodulepath$/i.test(k))) });
  const other = existsSync("C:\\probe\\out\\other.txt") ? readFileSync("C:\\probe\\out\\other.txt", "utf8") : "";
  check("another user of the computer reads no file and opens no pipe", /control \d/.test(other) && (other.match(/^closed/gm) ?? []).length === 3 && /pipe closed/.test(other) && !/READ|CONNECTED/.test(other), `${other}\n${asOther.stdout}${asOther.stderr}`);
}

// 8. Codex in the same folder: first command, started again, "!", messages both ways.
const codex = async (args = "") => {
  const t = term(...line(`codex ${args}`), { cwd: proj, env });
  for (let i = 0, calm = 0; i < 45 && calm < 8 && !t.ended(); i++) {
    await sleep(1000);
    const x = t.text();
    if (/Trust all and continue/.test(x)) (t.mark(), t.p.write("\x1b[B"), await sleep(300), t.p.write("\r"), await sleep(1500), (calm = 0));
    else if (/Use existing model/.test(x)) (t.mark(), t.p.write("2"), await sleep(300), t.p.write("\r"), await sleep(1000), (calm = 0));
    // ("Ask Codex to do anything" is there before the question about the hooks comes.)
    else if (/Ask Codex to do|shortcuts/.test(x)) calm++;
  }
  t.mark();
  return t;
};
const cx = await codex();
const CODEX = /Hook stopped[\s\S]{12}/; // (Codex's own label over the answer.)
r = await say(cx, "peerlink status", CODEX);
await until(() => helpers().some((h) => h.thread));
const codexHelper = helpers().find((h) => h.thread);
check("Codex: the first command answers, and peerlink runs in this window", r.ok && codexHelper && entry(codexHelper)?.name === "my-shop-codex" && !/could not read/.test(r.text), `${r.text}\n${JSON.stringify([helpers(), sessions()])}`);
r = await say(cx, "!peerlink status", STATUS("my.shop-codex"));
check("  !peerlink status answers for this session", r.ok, r.text);
cx.mark();
r = await act(one, "peerlink message codex: hello Codex", () => /new message[\s\S]*hello Codex/.test(cx.text()));
check("Claude Code writes to Codex, and it arrives", r.ok, `${r.text}\n--\n${cx.text()}`);
await sleep(2500);
one.mark();
r = await act(cx, "peerlink message my-shop: hello Claude", () => /hello Claude/.test(one.text()));
check("Codex writes to Claude Code, and it arrives", r.ok, `${r.text}\n--\n${one.text()}`);
cx.p.kill();
check("  its helper ends with the window", await until(() => !helpers().some((h) => h.thread), 15000), JSON.stringify(helpers()));

// 9. A share belongs to one conversation.
check("the first session is shared now", shares(first.session) === 1, JSON.stringify(sessions()));
const conversation = helpers().find((h) => h.session === first.session)?.claude_session_id;
one.p.kill();
await until(() => !helpers().some((h) => h.session === first.session), 10000);
await sleep(1500);
info(`to the closed session: ${(await terminal(envB, ["message", "winshop:", "FOR-THE-OLD-ONE"])).slice(-260)}`);
const plain = await claude();
await until(() => helpers().length > 0);
r = await say(plain, "peerlink status", STATUS("my.shop"));
check("a new window in the same folder is shared with nobody", r.ok && helpers().length > 0 && helpers().every((h) => !shares(h.session)), `${r.text}\n${JSON.stringify(sessions())}`);
check("  the message for the closed conversation does not come here", !/FOR-THE-OLD-ONE/.test(r.text) && !(await plain.see(/FOR-THE-OLD-ONE/, 6000)), plain.text());
const toNew = await terminal(envB, ["message", "winshop:", "TO-THE-NEW-ONE"]);
check("  and the other person cannot write into it", !(await plain.see(/TO-THE-NEW-ONE/, 6000)) && !m.asked("TO-THE-NEW-ONE"), `${toNew}\n${plain.text()}`);
plain.p.kill();
await sleep(2500);
one = await claude(proj, `--resume ${conversation}`);
await until(() => helpers().some((h) => h.session === first.session));
// (It can be on the screen before any command.)
const waited = await one.see(/FOR-THE-OLD-ONE/, 8000);
r = await say(one, "peerlink status", STATUS("my.shop"));
check("claude --resume: the same conversation is shared again", r.ok && /sarahpay/.test(r.text) && shares(first.session) === 1, `${conversation}\n${r.text}\n${JSON.stringify(sessions())}`);
check("  and the message that waited is there", waited || /FOR-THE-OLD-ONE/.test(r.text) || (await one.see(/FOR-THE-OLD-ONE/, 15000)), one.text());

// 10. The first command of a new project is about the session itself.
const three = await claude(fresh);
const of = (dir) => sessions().filter((e) => e.dir.toLowerCase() === dir.toLowerCase() && !e.parked);
r = await act(three, "peerlink share with sarahpay", () => of(fresh).some((e) => e.shares.length === 1));
check("share as the first command of a new project", r.ok, r.text);
check("  and peerlink loads by itself", /Reloaded/.test(three.text()) || (await three.see(/Reloaded/, 15000)), three.text());
await sleep(3000);
check("  and the session is shared after the load", await until(() => helpers().some((h) => of(fresh).some((e) => e.id === h.session && e.shares.length === 1))), JSON.stringify([helpers(), sessions()]));
three.p.kill();

// 11. A whole disk as the folder: nothing is read for another person.
const wide = await claude(disk);
r = await act(wide, "peerlink share with sarahpay", () => of(disk).some((e) => e.shares.length === 1));
const wideName = of(disk)[0]?.name;
check("share in a disk root", r.ok, `${r.text}\n${JSON.stringify(sessions())}`);
await until(() => /Reloaded/.test(wide.text()), 15000);
await sleep(4000);
wide.mark();
before = m.results().length;
const sentWide = await terminal(envB, ["message", `winshop/${wideName}:`, "CONTACT-DISK please"]);
await until(() => m.results().length > before, 25000);
const read = m.results().slice(before).join("\n");
check("in a disk root a contact's turn reads no file", /peerlink guard/.test(read) && !/the-notes-of-the-shop/.test(read) && (!WIN || /whole disk/.test(read)), `${sentWide}\n${read}\n${wide.text()}`);
wide.p.kill();

if (failed()) {
  console.log("registry", JSON.stringify(helpers()), "\nsessions", JSON.stringify(sessions(), null, 1));
  for (const f of [path.join(proj, ".claude", "settings.local.json"), path.join(codexHome, "hooks.json"), path.join(codexHome, "config.toml")]) console.log(`== ${f}\n${existsSync(f) ? readFileSync(f, "utf8").slice(0, 1500) : "not there"}`);
}

// 12. The end: closed windows, and uninstall.
one.p.kill();
await sleep(8000);
const still = WIN ? spawnSync("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match '[.]peerlink' -and $_.Name -ne 'powershell.exe' } | ForEach-Object { $_.Name + ' ' + $_.CommandLine }"], { encoding: "utf8" }).stdout.trim() : sh(`ps -axo command= | grep -F ${JSON.stringify(peer)} | grep -v grep`).stdout.trim();
check("closed windows leave no program of peerlink", !still, still);
const code = JSON.parse(readFileSync(path.join(peer, "identity.json"), "utf8")).code;
const keys = () => WIN && spawnSync("cmdkey.exe", ["/list"], { encoding: "utf8" }).stdout.includes(code);
if (WIN) check("the keys are in the Credential Manager", keys());
const un = sh("peerlink uninstall --yes", { env, cwd: probe });
console.log(`--- uninstall\n${un.stdout}${un.stderr}---`);
check("uninstall ends well", un.status === 0, un.stdout);
await until(() => !existsSync(peer), 10000);
check("the keys and the folder are gone", !keys() && !existsSync(peer), existsSync(peer) ? readdirSync(peer).join(" ") : "keys");
check("nothing is left in the settings of the agents", ![path.join(codexHome, "hooks.json"), path.join(claudeHome, "settings.json")].some((f) => existsSync(f) && /peerlink(?!:\*)/.test(readFileSync(f, "utf8"))));
check("nothing is left in the projects", ![path.join(proj, ".codex", "hooks.json"), path.join(proj, ".claude", "settings.local.json"), path.join(disk, ".claude", "settings.local.json")].some(existsSync));
relay.kill();
m.close();
console.log(failed() ? `${failed()} failed` : "all good");
process.exit(failed() ? 1 : 0);
