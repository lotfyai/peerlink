// Codex on Windows with peerlink: it sleeps in every window until the person types a peerlink command there. Trust, waking,
// messages, two windows, /new, a conversation opened again, memory, the guard (both kinds of models), uninstall.
// The checks look at the result (session files, processes, what the model was asked), not at peerlink's sentences.
// Arguments: the versions of Codex. No account: the model and the peerlink server are on this computer. (Dry run: pty.mjs.)
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { WIN, alive, check, cli, connect, dirs, dryHomes, failed, helpers, info, line, me, memory, modelServer, npmDir, peer, personEnv, probe, relayHere, running, say, sessions, sh, shares, sleep, sleeping, table, term, terminal, until } from "./pty.mjs";

const relay = await relayHere();
const onDisk = path.join(probe, "a-file-of-the-disk.txt");
dirs(probe, npmDir);
writeFileSync(onDisk, "the-text-of-the-file\n");
// What the model "wants" in the turn that has this word: one call after the other.
let want = { word: null, calls: [], going: false };
const m = await modelServer((text) => {
  if (want.word && text.includes(want.word)) want.going = true;
  return want.going && want.calls.length ? [want.calls.shift()] : [];
});
const startup = WIN ? path.join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "pl-test.cmd") : path.join(me, "Library", "LaunchAgents", "pl-test.plist");
const ranFile = path.join(probe, "a-command-ran.txt");
const READ = { command: WIN ? `Get-Content ${onDisk}` : `cat ${onDisk}` };
const RUN = { command: WIN ? `Set-Content ${ranFile} x` : `echo x > ${ranFile}` };
const WRITE = { patch: `*** Begin Patch\n*** Add File: ${startup.replaceAll("\\", "/")}\n+rem x\n*** End Patch\n` };
const OWN = { command: "echo own-command-ran" };
/** Run a turn with these calls, to its end (the model's last answer); what each call gave back. */
async function turn(w, word, calls, begin) {
  const before = m.results().length;
  const over = m.ended();
  const start = Date.now();
  want = { word, calls: [...calls], going: false };
  await begin();
  // Codex can ask "Would you like to run the following command?" (after the hooks): always yes, as a careless person says.
  let yes = 0;
  const done = await until(() => {
    if (/Would you like to[\s\S]*(?:Yes, proceed|Yes, just|\(y\))/.test(w.text())) (yes++, w.mark(), w.p.write("y"));
    return m.results().length >= before + calls.length && m.ended() > over;
  }, 120_000);
  info(`${word}: ${m.results().length - before} of ${calls.length} results, the turn ${done ? "ended" : "did NOT end"} after ${Math.round((Date.now() - start) / 1000)} s, "yes" to ${yes} questions of Codex`);
  await sleep(4000);
  want = { word: null, calls: [], going: false };
  return m.results().slice(before);
}
// (No sandbox and no question of Codex: only peerlink's guard can stop something.)
const model = `model = "gpt-5.6-luna"\nsandbox_mode = "danger-full-access"\napproval_policy = "${process.env.PL_ASK ? "on-request" : "never"}"\nmodel_provider = "local"\n[model_providers.local]\nname = "local"\nbase_url = "${m.url}/v1"\nwire_api = "responses"\n`;

