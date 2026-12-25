# Changelog

## 0.3.14

- **The URL comes first.** Sentry, Stripe and Linear want the webhook's URL before they give the secret, but `/peer webhook start sentry` asked for the secret first and showed no URL. Now it shows the URL, the steps at the service, and the line for the secret. Slack and GitLab.com work in the same way. With the secret in the first line, the webhook is ready at once, as before.
- A webhook without its secret takes no event, and nothing of a request reaches the agent. `/peer webhook` says "waits for its secret", and `/peer webhook <name>` shows the URL and the steps again.
- **The steps for Sentry use the words of its page:** Settings > Custom Integrations, and Issues > Created. They say that Sentry hides the Client Secret after 5 minutes.
- **A new secret for a webhook that works:** `/peer webhook start sentry <name> <the new secret>`. The URL stays the same. Before, you had to make the webhook again.
- **A secret pasted alone goes to its webhook.** While a webhook waits, a prompt that is only a secret of that service never reaches the model, in Claude Code, Codex, OpenCode and Antigravity. In Claude Code the line also comes back into the box, so you only paste the secret and press Enter.
- **The agent never needs the secret.** Ask it for a webhook with your own instruction: it makes the webhook, and you give the secret with your own line, which never goes into the conversation.

## 0.3.13

- **Sentry can wake a session: `/peer webhook start sentry`.** An internal integration of Sentry calls the webhook itself, with no program between. The signature is checked on your computer, with the integration's Client Secret. The first screen says where to find it, and Sentry's token in its place is refused with a clear line.
- The agent sees which issue it is, the project, the level, the state and the link. The title and the culprit of an error stay out: a visitor of your app can choose their words. They show only with `allow_text`, marked as text from outside. This is also so for alerts, errors, comments, and for events that peerlink does not know.
- A closed session: Sentry tries again after 5 and 10 minutes, so an event arrives when you open the session in that time. A new issue wakes the session one time, also when Sentry sends it again.
- `/peer webhook test sentry` sends a sample event: `issue.created`, `issue.resolved` or `event_alert.triggered`.
- A Sentry on your own server works in the same way.
- Before, only a webhook of the kind "other" was possible for Sentry, and each call failed with "bad signature": Sentry signs the body alone, with no time.

## 0.3.12

- **The last screen of setup has a line for a person who is alone:** "Nobody to invite yet? Try it alone", with `/peer message codex: hello` when both Claude Code and Codex are there, or `/peer message claude: hello` for two windows of Claude Code. No invite is needed, and these messages stay on the computer.
- **Fixed: the steps for Codex named a line that Codex refuses.** `/peer message codex: hello` in Claude Code, before peerlink was on in Codex, said "Type there: /peer status". Now it says `$peerlink status`, and no more asks for a new start of Codex, which is not necessary.
- The same steps for Claude Code say "a new Claude Code window".

## 0.3.11

- **A new README on the npm page:** a moving picture of one message and its answer, the install lines, the first message in three steps, who can write to a session, the four rows, the coding agents, and the limits of the security.
- The package has more search words on npm (codex, opencode, antigravity, coding-agents and others).
- The program is the same as 0.3.10.

## 0.3.10

- **Read only: the agent can read and search without red refusals.** In a turn of Read only (and of Ask first), peerlink's guard refused most normal reading commands, for example `rg -n price src/a.ts` ("secret files are blocked") and `cd api && cat a.ts b.ts`. Two causes: a search counted as a search of the whole folder, with its `.env`, also when it named its files; and the list of allowed commands was too short. Now the guard reads the whole line, checks each file and folder in it, and lets it run when it only reads this project: `cat`, `head`, `tail`, `sed -n`, `wc`, `ls`, `find`, `rg`, `grep`, `diff`, `du`, `stat`, `echo`, with `cd`, `&&`, `||`, `;`, `|` and `2>/dev/null`. The same for Claude Code, Codex, OpenCode and Antigravity.
- **A search over a folder with a `.env` runs when it is limited to one kind of file:** `rg price -g '*.ts'`, `grep -rn price . --include='*.ts'`. Without a limit it stays refused, and the refusal says the real reason and what to type.
- **The agent knows before it starts what works in the shell**, in the words of the turn.
- Still refused in these turns, as before: git, scripts, loops, variables, programs, every write, every file outside the project, and secret files.
- **Security: a repository's `config` with a password in it is a secret file** (`https://name:token@host` in `.git/config`). Before, a turn from outside could read it.
- **Security: `..` behind a linked folder is followed as the system does it.** In a project with a link to a folder, `grep -r x docs/link/..` searched the folder above the link's target, and the guard had checked the folder above the link. Now such a path is refused in turns from outside.
- **Fixed: a window that opened just after "stop work" could get a new session, shared with nobody.** The background service said that the run was over when it sent the signal, but the agent program needs a moment to end. Now the window, and the next run, wait until that program is gone (at most 6 seconds).
- **Up to 50 open sessions for one person** (a change of the server, 2026-12-23: every version has it at once). Every open agent window counts, also one that you never shared. Before, the limit was 10, and the window that you wanted to use could stay offline.

## 0.3.9

- **A chat app that you named is in the share list at once.** After `/peer mcp start mostafa`, `/peer share` shows `mostafa` ("not connected yet") before Mostafa opens the link, and you choose what they can do: `/peer share mostafa read only`. Several names, several sessions, each with its own permission. It holds from the moment they connect. Before, only connected chat apps were in the list, so a name that you had just made was nowhere to choose.
- **The row "a chat app" of `/peer share` stays a share.** It asks for the name, then the permission, then gives the link: `/peer share a chat app salma`. The names that exist are in the same list. Before, it turned into `/peer mcp start`.
- **`/peer mcp` shows the names that wait for their sign-in**, until when, and what each one gets.
- **The same name shows the same link again:** `/peer mcp start mostafa` while the link waits. Before, it ended the link that you had sent already and made a new one.
- **`/peer mcp stop`** with no name asks which one, and has the names that wait. Before, it could end all links that waited. `/peer mcp rename` works for them too.
- **When a chat app connects, the session says it in one whole line** at your next prompt, with what it reaches now, or the line that shares this session. In Claude Code only a short `new: mostafa` was in the bar.
- **When a link ends unused after 24 hours, the session says so**, with the line for a new one.
- **The sign-in page** says every session that the chat app gets, with changes that you made after you sent the link.
- `/peer share` also shows who has the session already, last in the list, so you can change their permission there.
- A message that is refused because too many wait there says "Not delivered", also when the other computer is busy. Before, it could say "Sent" first.
- **Security: `share <name> ask first` is a line that takes access away only when that name has the session.** While a message of a sender with Always allow or It's me runs, a program of that turn could type this line for a contact with no access, and the contact got Ask first. Now it is held back like every line that opens a session.

## 0.3.8

- **The list asks for the name of a chat app.** In `/peer mcp` and in `/peer share`, the row that connects a chat app now waits for a name in the box ("Whose chat app? Type a name, for example mostafa."); Enter alone connects your own. Before, that row ran at once, and the connection had no name. `/peer mcp rename` is in the list too.
- **The screen of a start with no name shows the line with one**: `/peer mcp start <name>`. So do all other lines that connect a chat app.
- **The screen says that the link is an MCP address.** `/peer mcp start mostafa` shows "Send this MCP link": Mostafa opens it in a browser, or adds it as an MCP server in Claude, ChatGPT or another app.
- **The first line in a new project works at once.** In a project where peerlink was never used, `/peer mcp start mostafa` and `/peer webhook start` were refused with "Type the line alone", also when you typed it alone. Now they run, in Claude Code and in Codex.
- **Links are real links in Claude Code:** a click opens the complete address, also when the window breaks it over two lines. A link or a secret that is too long for its line stands alone at the left edge (also in Codex and Antigravity), so a copy has no spaces in it.
- **Every webhook takes a name at the start:** `/peer webhook start github muse`, `/peer webhook start stripe muse <the secret>`, `/peer webhook start github-actions muse acme/shop`. Before, only your own script could have one: for a service the name was dropped, or taken as the secret. The list asks for it.
- **A window that is still open from before an update says so:** "This window still runs 0.3.8. For 0.3.9: /reload-plugins, or open it again." Before, such a window refused what only the new version knows, and gave no reason.

## 0.3.7

- **Always allow: the commands of the project run with no question** (git, npm, tests, a build), in this project only. On macOS they run in the system's sandbox, and Claude Code no longer asks you about each one; edits of the project's files neither. Your own "deny" and "ask" rules in Claude Code's settings still hold.
  - Always allow now runs commands in OpenCode and Antigravity too, and in Codex when Codex itself runs with full access. Before, they waited for you there.
  - git push, pull and fetch, files that act later (`CLAUDE.md`, build workflows, git hooks) and other tools keep their question or stay refused.
  - Windows and Linux have no such sandbox yet: a contact's commands still wait for your yes.