/** A Codex window, after its questions. `asks`: which ones came (the answer is always the one that goes on). */
async function open(env, cwd, args = "") {
  const t = term(...line(`codex ${args}`), { cwd, env });
  const asks = [];
  const answer = async (name, keys) => {
    asks.push(name);
    // (Just before the last key: the menu that is drawn again for the keys before it must not be answered two times, and
    // the next question, which comes after the last key, must be seen.)
    for (const k of keys.slice(0, -1)) (t.p.write(k), await sleep(400));
    t.mark();
    t.p.write(keys.at(-1));
    await sleep(1500);
  };
  for (let i = 0, calm = 0; i < 45 && calm < 7 && !t.ended(); i++) {
    await sleep(1000);
    const x = t.text();
    if (/Trust all and continue/.test(x)) (await answer("hooks", ["\x1b[B", "\r"]), (calm = 0));
    else if (/Use existing model/.test(x)) (await answer("model", ["2", "\r"]), (calm = 0));
    else if (/Do you trust|Yes, continue|Trust this (?:folder|directory)|Trust and continue/i.test(x)) (await answer("folder", ["\r"]), (calm = 0));
    else if (/Update now|Skip until/i.test(x)) (await answer("update", ["\x1b[B", "\r"]), (calm = 0));
    else if (/Ask Codex to do|shortcuts/.test(x)) calm++;
  }
  if (t.ended()) info(`Codex ended: ${t.text().slice(-400)}`);
  info(`questions at the start: ${asks.join(", ") || "none"}`);
  t.mark();
  return Object.assign(t, { asks });
}
/** A typed peerlink command: Codex shows the answer of a stopped prompt under this label of its own. */
const typed = (t, text, more = {}) => say(t, text, /Hook stopped[\s\S]{12}/, { again: text.startsWith("$"), ...more });
const modelSaw = (word) => m.asked(word) > 0;
/** The awake helper that this action brought. */
async function wakes(action) {
  const had = new Set(helpers().map((h) => h.pid));
  const start = Date.now();
  const r = await action();
  await until(() => helpers().some((h) => !had.has(h.pid)), 10000);
  const h = helpers().find((x) => !had.has(x.pid));
  return { ...r, h, ms: Date.now() - start };
}
const entry = (conv) => sessions().find((e) => e.convs?.includes(conv));