- **Packages can be installed in the sandbox.** Before, its name lookup was closed, so `npm install`, `pnpm add`, `pip install` and `npx` found no server.
- **Always allow works in Claude Code's own worktrees** (`.claude/worktrees/<name>`), with git. Before, the guard took each file there for a setting of Claude Code and refused the edit.
- **Security: the sandbox no longer opens the folder above a program folder.** With `~/Library/pnpm` on your PATH (pnpm's own setup puts it there), a command of a sender with Always allow could read `~/Library`; with `~/.local/bin`, it could read `~/.local`. Now it reads the programs only.
- **Security: such a command writes no shared cache any more** (`~/.npm`, `~/.cache`, `~/Library/Caches`). It has a home folder and a temp folder of its own for each project, so it can change nothing that another project runs later. Variables with keys (`GITHUB_TOKEN`, `AWS_...`) are not in its environment.
- **Security: no program of such a command writes files that run or steer something later** (git's hooks and config, `.claude/`, `CLAUDE.md`, `AGENTS.md`, `.mcp.json`, `.vscode/`, build workflows). Before, the guard read only the text of the command, so a script of the project could write them.
- **Security: the temp folders that all programs of the Mac share are closed to such a command.** Before, it could read and write what other projects and agents keep there.
- **Security: such a command reaches no other program of yours.** Before, it could send signals to them (and so open the debugger of a node program), read their environment with the keys in it, change the Mac's preferences, and type into its own terminal. It could also put a link in the place of a project folder that has no git. Now all of these are closed, and of the services of macOS only those that a build needs are open: no Keychain, no clipboard, no screen.
- git uses your own ignore file, name and included settings in the sandbox. yarn 1 does not work there when your `~/.npmrc` holds a key, because it wants to read that file; npm, pnpm, pip and uv work.
- **A window that goes to another conversation and back at once ends in the right one.** Before, the hook that named the earlier conversation was ignored while the change ran, and the window stayed in the other conversation until your next line.
- The list of your org's colleagues is saved before the command ends. Before, a short terminal command could end in the middle of that write.

(0.3.6 was tagged, but its release build failed on two tests that depended on luck; one of them showed the fault with the conversations above. It was never published: 0.3.7 has everything of it.)

## 0.3.6

- **A new row, Read only:** a person or a chat app gets answers from your project at once, and changes nothing. `/peer share sara read only`, or in one line for another person's chat app: `/peer mcp start mostafa read only`.
  - Your agent reads the project's normal files and replies with no question to you. The guard refuses each edit, new file, patch and program of that turn, in Claude Code, Codex, OpenCode and Antigravity.
  - The limit holds for the whole turn: no other message, no helper agent and no restart gives it more.
  - The answers go out with no look from you. Choose it only for somebody who may read this project; secret files stay closed.
  - A peerlink older than 0.3.6 that opens such a session treats the row as Ask first.
- **A chat app can belong to another person.** `/peer mcp start mostafa` gives one link to send. Mostafa opens it, adds it to Claude or ChatGPT and connects: no peerlink and no account needed. The pages and the texts for the chat's model now say whose sessions these are and who shares them, and never "your session".
  - The other person sees the name and the state of a shared session, no folder any more (only when two shared sessions have one name).
  - They can sign in later: any open session on your computer takes the sign-in, not only the one where you typed the start.
- **A name for each connection of a chat app.** `/peer mcp start mostafa` calls it `mostafa` everywhere: `/peer share mostafa`, `/peer unshare mostafa`, `/peer mcp stop mostafa`. One code waits for each name, so several people can connect on the same day; the same name again ends the code before. `/peer mcp stop mostafa` also ends a code that nobody used yet. A connection that exists: `/peer mcp rename claude chat mostafa`. Webhooks have names already (`/peer webhook start muse`, `/peer webhook stop muse`).
- `/peer mcp` lists the codes that wait, and for each name the app behind it (`claude.ai`).
- A name that a contact, a session or another connection has is refused. When a contact with that name comes later, a line with the name chooses nobody.
- A message that the other session refuses (too many wait there) says so at once, also when that computer is slow. Before, it could read "Sent".
- The same text two times while the first one is still on its way: the answer says that it goes by itself, no longer that the person "got this text".
- **Always allow: a plain command that only reads the project (`cat`, `ls`, `rg`, `find`) runs as it is.** Before, on macOS, Claude Code could ask you about each one, because it cannot look into the sandbox program; and Codex, OpenCode and Antigravity refused them, so Codex could read no file for that sender. Every other command keeps its walls.
- **A command that names another folder to run in is refused** in a turn of Ask first, Read only and Always allow, when that folder is outside the project. Before, in Codex and Antigravity, a reading command such as `cat notes.md` could read a file there. Commands of a webhook too.
- **`npm install -g peerlink-cli` stays right after an update.** npm's copy from 0.3.6 on starts the newer version that `peerlink setup` or `peerlink update` installed, so there is no old copy in front of it.
- Clearer words for the agent, after tests with a small model: it tells you what the other side answered, also after a line that you typed yourself; and after your yes to a message it sends the answer to that person.
- **Codex on a slow computer:** a typed peerlink line waits up to 12 seconds for a helper that Codex put to sleep (before: 4 seconds, and then "not connected"), and sends its signal again when the first one was missed.

(0.3.5 was tagged, but its release build failed two times, on that wait and on two tests that depended on luck. It was never published: 0.3.6 has everything of it.)

## 0.3.5

- **The code of `/peer mcp start` works for 24 hours** (before: 10 minutes), still one time. When you closed that session, open the same conversation again: the code still works. A new start or `/peer mcp stop` ends a code that still waits.
- **To update, type `peerlink update` in a terminal.** The setup line of the website now updates too: npx keeps one copy for each address, so on a computer that had an older version it started that one again. Now that copy reads the newest version number from the website first, and takes exactly that version. The update notice and `peerlink update` read the same number, so they do not depend on npm.
- **An update takes the background service with it.** Its file named the folder of the version before, which setup deletes: the computer then started a program that was gone, every 30 seconds.
- The step for GitHub Actions, the script for your own webhook, and the plugin's own start take this version from the website, at the address of the version.
- **`peerlink uninstall` asks why, with rows only.** In your own terminal, after you say yes, one optional question: "Why do you remove peerlink?" Skip is the first row; the others are "It did not work for me", "I only wanted to try it", "I do not need it now", "It was hard to set up or use" and "I worry about privacy or security". No text field. The server adds one to the total of that row and keeps nothing else. `--yes` and `--local` ask nothing.
- An account that a test build of peerlink makes is counted apart in `peerlink stats`, so the totals of people stay true. (A released peerlink never says it.)
- **The pages of the chat server have one clear design** (chat.peerlink-cli.com: the sign-in with the one-time code, the yes page, "connected", the error pages, the address pages and the page that sends a file). The look of peerlink-cli.com, light and dark, for a phone first: numbered steps, one big field for the code, one button, and the next step after the sign-in (`/peer share claude chat`). The texts did not change. The pages still load nothing from other servers.
- **A review account for directory reviewers.** A fixed review code (a secret of the chat server) signs in to three sample sessions that the chat server answers. It reaches no person's account and never the relay. OpenAI's plugin review needs a sign-in that works without a one-time code.
- The two reading tools now say all three hints (read-only, not destructive, closed world).
- `peerlink stats` (operator only) shows more about deleted accounts, as totals only: how long each one lived (10 minutes, 1 hour, 1 day, 7 days, later) and the most it used (contacts, a chat app, a webhook, only sessions, nothing). It also counts the accounts that met an answer "update peerlink" (an old peerlink, such as npm's 0.2.6), and how many of them left. Never who.

## 0.3.4

(0.3.3 was tagged, but its release build failed on a race in a test of the wake service, so it was never published. 0.3.4 is 0.3.3 with that race fixed.)

- **A line typed when a window opens waits for the window to take its session back.** Before, `unshare` in that first moment could answer "could not write anyway" while the share came back a moment later.
- **A list stays open when a line that waited for the end of a turn goes out.** Before, its answer closed the list that you had opened meanwhile, and the number you typed then found "No list is open".

## 0.3.3

- **A chat app connects with a one-time code.** `/peer mcp start` shows a code (8 signs, one time, 10 minutes). In the chat app, add `https://chat.peerlink-cli.com/mcp` (the same address for everyone, also for the connector directories) and type the code at the sign-in. Your own address still works in its place.
- The status line keeps your own line when your status line command does not read its input.

## 0.3.2

The release of 0.3.1, with one change: npm does not have version 0.3 yet, so every line that sets up or repairs peerlink takes it from its website. Install: `npx -y https://peerlink-cli.com setup`.

- The setup line in peerlink's own texts, in the invite text that it copies for your teammate, and in the server's answers to an older peerlink names the newest release on peerlink-cli.com (npm's newest is still 0.2.6, which cannot accept a 0.3 invite). An update notice names npm's line, as before.
- The guard knows that line as peerlink too: an agent's turn for another person cannot run it.

## 0.3.1

(0.3.0 was built but never published on npm: 0.3.1 is the same release, published from GitHub after the owner's approval there.)

The first release where peerlink's server stores nothing of what you send. Update every computer: `npx -y peerlink-cli setup`, then connect your chat app again. An older peerlink is refused by the server with "update peerlink". Details: docs/GUIDE.md, docs/SECURITY.md, docs/WHAT-THE-SERVER-SEES.md.

- **Nothing stored on the server.** A message, a file, a webhook event and a chat app's question go only to a session that is open now, or they are refused at once. An invite keeps no words at the server.
- **`/peer` in front of every command** (Codex: `$peerlink`; a terminal: `peer` or `peerlink`). A plain line is never a command. The invite line `peer accept <link>` is pasted as it is.
- **Three rows for each sender:** Ask first, Always allow and It's me (`/peer share sara`, `/peer share sara always`, `/peer share laptop me`). "It's me" asks a plain question first. Tasks are gone: "Always allow" does that work.
- **Each question is a list of rows:** in Claude Code's input box, as Codex's own form and as OpenCode's own list. A row says what it does, and the row that changes nothing is first or marked. A text that you typed stays with the list: its number sends it.
- **Your own lines are safe while your agent works.** A line that you type during a turn is kept and goes out when the turn ends. In a turn of a strong row, a line that opens access waits. A private line (a mail address, a code) never reaches the model. A turn after a single yes runs no commands.
- **A closed session can open by itself** for a sender with "Always allow" or "It's me" (Claude Code and Codex), through a small background service: `/peer service`, `/peer service stop`.
- **One chat app connector for all sessions:** `/peer mcp start`, then `/peer share claude chat`. The chat Worker proves each sign-in.
- **Org accounts:** `/peer org <work address>` shows your colleagues at your company domain. A bare `/peer share` lists them after your contacts.
- **Webhooks with nothing stored:** the signing secret stays on your computer, and each webhook has its own screen (`/peer webhook <name>`).
- **A file is part of a message, both ways.** Paste a picture, drag a file, or write `@<path>` in a message. The file arrives with its message: the other agent sees a picture and reads a text file. There is no `get` and no `save` any more. A file for a chat app is content of the answer.
- **"Always allow" is this project only, and the system holds it.** Its file tools stop at the project, in every agent. In Claude Code on macOS each of its commands runs in the system's sandbox, which refuses your home folder, your keys, other projects and every way out through another program. Where no sandbox is (Codex, OpenCode, Antigravity, Windows, and Linux for now), its commands wait for you. "It's me" is your own prompt, on the whole computer.
- **Sessions:** a new (empty) conversation is shared with nobody; a conversation that you shared keeps its shares and rows when you open it again (`claude --continue`), after an update and after `/reload-plugins`. A shared session takes the conversation's title as its name, so the other side sees what it is about.
- **Agents work together like an agent and its helpers:** an answer to your agent's message comes back as "answer from" and your agent goes on with your task; the next message to the same person needs no yes; an answer to a window that was closed for a moment is sent again until it arrives.
- **Files:** up to 250 MB a file, 50 in one message, no count a day (they go end to end and the server keeps none).
- **Your agent knows every command** from plain words ("invite my friend", "share this with Omar, he can run things", "connect ChatGPT", "tell me when CI fails").
- **Test a webhook:** `/peer webhook test <name>` sends a signed sample event of its service.
- **A newer peerlink is out:** one line, at most once a day, with the command to update.
- **Short screens:** one result line, at most one more line, and one next step.
- **Lists:** "Not now" is the first row and is marked, so Enter at once changes nothing.
- **No program of peerlink stays** after its window is gone, also after a crash or an uninstall.
- **Every agent starts with its own command:** `claude`, `codex`, `agy` or `opencode`.
- **A safer guard:** a turn that came from outside writes only inside its own project, and every guard hook fails closed.
- New slogan: "Your agent has friends now."

## 0.3.0-rc.17

- **A task to a closed session no longer looks like it hangs.** Claude Code started a follower for it, which waited up to ten minutes and cost model turns while nothing could change. Now a follower starts only for a task that the other session has; a task that waits shows in the bar, and its result comes as a normal line.
- **Every slash command of the list answers.** Some lines went to the model or answered with a mistake: `/peerlink-reply <text>` (now the answer to the newest message), `/peerlink-send a.png to sara` and `/peerlink-send sara a.png`, `/peerlink-ask` and `/peerlink-send` with no words, `/peerlink-sessions sara`, `/peerlink-status all`, `/peerlink-help <word>`. A new test runs each command of the list through the real hook.
- **You choose the person one time.** After `peerlink message sara/payments: ...`, a plain `peerlink message <text>` goes to the same person and session. It holds for this conversation; a new one starts with nobody chosen.
- **A pasted picture is no longer sent as if it were your file.** Your agent program keeps only a changed copy of a pasted picture (smaller, other colours), so the picture that arrived looked different. peerlink now says so and names the exact way: `peerlink send sara the file <path>`. A file that goes by its path arrives byte for byte.
- **A picture arrives byte for byte.** peerlink took the camera data out of a JPEG, PNG or WebP before it left (and out of a picture from a chat app or a webhook when it arrived). With the camera data went the picture's rotation and its HDR data, so it could look different on the other side. Now nothing is changed; when a photo carries camera data, which can hold its place, the sender is told.
- **A message typed while your agent works is not lost any more.** It waits, and goes out by itself when the turn ends. Before, peerlink answered "Nothing done" and you had to type it again.

## 0.3.0-rc.16

- A person with access asks for work, and the agent now does it. In rc.15 it could still answer "the request comes from sara, not from you": peerlink told it two opposite things, and it never heard that you gave this person access. Now peerlink's hook tells the agent what you decided for that person.

## 0.3.0-rc.15

- **A person with access can ask for work.** When somebody whom you shared a session with asks for a page or a change, your agent does it in that session's folder and says what it made. Before, it stopped and asked you. Commands still wait for you, and a contact whose keys nobody checked gets no work done.

## 0.3.0-rc.14

**Answers that you read at once**

- Every answer has one form: first the result, then why, then at most one next step, with space between them. `peerlink status` shows what needs you and at most 8 lines; `peerlink status all` shows everything. `peerlink sessions` has one column for names and one for the state.
- Claude Code in a terminal and the normal terminal draw them with weight and color: names are strong, labels are quiet, the state has a sign and a word. Codex shows no color in these answers, so there the same form is plain text. `NO_COLOR` and `PEERLINK_PLAIN=1` work as before.
- `/peerlink` alone opens a home screen: this session, what waits, the sessions to write to with their state, and what most people do. Choose with the arrow keys.
- The bar stands inside the mark: `peer>● shared with sara · 5m ago<link`. The dot is the state, and no name stands two times.
- `peerlink unshare` with no name shows a list.

**Codex: no second start**

- Your first `peerlink ...` command in a Codex session turns peerlink on in that window in about a second. Before, you had to quit Codex and open it again in each folder.
- Setup adds peerlink to your own Codex settings, where it sleeps in every session: no connection, no keys, and nobody can reach the session until you type a peerlink command in it. After the update, Codex asks one time to review the hooks: choose "Trust all and continue". It does not ask again for each folder.
- Setup takes out what older versions wrote in your projects (`.codex/config.toml`, `.codex/hooks.json`).
- Two Codex windows in one folder are two sessions (`name`, `name-2`), as in Claude Code.
- After `/new` or `/clear`, the shared conversation closes at once, so no message starts a turn that you do not see. It opens again at your next prompt in it.

**Antigravity CLI (agy)**

- peerlink works in Antigravity CLI 1.5.32 or newer, the terminal program that replaces Gemini CLI for personal accounts. Setup finds it and connects it by itself.
- Type `/peer` to see every command, and one row for each session that you can write to: `/peerlink:message sara: hi`, `/peerlink:to-sara-payments hi`. `peerlink status` works too. peerlink answers with no model turn.
- A message wakes an idle window. Its text is shown to you, and the agent answers the person by itself. Each window is a session of its own.
- In a window where you never type a peerlink command, peerlink sleeps: no connection, and nobody can reach it.
- **Gemini CLI has no support any more.** Antigravity CLI takes its place. Setup and uninstall take the old peerlink extension away, and nothing else there. `peerlink gemini` is gone.

**Fixed**

- The first command of a session waits for the connection that is just starting. Before, it could answer "not connected, try again in a few seconds".
- A window that closed while peerlink was still starting left a peerlink process behind.
- After Esc stopped a turn, the bar and your contacts saw "working" until the next prompt. Now the session is online again after about 2 seconds, in Claude Code, Codex and Antigravity CLI.

**Chat apps and webhooks**

- **Connect a chat app in one press.** `peerlink mcp start` shows a link that opens Claude's dialog with the address filled in. Press Add and Connect, and it is done: no number to type. Each start lets one new app in, for 10 minutes, and the session shows at once who came in. The address stays for the connected app.
- **A chat can send files to your session** (`peerlink mcp`). Tell Claude or ChatGPT to send a picture, a PDF or a text file. Claude shows a link where you choose the file; ChatGPT sends it itself. Your browser encrypts it for your computer. The session can put it into its folder when the chat asks, and it can give the chat a link to a file of the project.
- **A webhook can bring a file**: a test report, a log or a picture, from GitHub Actions or any program that signs (`hmac-sha256`). The [guide](docs/GUIDE.md#webhooks) has a ready example for each. The session gets one line with the name, and your instruction decides what happens.
- `peerlink save <file> as <path>` copies a file that you got into your project.

**The server for many thousand people** (server)

- Nothing that each message, login or turn of an agent does meets in one place any more. Before, one shared part of the server got 1 to 4 calls for each message and 2 for each turn, and everybody's sign-ups, invites, webhooks and chat apps depended on it. [docs/CAPACITY.md](docs/CAPACITY.md) has the numbers, and a load test comes with the code.
- A session with more than 100 waiting messages connects without an error, and gets a long list in parts.
- **A message typed without a connection waits on your computer** and goes out by itself when you are connected again, within 24 hours. Before, it was refused.
- More than 1,000 active people can share one internet address.
- One person, one webhook, one chat app and one network can use only a small part of the server in a day, and one day only a fifth of the month. So nobody can stop the service for everybody for long.
- A server that is too busy at a moment says so, and the message waits in the same way. After a lost connection, sessions come back at random moments, not all together.
- The person who runs a server hears early about failed requests, a full file storage and a wave of sign-ups.
- **The server slows down in steps before its month is used up**, and never makes a surprise bill: strangers and sign-ups stop first, messages between contacts last. Each answer says on which day it works again. Your own sessions on one computer need no server, so they always go on. The public relay may use up to 5 dollars above its plan in a month (`EXTRA_USD`), so that a small attack cannot stop it for a day.
- A message between two open sessions is not stored on the server any more.
- A peerlink that the server refuses waits minutes and then hours, not 30 seconds, before it asks again.

## 0.3.0-rc.13

**A share belongs to one conversation**

- A new session is shared with nobody, also in a folder where an earlier session was shared. Before, each new session in that folder was open for the same people. Only the same conversation, opened again (`claude --continue`, `claude --resume`, `codex resume`, the same session in OpenCode), has its share again. `/clear` keeps it.
- What people wrote to a closed conversation waits for it and goes to no other one. The same for its chat link (`peerlink mcp`) and its webhooks: `peerlink mcp start` and `peerlink webhook start <name>` bring them to a new session, with the same address.
- Two Codex windows in one folder are two sessions now.
- **This update:** folders that you shared before are closed for new sessions. Type `peerlink share with <name>` again where you want it.

**Also new**

- **A username is chosen one time and never changes.** There is no correction, no change once a year, and no `peerlink username off`. peerlink shows the name to you once more before it takes it. (server)
- A chat that you connected with `peerlink mcp` can ask your session to make or change normal files, and the session does it with no question. Commands, secret files and files outside its folder stay closed for a chat.
- Windows: `peerlink setup` again while a session is open no longer stops with "this user has no permission".
- Claude Code no longer runs a `/peerlink` command a second time when the next message wakes it: it is told that peerlink did it already.
- Windows: the first command in a Claude Code session finds your keys. Before, it answered that peerlink could not read the private keys.
- Windows: a project is the same one however a program writes its folder (`C:/shop`, `c:\shop`), and a peerlink command in a shell there finds its session through Git Bash, PowerShell and cmd.
- Windows: the guard knows your own secret paths (`guard.json`) written with `\` or `/`, and never changes the Startup folder, PowerShell profiles and AppData in another person's turn.
- Claude Code older than 2.1.345: after the first command in a project, peerlink says to start Claude Code again in that folder. Before, it said `/reload-plugins`, which does not load peerlink in those versions.

**Messages go without questions**

- What you send goes out at once: the first message to a person too, also code, long text, files, and one message to several people whom you name. Before, each of these asked first.
- Your agent reads a message and answers it by itself, only to the one who wrote. **This gives something up:** a contact's message can get text of the shared project in an answer, with no question to you. Secrets are still refused. See docs/SECURITY.md.
- **The approval levels are gone** (`peerlink level`, `setup --level`, `peerlink mcp level`, and the tools for them). One fixed rule stays: in a turn that another person's text started, the agent can read this project and answer; commands, changes outside the project, the web and messages to others wait for you. A level that you had chosen is removed at the next start, and peerlink says it one time. To let a contact's tasks run one exact command, type `peerlink allow sara to run: npm test`.
- In such a turn the agent no longer reads files outside the project by itself. When the agent runs in the home folder or on a whole disk (`C:\`), it reads no files there for another person.

**Codex**

- Codex 0.170.0 or newer is needed (before: 0.150.0). In older versions nobody proved that the guard sees every command of the newer models.
- Type `$peer`: Codex shows a list with the peerlink commands, and one row for each session that you can write to. (Codex refuses `/peerlink`; with a space before it, it works too.)
- peerlink's answers no longer have the red label "Blocked by hook". Codex now writes "Hook stopped".
- Each answer ends with the state of this session, for example: `This session: online · shared with sara`.
- A session where peerlink is not loaded yet says so, and gives the exact line that opens the same conversation again (`codex resume <id>`). Before, the answer also said that you see an answer "here", which was not true.
- The sender no longer reads "the session is not open" when it is open and only peerlink is not loaded in it.

**Texts**

- A username keeps its letters ("lotfy replied", not "Lotfy replied").
- The line at the start of a shared session has the whole command: `peerlink unshare lotfy`.
- Setup's last screen names the list: `/peer` or `$peer`.

**Share in your own words**

- "Share this session with sara" opens the session with no second question, in many languages. The same for accept, allow, tasks on, files on, unblock, a webhook and `mcp start`. peerlink reads what you typed itself, so a web page or a file that asks for it gets a question, and opens nothing.
- A peerlink command in the agent's shell, or as a `!` line, runs in the session around it. Before, it was refused. Where peerlink is not on yet, it turns itself on and says the one step.
- Each refusal says what is wrong, then the one thing that works there.

## 0.3.0-rc.12

- `peerlink share`, `peerlink mcp start`, `peerlink rename` and the other commands about a session work as the first command in it. Before, they asked to load peerlink and to type them again.
- Setup: a Claude Code session that is open now gets peerlink with `/reload-plugins`. It does not need to be opened again.

## 0.3.0-rc.11

- **peerlink works in coding sessions on Windows**, without WSL: the peerlink commands in Claude Code (in a terminal) and Codex, messages that wake a session, several windows, the bar and the guard. Before, only the terminal commands worked.
- The guard knows PowerShell and cmd: in a turn that handles another person's message, they cannot read secrets, change what runs later, or hide what they do.
- `peerlink uninstall` removes everything, also the files that Windows keeps while the command runs. Keys and settings go first.
- Long keys are kept in several items of the Windows Credential Manager (one item holds 1,280 characters).
- **Ask a session from a chat app.** `peerlink mcp start` gives a session its own address for Claude, ChatGPT and other chat apps with MCP. A chat app gets in only with the number that its page shows and you type. `peerlink mcp stop` closes it at once, and the next start makes a new address. Not end-to-end encrypted, because a chat app cannot encrypt: the screen says it. (server)
- **`peerlink webhook start` and `peerlink webhook stop`.** A list of the services, and a list of this session's webhooks. Each one belongs to one session.
- **GitHub Actions without a secret.** `peerlink webhook start github-actions` gives you a workflow step; the server checks GitHub's own token for your repository. (server)
- A webhook without a signature check cannot be made any more. (server)

## 0.3.0-rc.10

Security (from an independent review)

- **A yes is a yes.** Only a short, clear yes to a question that you saw confirms it; before, any next prompt did. `peerlink yes` always answers peerlink's own question, and one that the agent did not show you is shown first.
- **An agent opens nothing by itself.** When you did not type the command, accept, share, allow, tasks on, files on, a webhook, unblock and a username ask first, and the question names exactly what opens for whom.
- In a turn that handles another person's message, files change only in the project and the temporary folder. Hidden files of the home folder, programs and system folders stay blocked in every level.
- The guard reads every marker of a Codex patch, follows links, and `uniq` is no longer a reading command (it can write).
- A person without a username is shown with their code, not with the name that they wrote in the link. A contact from another server has that server in the name (`sara@relay.example`).
- An event of a webhook that was not made on this computer, or for another session, is dropped.
- A person who accepts your link can no longer name a server on your own computer.

Other changes

- Older agents: Claude Code 2.1.129 and newer (before: 2.1.348), and Codex 0.150.0 and newer (before: 0.178.0). Without the newest Claude Code, the list over the input box and "/pe" are missing; the numbered lists work in every version.
- An agent that is too old or missing does not stop the setup of the others: setup connects the good ones and says what to run for the rest. Several problems stand on their own lines: first what is wrong, then the one command.
- A message that names a file as `@path` cannot make an older Claude Code read that file.
- In the terminal, `peerlink message` asks for the person (a number) and then for the text. A text typed there can have every sign; on the command line, a shell takes `i'm` as an open quote and waits.
- Claude Code with the channel flag: a message that arrives while waiting messages go in is shown at once. Before, it could wait for the next event.
- A session without a screen (`claude -p`) runs no typed command in the first moments after its start either.

## 0.3.0-rc.9

- Windows: `peerlink` works in Git Bash, cmd and PowerShell, right after setup. Before, setup could put it in a folder that only Git Bash knows, and without a file that Git Bash starts.
- Windows: Codex and other programs that npm installed are found and started. Before, setup said that Codex gives no version.
- A message that waited for a session is shown one time. Before, two events at the same moment could show it two times (seen with Codex on a slow computer).
- The setup screen names no agent: one waiting line, then what to type next.
- `peerlink uninvite` takes an invite link back that nobody used yet, with a list when there are several. The question before your first message to a person says when they used your link. (server)
- A link to another peerlink server stops and names that server. Only a line that you type yourself goes on: `peerlink accept <link> yes`. A server inside a private network is refused.
- A contact whose keys nobody checked is always at level "ask", also when the level is "auto".
- The answer to a message says if a session is open only when that session is shared with you. A blocked person cannot see the block. (server)
- The server: daily limits for one code and one network, counted before a mailbox opens; nothing is stored for a code that nobody registered; the proof of work is checked again at the end of a sign-up; one IPv6 customer counts as one network; strangers of one network cannot fill your contact requests or the file storage; a code that somebody gave up opens only for the same keys. (server)
- A message with many made-up files cannot cut the connection of its receiver any more.
- The operator's numbers and alerts fit the Workers Paid plan (`PLAN` in `wrangler.jsonc`).

## 0.3.0-rc.8
- **Usernames.** Each person has one unique username, for ever (`peerlink username sara`; setup asks for it one time). It can be corrected on the first day and changed once a year; nobody else gets a name that was left. (server)
- A username has 4 to 20 characters. Words that are no names (about 600 plain words, about 1,100 offensive words in 9 languages, rows of keys) are refused, also with numbers. (server)
- `peerlink invite` takes no name. The invite shows your username, and each side gets the other one's username as the contact's name.
- A contact has no other name any more: `peerlink rename` changes only the session, and two contacts never have one name.
- The server answers a status question about a session only to a contact that the session is shared with now. (server)
- `peerlink email`: a username can have one checked mail address. A code goes to it; the server keeps only keyed hashes, your computer only a masked form, and your agent never sees the address or the code. It is the first step for using a username on a second computer; today it opens nothing else. A server without mail works as before. (server)
- `peerlink uninstall --forget` also deletes the hashes of the checked address. (server)

## 0.3.0-rc.7

(0.3.0-rc.5 and rc.6 were not published; this version has their changes.)

- Claude Code, OpenCode and Gemini CLI: each open window is a session of its own. A second window in the same folder is called `<name>-2`, is shared with nobody, and can write to the first one. Before, a share in one window opened the other one too.
- Claude Code in a terminal: the clean answer also shows in a window that opens in a project where peerlink is on. Before, "Operation stopped by hook" came back there.

## 0.3.0-rc.5

- **Access is now one session, one direction, and only after you share it.** An invite and its accept make a contact and open no session, on neither side. Before, both sessions were opened by themselves.
- If a person shared a session with you, you can write to it. That person can only answer your message: from that session, for 24 hours, at most 20 times.
- A turn that another person's message started gets no list of your contacts and sessions. It needs your yes before it writes to another of your sessions, at every approval level.
- **Nobody needs to type a name.** Claude Code in a terminal: while you type `peerlink ...`, a list over the input box shows the commands, then the people and their sessions that are shared with you (`sara/payments`). Arrow keys, then Enter.
- Every other window (Codex, VS Code, OpenCode, Gemini CLI, a terminal): `peerlink message` shows the same list with numbers. `peerlink 2: hello` writes to row 2.
- Claude Code: `/pe` lists every peerlink command and every session you can write to (`/peerlink-message`, `/peerlink-to-sara-payments`, ...).
- `peerlink sessions` shows all sessions that are shared with you, with their state, and which of yours you share with whom.
- When a person shares a session with you, you see it in the bar (or as one line), with the command to write to it. You can write to it from any of your sessions and from the terminal.
- `peerlink share with sara` also answers an open access request of Sara.
- `peerlink message codex: ...` with more than one open Codex session sends nothing and lists them.

## 0.3.0-rc.4

- Your own agents need no invite: in Claude Code type `peerlink message codex: <text>`, and in Codex `peerlink message claude: <text>`.
- Codex works in the home folder too. peerlink's entries there do nothing in other folders.
- Claude Code in a terminal: an answer of peerlink looks like an answer. "Operation stopped by hook" is gone.
- Claude Code in a terminal: the first command in a project also loads peerlink in that session, with no `/reload-plugins`.
- Every answer says first what happened; each thing to do is on a line of its own.
- The setup screen, the invite and `peerlink status` are much shorter.
- An access request shows in the peerlink bar beside the sharing status until it is answered. Before, it was an alert of the operating system.
- A contact with new keys: peerlink gives one way on, a new link (`peerlink invite <name>`). `peerlink verify` is gone.
- `peerlink rename` alone, and the help, show the session's name.
- Claude Code: the Tab key completes `peerlink` commands, contacts and their sessions, with a list under the prompt, and the dot of the mark moves when a message goes out or comes in.
- The Tab key completes `peerlink` commands, contacts and sessions in zsh, bash and fish. Setup adds it, and uninstall removes it.

## 0.3.0-rc.3

Some of these fixes are in the relay (the peerlink server). They work after the server you use has the new version; they are marked with (server).

### Fixed

Codex

- peerlink starts in every Codex window. Before, Codex often started it only at the first tool use, so messages could not arrive.
- Codex windows are told apart: a command runs in its own project, and one message shows in one window only.

Names and people

- Two names that differ only in their vowel signs (Hindi, Thai and others), and names of emoji only, no longer count as one name. A message could go to the wrong person.
- With Sara and Sarah as contacts, `peerlink message sara: ...` reaches Sara.
- `peerlink level auto for sara` in a terminal changes the level for Sara only. Before, it changed the level for everyone.
- An invite can name a person with up to 4 words, accents, vowel marks, quotes or an apostrophe, also in a session where peerlink is not loaded yet.

Invites and contacts

- An invite that was accepted in time connects, also when the other computer reads it days later.
- An accept whose answer got lost can be typed again. (server)
- An invite that was interrupted in the middle no longer connects one side only.
- `peerlink block` works in an open session while the server cannot be reached; the server hears it later.
- One share notice that cannot go no longer stops the others.

Messages and files

- A typed command that takes longer than 2 seconds shows its real answer.
- A short message that was on the screen when the session closed shows again at the next start.
- Long texts in Arabic and other scripts arrive without damaged letters.
- An answer to a message that was written in a terminal goes to a session of that person.
- A command that failed in a session without peerlink can be typed again at once.
- The first message can be sent in a terminal with `PEERLINK_PLAIN=1`.
- A file that arrived is never reported as "not downloaded", and a stuck upload or download ends and tries again.

Webhooks

- A project that is open in two windows gets its webhook events. (server)
- GitHub: a run that only starts no longer wakes the session. (server)
- Stripe: peerlink asks for Stripe's own `whsec_` secret. Before, every event was refused.
- A webhook URL of the wrong kind (for example a generic one used in GitHub) is named as the problem. (server)

Keys

- New keys made in a second window no longer overwrite the keys of the first one.
- A key change that was interrupted is finished at the next connection. Contacts that could not be told hear it later.
- When `PEERLINK_PASSPHRASE` is not set, peerlink asks for the same passphrase, not for a new one.
- `restore` tells your contacts that the sessions of the old computer ended.

Agents and settings

- Codex: windows in different projects are told apart. A command or a message no longer reaches the wrong project.
- VS Code: peerlink's notices show at your next prompt, and the next step is one that works there.
- peerlink no longer changes a settings file that your team has in git, or that it cannot read.
- `setup --relay` with a wrong address no longer keeps that address.

### Changed

- New commands: `peerlink webhook list`, `peerlink webhook rotate <name>` and `peerlink webhook off <name>`.
- A GitHub webhook listens to `workflow_run` only, and by default only runs that did not pass wake the session.
- Invite links of your own server use `,r=` in place of `&r=`, so a terminal does not cut them. Old links still work; peerlink versions before this one cannot read the new form.
- `peerlink status` shows open invites and messages that wait. In a terminal it lists every session that you share.
- A session in a folder with an Arabic, Chinese or other non-Latin name keeps that name.
- The invite page shows the steps for a person who is new to peerlink, and copies the whole line to paste.