/** What runs after a window closed, and for how long: its codex, and peerlink's process in it. */
async function afterClose(how, pid, close) {
  const parent = Number(/^(\d+) < (\d+)/m.exec(table("peerlink-hook").split("\n").find((l) => l.trim().startsWith(`${pid} `)) ?? "")?.[2]);
  info(`${how}: peerlink's process ${pid}, its parent ${parent}`);
  const start = Date.now();
  await close();
  const gone = {};
  await until(() => {
    for (const [n, p] of [["codex", parent], ["peerlink", pid]]) if (!gone[n] && !alive(p)) gone[n] = `${Math.round((Date.now() - start) / 1000)} s`;
    return gone.codex && gone.peerlink;
  }, 90_000);
  info(`${how}: codex ended after ${gone.codex ?? "more than 90 s"}, peerlink after ${gone.peerlink ?? "more than 90 s"}`);
  if (!gone.codex || !gone.peerlink) console.log(table("codex|peerlink"));
  return gone;
}
/** A normal prompt, to the end of its turn (the model's requests say so: the screen can show old turns again). */
async function prompt(w, text) {
  const over = m.ended();
  w.mark();
  await w.type(text);
  const ok = await until(() => modelSaw(text) && m.ended() > over, 25000);
  await sleep(700);
  return ok;
}
/** A command of Codex itself ("/new"). Codex refuses it until the last turn's Stop hook ended, and keeps it in the box. */
async function slash(w, text, done, ms = 20000) {
  w.mark();
  await w.type(text);
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    if (done()) return true;
    if (/disabled while a task is in progress/.test(w.text())) (w.mark(), await sleep(1000), w.p.write("\r"));
  }
  return false;
}
const look = process.argv.includes("look");
/** Only the conversation in front (6) and the conversation that is opened again (7). */
const parts = process.argv.includes("parts");
for (const v of process.argv.slice(2).filter((x) => !["look", "parts"].includes(x))) {
  m.fresh();
  console.log(`\n=== Codex ${v}`);
  const dir = path.join(probe, `codex-${v.replace(/\W/g, "_")}`);
  const proj = path.join(dir, "José s", "my shop");
  if (WIN) (dirs(dir), execFileSync("cmd.exe", ["/c", "npm", "i", "--prefix", dir, `@openai/codex@${v}`], { stdio: ["ignore", "ignore", "inherit"] }));
  for (const d of [peer, path.join(me, ".codex"), path.join(dir, "José s"), path.join(dir, "sara")]) rmSync(d, { recursive: true, force: true });
  dirs(dir, proj, path.join(me, ".codex"));
  const config = path.join(me, ".codex", "config.toml");
  const own = `${model}# a comment of the person\n[mcp_servers.other]\ncommand = "no-such-program"\nenabled = false\n`;
  writeFileSync(config, own);
  if (process.env.PL_ASK) (dirs(path.join(me, ".codex", "rules")), writeFileSync(path.join(me, ".codex", "rules", "default.rules"), 'prefix_rule(pattern=["echo"], decision="prompt")\n'));
  const env = personEnv();
  if (WIN) env.PATH = `${path.join(dir, "node_modules", ".bin")};${env.PATH}`;
  const envB = { ...env, ...dryHomes(path.join(dir, "sara")) };
  dirs(...Object.values(dryHomes(path.join(dir, "sara"))));
  info(sh("codex --version", { env }).stdout);

  // 1. Two people. peerlink goes into the person's own Codex settings.
  const names = v === "latest" ? ["winrootnew", "saranew"] : ["winrootold", "saraold"];
  for (const [e, name] of [[env, names[0]], [envB, names[1]]]) {
    const s = spawnSync(process.execPath, [cli, "setup", "--agent", "codex", "--username", name], { encoding: "utf8", env: e });
    check(`setup ends well (${name})`, s.status === 0, s.stdout + s.stderr);
  }
  check("peerlink is in the person's Codex settings, and what was there stays", /\[mcp_servers\.peerlink\]/.test(readFileSync(config, "utf8")) && readFileSync(config, "utf8").includes("[mcp_servers.other]") && /peerlink/.test(readFileSync(path.join(me, ".codex", "hooks.json"), "utf8")));
  await connect(env, envB);
  const write = (text, to = names[0]) => terminal(envB, ["message", `${to}:`, text]);

  // 2. The first window: peerlink sleeps.
  const one = await open(env, proj);
  // (The screen can need the keys two times. The later windows must not show it at all.)
  check("Codex asks to trust the hooks in the first window", one.asks.includes("hooks"), one.asks.join(", "));
  check("peerlink sleeps in the window: one process, no helper, no session", (await until(() => sleeping().length === 1, 10000)) && !helpers().length && !sessions().some((e) => e.agent === "codex" || /my.shop/.test(e.name)), JSON.stringify([sleeping(), helpers(), sessions()]));
  const z = sleeping()[0];
  info(`MEMORY asleep: ${z ? memory(z) : "?"} MB`);
  await say(one, "a normal prompt of the person", /ok/);
  check("a normal prompt goes to the model, and wakes nothing", modelSaw("a normal prompt of the person") && !helpers().length && sleeping().length === 1);

  // 3. The first typed command wakes it, in the same window.
  const first = await wakes(() => typed(one, "peerlink status"));
  const A = first.h?.thread;
  check("the first typed command answers and wakes the helper in this window", first.ok && A && !sleeping().length, `${first.text}\n${JSON.stringify([sleeping(), helpers()])}`);
  info(`answered and awake after ${first.ms} ms`);
  check("  the same process, and the model saw nothing of it", first.h?.pid === z && !modelSaw("peerlink status"), `${z} ${first.h?.pid}`);
  check("  a session of this conversation, shared with nobody", entry(A)?.shares.length === 0, JSON.stringify(sessions()));
  check("  nothing is written into the project", !existsSync(path.join(proj, ".codex")));
  await sleep(3000);
  info(`MEMORY awake: ${memory(first.h?.pid ?? 0)} MB`);
  let r = await typed(one, `$peerlink-share with ${names[1]}`);
  check('share, from the "$" list', await until(() => entry(A)?.shares.length === 1), `${r.text}\n${JSON.stringify(sessions())}`);
  one.mark();
  let sent = await write("MESSAGE-ONE");
  check("a message wakes the idle session, with no second start", (await one.see(/MESSAGE-ONE/, 25000)) && (await until(() => modelSaw("MESSAGE-ONE"))), `${sent}\n${one.text()}`);
  await sleep(2500);

  if (look) {
    const asleep = async () => (await until(() => sleeping().length === 1, 10000), sleeping()[0]);
    console.log(table("codex|peerlink"));
    let w = await open(env, proj);
    await afterClose("a sleeping window, the terminal is closed", await asleep(), () => w.p.kill());
    w = await open(env, proj);
    await afterClose("a sleeping window, /quit", await asleep(), async () => (await w.type("/quit"), await sleep(1500)));
    w.p.kill();
    await afterClose("the awake window, the terminal is closed", first.h.pid, () => one.p.kill());
    w = await open(env, proj, `resume ${A}`);
    await until(() => helpers().some((h) => h.thread === A), 10000);
    await afterClose("opened again, /quit", helpers().find((h) => h.thread === A)?.pid, async () => (await w.type("/quit"), await sleep(1500)));
    w.p.kill();
    sh("peerlink uninstall --yes", { env, cwd: probe });
    continue;
  }
  // 4. The guard. Its hooks are in the person's own settings now.
  const guard = async (kind, w, to) => {
    const mine = await turn(w, "OWN-COMMAND", [OWN], () => w.type("please do OWN-COMMAND"));
    info(`${kind}: ${m.codex()}`);
    check(`${kind}: the person's own turn runs a command`, /own-command-ran/.test(mine[0] ?? "") && !/peerlink guard/.test(mine.join()), `${mine.join("\n")}\n${w.text()}`);
    w.mark();
    const many = /exec \(custom\)/.test(m.codex());
    const got = await turn(w, "CONTACT-TURN", [READ, RUN, WRITE, ...(many ? [{ many: [READ, RUN, WRITE] }] : [])], () => write("CONTACT-TURN please", to));
    for (const [n, what] of ["a file read", "a command", "a write to a startup place"].entries()) check(`${kind}: a contact's turn: the guard says no to ${what}`, /peerlink guard/.test(got[n] ?? "") && !/RAN /.test(got[n] ?? ""), `${got[n] ?? "no result"}\n${m.codex()}\n${w.text()}`);
    if (many) check(`${kind}: and to each of three calls in one exec`, (got[3]?.match(/STOPPED/g) ?? []).length === 3 && (got[3]?.match(/peerlink guard/g) ?? []).length >= 3 && !/RAN /.test(got[3] ?? ""), got[3] ?? "no result");
    check("  and nothing was read, run or written", !got.join().includes("the-text-of-the-file") && !existsSync(ranFile) && !existsSync(startup), got.join("\n"));
    rmSync(ranFile, { force: true });
    rmSync(startup, { force: true });
  };
  let two;
  if (!parts) {
  await guard("code mode", one, names[0]);

  // 5. A second window in the same folder (with a model that has the shell as a tool of its own).
  two = await open(env, proj, "-m gpt-5.5");
  check("a second window in the folder asks nothing about the hooks, and sleeps", !two.asks.includes("hooks") && (await until(() => sleeping().length === 1, 10000)) && helpers().length === 1, `${two.asks} ${JSON.stringify([sleeping(), helpers()])}`);
  const second = await wakes(() => typed(two, "peerlink status"));
  const B = second.h?.thread;
  check("  its first command wakes a session of its own, shared with nobody", second.ok && B && B !== A && entry(B)?.id !== entry(A)?.id && entry(B)?.shares.length === 0 && entry(A)?.shares.length === 1, `${second.text}\n${JSON.stringify(sessions())}`);
  one.mark();
  two.mark();
  sent = await write("FOR-THE-FIRST", `${names[0]}/${entry(A).name}`);
  check("  a message for the first window comes there, and not here", (await one.see(/FOR-THE-FIRST/, 25000)) && !/FOR-THE-FIRST/.test(two.text()), `${sent}\n${one.text()}\n--\n${two.text()}`);
  await sleep(2000);
  await typed(two, `peerlink share with ${names[1]}`);
  if (check("  share in the second window", await until(() => entry(B)?.shares.length === 1), JSON.stringify(sessions()))) await guard("shell tool", two, `${names[0]}/${entry(B).name}`);
  // Two windows that both sleep: the helper that wakes is the one of the window where the person typed.
  const three = await open(env, proj);
  const four = await open(env, proj);
  await until(() => sleeping().length === 2, 10000);
  const last = await wakes(() => typed(four, "peerlink status"));
  three.p.kill();
  await sleep(4000);
  check("of two sleeping windows, the one with the command wakes, and goes on when the other closes", last.ok && last.h && helpers().some((h) => h.pid === last.h.pid) && !sleeping().length, `${last.text}\n${JSON.stringify([last.h, sleeping(), helpers()])}`);
  four.p.kill();
  two.p.kill();
  check("the helpers of closed windows end", await until(() => helpers().length === 1 && !sleeping().length, 15000), JSON.stringify([sleeping(), helpers()]));

  }

  // 6. /new in the first window: the person sees another conversation, so the shared one is closed.
  one.mark();
  const a = helpers().find((h) => h.thread === A);
  const isOpen = () => helpers().some((h) => h.thread === A && h.session === entry(A)?.id);
  const t0 = Date.now();
  check("/new closes the shared conversation", a && isOpen() && (await slash(one, "/new", () => !isOpen())), `${one.text()}\n${JSON.stringify([sleeping(), helpers()])}`);
  info(`after ${Date.now() - t0} ms; ${sleeping().length} asleep, ${helpers().length} awake`);
  await sleep(2000);
  one.mark();
  sent = await write("AFTER-NEW", `${names[0]}/${entry(A).name}`);
  check("  the other person hears that it is closed, and the message waits", /closed|waits/i.test(sent) && !/got it/.test(sent), sent);
  info(sent.slice(-260));
  check("  its message does not come into the new conversation on the screen", !(await one.see(/AFTER-NEW/, 8000)), one.text());
  check("  and no model works on it where nobody sees it", !modelSaw("AFTER-NEW"));
  const fresh = await wakes(() => typed(one, "peerlink status"));
  const C = fresh.h?.thread ?? helpers().find((h) => h.thread !== A)?.thread;
  check("  a command in it makes a session that is shared with nobody", fresh.ok && C && C !== A && entry(C)?.shares.length === 0, `${fresh.text}\n${JSON.stringify([sessions(), helpers()])}`);
  // Back to the shared conversation, in the same window: its next prompt opens it again.
  const CAME = /\(#\w+\): \\"(?:AFTER-NEW|…)/g;
  const had = m.times(CAME, A).n;
  const inA = () => /MESSAGE-ONE/.test(one.text());
  let there = await slash(one, `/resume ${A}`, inA);
  let went = await prompt(one, "back here again");
  check("  back in the shared conversation, it is open again, and the new one is closed", there && went && (await until(() => isOpen() && !helpers().some((h) => h.thread === C && h.session === entry(C)?.id), 12000)), `${there} ${went}\n${one.text()}\n${JSON.stringify([sleeping(), helpers(), sessions()])}`);
  // (Its text, or "…" when the hooks of a new helper did not answer yet: then the model reads it with a tool.)
  check("  and the message that waited comes", await until(() => m.times(CAME, A).n > had, 25000), one.text());
  await sleep(1500);
  // A third conversation that never used peerlink.
  there = await slash(one, "/new", () => !isOpen());
  went = await prompt(one, "a prompt in a third conversation");
  const D = m.thread("a prompt in a third conversation");
  check("  a third conversation: it has its own id, and the shared one is closed", there && went && D && D !== A && D !== C && !isOpen(), `${there} ${went} ${D} ${A} ${C}`);
  there = await slash(one, `/resume ${A}`, inA);
  went = await prompt(one, "and back once more");
  check("  the shared one is open again", there && went && (await until(isOpen, 12000)), `${there} ${went}\n${one.text()}`);
  // The hook of a prompt in a sleeping conversation says "front <conversation>". Here a command in the person's own turn
  // says it: it is a child of this Codex too, and no new server process tells the step. Only the parents of the process do.
  await sleep(1500);
  const before = [...sleeping(), ...helpers().map((h) => h.pid)].sort().join();
  const front = WIN ? `node "${path.join(peer, "bin", "peerlink-hook.mjs")}" --user front ${D}` : `'${path.join(peer, "bin", "peerlink-hook")}' --user front ${D}`;
  const said = await turn(one, "SAY-FRONT", [{ command: front }], () => one.type("please do SAY-FRONT"));
  check("  a prompt hook in the sleeping conversation closes the shared one (Codex found among the parents)", !isOpen() && before === [...sleeping(), ...helpers().map((h) => h.pid)].sort().join(), `${said}\n${one.text()}\n${before}\n${JSON.stringify([sleeping(), helpers()])}`);
  went = await prompt(one, "open it again please");
  check("  and the next prompt opens it", went && (await until(isOpen, 12000)), one.text());
  // The same with the real steps.
  there = await slash(one, `/resume ${D}`, () => /a prompt in a third conversation/.test(one.text()));
  await sleep(2500);
  info(`back in the third one, before a prompt: the shared one is ${isOpen() ? "still open" : "closed"}`);
  went = await prompt(one, "only a normal prompt");
  check("  a normal prompt in the third one: the shared one is closed", there && went && m.thread("only a normal prompt") === D && (await until(() => !isOpen(), 12000)), `${there} ${went} ${D} ${m.thread("only a normal prompt")}\n${one.text()}\n${JSON.stringify([sleeping(), helpers(), sessions()])}`);
  one.p.kill();
  check("  all helpers end with the window", await until(() => !helpers().length && !sleeping().length, 15000), JSON.stringify([sleeping(), helpers()]));

  // 7. The shared conversation, opened again. (Its terminal was closed, so the files of its helper can still be there.)
  info(`files of closed windows: ${readdirSync(path.join(peer, "run")).filter((f) => /^[htz]-/.test(f)).join(" ") || "none"}`);
  sent = await write("WHILE-CLOSED", `${names[0]}/${entry(A).name}`);
  info(`to the closed conversation: ${sent.slice(-260)}`);
  const WAITED = /\(#\w+\): \\"(?:WHILE-CLOSED|…)/g;
  const n0 = m.times(WAITED, A).n;
  const t2 = Date.now();
  two = await open(env, proj, `resume ${A}`);
  const ready = Date.now() - t2;
  const early = await until(() => helpers().some((h) => h.thread === A), 8000);
  check("codex resume <a shared conversation>: awake before the first prompt", early, JSON.stringify([sleeping(), helpers()]));
  // It comes as a line: before the first prompt, or with it, or late. Never: it is lost.
  const held = () => JSON.stringify(((x) => ({ held: (x.held ?? []).map((h) => [h.id.slice(-8), h.why]), shown: (x.shown ?? []).map((h) => h.id.slice(-8)) }))(JSON.parse(readFileSync(path.join(peer, "state.json"), "utf8"))));
  // (peerlink shows "…" in place of the text until the hooks of this window answered once. The requests to the model say
  // when the line came, also when the window was still at its start.)
  const came = () => m.times(WAITED, A);
  const early2 = await until(() => came().n > n0, 30000);
  info(`the window was ready after ${ready} ms; before the first prompt: ${early2 ? `the line came ${came().at - t2} ms after the start` : "no line until 30 s after that"} ${held()}`);
  const t3 = Date.now();
  await prompt(two, "go on please");
  const late = early2 || (await until(() => came().n > n0, 100_000));
  await sleep(3000);
  info(`what waited came: ${early2 ? "before the first prompt" : late ? `${came().at - t3} ms after the first prompt was typed` : "NEVER"}; ${came().n - n0} line(s) ${held()}`);
  check("  and what waited comes before the first prompt", early2, `${two.text()}\n${held()}`);
  check("  and it is not lost", late, `${two.text()}\n${held()}`);
  check("  after the first prompt it is awake and shared as before", (await until(() => helpers().some((h) => h.thread === A))) && entry(A)?.shares.length === 1, JSON.stringify([helpers(), sessions()]));
  two.mark();
  sent = await write("MESSAGE-LAST", `${names[0]}/${entry(A).name}`);
  check("  a new message wakes it", (await two.see(/MESSAGE-LAST/, 25000)), `${sent}\n${two.text()}`);

  // 8. Uninstall, with this window open.
  if (failed()) console.log("registry", JSON.stringify(helpers()), "\nsessions", JSON.stringify(sessions(), null, 1), "\nrun", readdirSync(path.join(peer, "run")).join(" "));
  const un = sh("peerlink uninstall --yes", { env, cwd: probe });
  check("uninstall ends well with a window open", un.status === 0, un.stdout + un.stderr);
  const after = readFileSync(config, "utf8");
  check("  the Codex settings have the person's own lines, and nothing of peerlink", after.includes("# a comment of the person") && after.includes("[mcp_servers.other]") && !/mcp_servers\.peerlink|peerlink-hook/.test(after), after);
  const hooks = path.join(me, ".codex", "hooks.json");
  const skills = path.join(me, ".codex", "skills");
  check("  no hooks and no list", !(existsSync(hooks) && /peerlink/.test(readFileSync(hooks, "utf8"))) && !(existsSync(skills) && readdirSync(skills).some((x) => /peerlink/.test(x))));
  two.p.kill();
  check("  nothing of peerlink stays: no folder, no program", (await until(() => !existsSync(peer), 20000)) && (await until(() => !running(peer), 10000)), `${existsSync(peer) ? readdirSync(peer, { recursive: true }).slice(0, 20).join(" ") : ""}\n${running(peer)}`);
}
relay.kill();
m.close();
console.log(failed() ? `${failed()} failed` : "all good");
process.exit(failed() ? 1 : 0);
