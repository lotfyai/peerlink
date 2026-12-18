# Guide

Everything that peerlink does, one part after the other. New here? Start with the [README](../README.md).

## Sessions are private

A contact is trust between two people. It gives **no** access to any session, and shows none: a contact does not see which sessions you have, or how many. Access is one session and one direction. If Sara shares a session with you, you can write to it from any of your sessions and from the terminal (your bar tells you when she shares one); she cannot write to yours until you share it. She can only answer a message that you sent her: from the session you wrote to, for 24 hours.

Each session is private until its owner shares it:

| You type | What happens |
| --- | --- |
| `peerlink share with ali` | Ali can send to this session. No link, no keys. |
| `peerlink unshare ali` | Ali loses access at once. |
| `peerlink rename payments` | Give this session a new name. `peerlink rename` alone shows its name now (at first: the name of the project folder). |
| `peerlink username sara` | Choose your username, one time: it never changes. `peerlink username` alone shows it. |
| `peerlink email` | Check one mail address for your username (optional). In a terminal it asks for the address and then for the code from the mail; in a session type `peerlink email <address>`, then `peerlink <the 8 digits>`. `peerlink email off` removes it. |
| `peerlink block sara`, `peerlink unblock sara` | Stop all messages from Sara, or undo it. Blocking also stops sharing every session with her. |
| `peerlink remove sara` | Delete a contact. |
| `peerlink message sara/payments: <text>` | Send to one of the sessions Sara shared with you. |
| `peerlink message <text>` | With no name, the text goes to the one this conversation wrote to last (the same person and session). Another conversation starts with nobody chosen. A short name that is nobody (`message omar: ...`) is still refused, so a text never reaches the wrong person. |
| `peerlink uninvite` | Take an invite link back that nobody used yet (a list when there are several). |
| `peerlink sessions` | All sessions that are shared with you (online, working or closed), and your own sessions that you share. |
| `peerlink ask sara for access` | Ask Sara for access. Her peerlink bar shows it beside the sharing status until she answers with `peerlink allow <name>` or `peerlink deny <name>`. |

There is no mute for one person. To stop a person's messages to one session, use `peerlink unshare <name>` there. To stop them everywhere, use `peerlink block <name>`; in an open session it works at once, also while the server cannot be reached.

When a contact has new keys (a new computer, or new keys made by hand), nothing is sent to that contact until you connect again with a new link: `peerlink invite <contact>`.

A contact always has its own username as its name, so nobody types or changes the name of a contact, and two contacts never have one name.

**A username belongs to one person for ever.** You choose it one time, and it never changes, so your contacts always know who writes. peerlink shows it to you once more before it takes it, because a typing mistake stays too. Nobody else ever gets your name, also not after an uninstall. An uninstall deletes your keys, and only your keys can take the name back: make a backup first (`peerlink backup`).

**The checked mail address is optional.** It is for using your username on another computer, which comes in a later version; today it opens nothing. The server does not keep the address: it uses it one time to send the code, and keeps a keyed hash to recognise it again. Your agent never sees the address or the code: peerlink takes these lines out of the conversation. (In a terminal, `peerlink email` without the address also keeps it out of the shell's history.) A server that sends no mail says so, and everything else works.

A message never enters or wakes a session that is not shared with its sender. The sharing bar or the start line says who can reach a session. The peerlink server never sees session names: it routes by a random id, and names travel inside the encrypted messages.

## A session is one conversation

A share belongs to the conversation where you typed it, not to the folder:

- **A new session is shared with nobody**, also in a folder where you shared an earlier one. The people of the earlier one see it no more, and what they wrote to it waits for it.
- **The same conversation, opened again, has its share again**: `claude --continue`, `claude --resume`, `codex resume`, `agy -c`, or the same session in OpenCode. In Claude Code and Antigravity CLI, `/clear` in an open window keeps the share too, and the bar shows it. In Codex, `/clear` and `/new` start another conversation: it sleeps, and the shared one closes at once. It opens again, with its share, at your next prompt in it.
- A chat link (`peerlink mcp`) and a webhook also belong to one conversation. The start line of a new session says how to bring them there: `peerlink mcp start`, `peerlink webhook start <name>`.

The newest session in a folder has the folder's name, for example `shop`. While it is open, each further window is a session of its own, for example `shop-2`. The two can write to each other: `peerlink message shop-2: <text>`. Your own messages go by the name: what one of your sessions wrote to `shop` while it was closed comes to the next session with that name.

An agent that does not say at its start which conversation it opens (Antigravity CLI, OpenCode) is reachable again after its first hook. In Codex, `codex resume <id>` is reachable at once; chosen from the list of `codex resume`, or on Windows, after your first prompt. `claude -p` has a session for its one run and never takes the name of yours.

## Your own sessions talk to each other

Your own sessions need no invite and no share, because they are all yours: type `peerlink message codex: <text>` in Claude Code, or `peerlink message claude: <text>` in Codex. With more than one open Codex session, nothing is sent, and peerlink lists them: type the name of the one that you mean. `peerlink status` shows the names. These messages stay on this computer (helper to helper, or a waiting file while the other session is closed); they never go through the peerlink server. When a message from another person started the turn, peerlink asks you before anything goes to another of your sessions, unless that session is shared with the same person.

## Files and links

```
peerlink send sara the file design.png
```

Sara's session gets one line: "Ali sent design.png (1.2 MB, image). To get it: peerlink get design.png". Nothing is downloaded, opened or run until she asks. `get design.png` saves it to a quarantine folder (`~/.peerlink/inbox/`), and `read notes.md` gives her agent the text as data, never as instructions.

- Allowed: text and code files (valid UTF-8: .md .txt .json .csv .yaml .yml .toml .log .xml .html .css .js .ts .jsx .tsx .py .go .rs .java .kt .swift .rb .php .c .h .cpp .cs .sh .sql), PNG, JPEG, WebP and GIF images, and PDF. The content decides the type, and the extension must match. 10 MB per file.
- `peerlink save a.png as img/me.png` copies a file that you got into your project. It never replaces a file that is there.
- Refused: programs, apps, installers, scripts and code files with the executable bit (`chmod -x` removes it), archives, disk images, SVG, office files, folders, unknown or mismatched types, and secret files (also a `.env` renamed to `.txt`).
- A file arrives byte for byte, also a picture: peerlink changes nothing in it, and the receiver checks its SHA-256. A photo keeps its camera data, which can hold the place where it was taken; you are told when you send one.
- A picture that you **paste** into the prompt is not your file: the agent program keeps only a changed copy of it (smaller, other colours). peerlink does not send that copy. Send the file by its path: `peerlink send sara the file photo.jpg`.
- Each file has its own key, which travels only inside the end-to-end encrypted message to the one shared session. The server (Cloudflare R2) stores only encrypted bytes, deletes each file when it is downloaded, and after 24 hours at the latest.
- Limits: 50 files a day per person (500 MB), 500 MB waiting for one session, at most 375 MB of it from one person. A file goes out at once, and the receiver gets it only when they ask for it. `files off ali` stops files from Ali in all your sessions; `files on ali` allows them again. `files off` with no name is for one session, so type it in that session, not in a terminal.
- Links in messages are plain text: the session opens one only if you ask.

## Long messages (pasted text)

```
peerlink message sara: [Pasted text #1 +1027 lines]
```

Paste as much as you need after `message <name>:` or `reply <name>:`. peerlink sends the text exactly as you pasted it, line breaks included, so code and lists arrive as written (older versions joined all words with single spaces). Sizes are counted in UTF-8 bytes, not characters (49,415 Arabic characters are 85 KB):

- **Up to 2,000 characters:** sent at once.
- **Up to 64 KB:** one message.
- **Over 64 KB, up to 10 MB:** one file that is the message (`long-message-xxxxxx.txt`). It is never split into parts: the receiver gets one notice and one model turn, you get one receipt, and no part can be lost or arrive out of order.
- **Over 10 MB:** "This text is 12 MB. The most is 10 MB. Nothing was sent."

Sara's session gets one line: "Ali sent a long message (80 KB), as the file long-message-xxxxxx.txt. To read it: peerlink read long-message-xxxxxx.txt". A long message counts as a message, not a file share: it downloads at once, also when Sara turned files off for you. Reading it is guarded like any received file: over 64 KB she first gets a summary made by code, and `read long-message-xxxxxx.txt fully` gives all of it.

This works in every agent, also when you ask the model to send a long text (the `command` tool takes up to 11,000,000 characters). A message to several people at once, a message between your own sessions, and a message to a contact on another peerlink server keep the 64 KB limit, and peerlink says so.

Claude Code shows a long paste as "[Pasted text #1 +1027 lines]", but gives its hooks the full text wrapped in `<pasted_content id="N">` … `</pasted_content id="N">` (seen in Claude Code 2.1.350; even a 5-line paste is wrapped, while a few words stay plain). peerlink removes that wrapper. Codex expands its "[Pasted Content N chars]" to the raw text, with no wrapper. How a pasted message runs without the model: [Fast commands](#fast-commands-and-the-status-line-claude-code).

## Tasks

A message is chat. A task is work that you ask another person's session to do:

```
task sara: run the payment tests and tell me what fails
task sara/payments: update the README badge
```

`peerlink task sara: <text>` works the same. A task goes like a message: the same recipient checks, and over 64 KB one file. When Sara's session answers it (`reply ali: <text>`), that answer is the task's result.

### Sending a task

- **Claude Code:** the task goes out at once, without a model turn: "Task sent to sara/payments". The model then does one step: it starts the `peerlink:task-watch` subagent in the background with the task's id. That subagent is a row in Claude Code's agent list, like a local subagent, and its panel shows the task's progress: delivered, queued (the place in line and an estimate), started, finished, and then the result ("Sara's result: …"). It uses only the `wait_task` tool. The result comes once, in that row: peerlink does not announce it a second time. When nothing changes for a long time (30 minutes; 10 minutes when their session is closed), the row ends, and a later result comes as a normal line in your session. The sharing bar shows the newest task: `task to Sara: started 2m ago`, then `Sara finished your task 1m ago` ([The sharing bar](#the-sharing-bar)).
- **Codex and Antigravity CLI:** no task row. The task's changes come to you as lines at the next hook, for example "peerlink: task to Sara: started". The model does not see them.
- **OpenCode:** the "peerlink tasks" list in the sidebar ([details](#opencode-the-peerlink-tasks-list-in-the-sidebar)).

### Receiving tasks

Tasks are off for every contact by default. Then a task arrives as a normal message, with one line first: "Ali sent a task. Tasks are off for Ali, so it came as a message. To let Ali send tasks, type: tasks on ali".

| You type | What happens |
| --- | --- |
| `tasks` | The tasks this session sent (to whom, state, age, result yes or no) and the tasks it got. |
| `tasks on ali` | Ali can send tasks to the sessions you shared with Ali. They can read the project, and they run only the commands that you allow. |
| `tasks off ali` | Ali's tasks come as normal messages again. |
| `allow ali to run: npm test` | Ali's tasks may run exactly `npm test` with no question. The same command with other arguments, and every other command, stays blocked. After the task edits a file, the command is blocked again for the rest of that task, as for a webhook's allowed commands. One line, at most 300 characters, no wildcards or variables, at most 50 commands per contact. |
| `disallow ali to run: npm test` | Remove that command. |

The last four change what another person's message may do here, so they work only in a turn that you typed, never in a turn that a message or a webhook started. They are saved in `~/.peerlink/approval.json`. A task never changes access: it cannot share a session, turn tasks on or add a command.

**In Claude Code**, each task runs in its own background `peerlink:peer-task` subagent, like a local subagent: a row in the agent list, with its panel. Your main session gets one line without the task text ("peerlink: task from Ali (#AB12CD34)") and only starts the subagent; it cannot read the task itself. The subagent reads the task once, does the work in this project, and sends one result with `reply`. The result goes to Ali at once. When the subagent ends, Ali sees "done", and the next waiting task starts. A task subagent:

- uses only `read_held` and `reply` of peerlink's tools;
- cannot start other agents;
- cannot publish: `git push`, `npm publish`, `pnpm publish`, `gh release`, `gh pr create`, `wrangler deploy`, `docker push`, `cargo publish`, and Vercel, Fly, Firebase and Netlify deploys are blocked (the result can say what you must publish yourself);
- cannot read secret files or change files that act later, as in every turn that handles a peer message.

When the subagent's result reaches your main session, that turn is guarded like a turn with a message from Ali.

**In Codex, Antigravity CLI and OpenCode**, the session's main thread does the task, one task at a time. While the session is busy, a new task waits, and Ali sees "queued". Codex gets the same line without the text and reads the task with `read_held`. Antigravity CLI and OpenCode get it as a peerlink event that says it is a task and how to send the one result. The guard applies the task's rules in that turn: Ali's allowed commands (only while Ali is the only sender in the turn, and until a file edit), one result only, no other agents, no publishing.

### Task limits

- Claude Code runs at most 2 tasks at once in one session, and 3 on one computer. Other tasks wait. The sender sees "queued", with the place in line and an estimate from the length of recent tasks.
- Claude Code takes at most 6 tasks per hour from one contact. More tasks arrive as normal messages.
- A task in Claude Code gets at most 20 minutes and 150 tool calls. After that, its subagent can only send the result.
- Codex shows no task row: it has no place for one ([The sharing bar](#the-sharing-bar)). Antigravity CLI shows a line only in a turn, so its sender sees the changes at the next prompt.
- Claude Code asks no permission questions in a background subagent: your permission settings decide. With the default permissions, a command that a task needs can be denied. `allow ali to run: <command>` changes only peerlink's guard, not Claude Code's permission rules.

## Chat apps (`peerlink mcp`)

A chat app on your phone or in a browser can ask one coding session: "ask my coding session if the tests are green". It works with every chat app that takes a remote MCP server with a sign-in, for example Claude (Settings > Connectors > Add custom connector).

1. In the session, type `peerlink mcp start`. You get an address for this session, and a link for Claude.
2. Claude: open the link, then press **Add** and **Connect**. ChatGPT: open [chatgpt.com/plugins](https://chatgpt.com/plugins), press **+** and **Add custom MCP server**, paste the address, and press **Connect** on our page.

That is all: the session shows "Claude is connected to this session now". Was it not you? Type `peerlink mcp stop`.

- The address is a secret, so give it to nobody else. Each start lets one new chat app in, for 10 minutes: the first one that connects. For a second app, type `peerlink mcp start` again; the address stays, and the connected apps too.

- `peerlink mcp` shows the state and the one next step. `peerlink mcp stop` closes it at once for every chat app; `peerlink mcp stop claude` disconnects one. After a stop, the next start makes a new address, so add the new one in the chat app.
- Each session has its own address. A stop in one session never touches another. `peerlink status`, `peerlink sessions`, the bar and the line at the start of a session show what is open.
- When the session closes or the computer restarts, the address stays. The chat hears "the session is closed", and its messages wait (at most 7 days). It belongs to one conversation: a new session in the same folder does not get its messages. `peerlink mcp start` there takes the address over, and each chat app connects again.
- The session answers a chat by itself, with no question to you, and it can make and change normal files in its folder when the chat asks. It runs no command for a chat. A web page or a file that the chat reads can steer the chat, so its questions are outside text, like a contact's message.
- **Files and pictures.** Tell the chat: "send this picture to my coding session and save it as public/me.png". In Claude the chat shows a link: open it and choose the file (also on a phone), then write "done" in the chat. ChatGPT sends the file itself. The other way: "ask my session for the report as a file", and the chat shows a link that saves it. Pictures, PDFs, text and code, 10 MB each. Your browser encrypts the file for your computer. A link works for one file, for 30 minutes. When the session is closed, a file waits for it 24 hours only, and the chat says so.
- **Not end-to-end encrypted.** The chat server sees a message for the time of one request, then seals it for your computer. It stores only ciphertext. The company of the chat app keeps the messages as part of your chat.
- If an answer takes longer than about 45 seconds, the chat says that the session still works on it. Ask the chat later: "is the answer there?"

## Webhooks

In a session, `peerlink webhook` shows its webhooks, `peerlink webhook start` makes one (choose the service in a list), and `peerlink webhook stop` ends one. Each webhook belongs to one session. Or use your own words:

> give me a GitHub URL for this session

Your agent asks one question: what to do when an event arrives (default: *"Tell me which workflow failed and on which branch, and ask me if you should find the cause."*), and which exact commands may run without asking you in those turns (for example `npm test`, `npm run lint`; none by default). If the GitHub CLI is logged in and the folder is a GitHub repository, the agent can create the webhook for you; otherwise it shows the URL, the signing secret and the setup steps.

A GitHub webhook listens to one event by default, `workflow_run`. With the default instruction, only runs that did not pass wake the session. With your own instruction, every finished run does. peerlink also keeps back GitHub's first ping and every run that only starts.

peerlink checks the signatures of GitHub, Stripe, GitLab, Slack and Linear, and of any program that signs with `hmac-sha256`. **The check runs on your own computer**, in the helper of the session: the signing secret is saved there (`~/.peerlink/hooks.json`) and nowhere else. The peerlink server has no secret. It passes each request on to your open session and stores nothing of it. Stripe, Slack, Linear and GitLab make the signing secret themselves: get it first, then give it to the agent. For Stripe: make the endpoint in Stripe with any https URL, copy its secret (`whsec_...`), ask for the webhook with that secret, then change the endpoint's URL to the one you get. An event without a correct signature never reaches the agent: the helper drops it, and the sender hears `401`.

**GitLab.** In the GitLab project, open Settings > Webhooks > Add new webhook and select **Generate signing token** (GitLab's own advice for new webhooks, [webhooks](https://docs.gitlab.com/user/project/integrations/webhooks/)). Copy the token (`whsec_...`), keep the page open, and type `peerlink webhook start gitlab <the token>`. Put the URL that you get into the same form, and save it. GitLab signs each event with that token and its time; your helper checks both, and the peerlink server never sees the token. A GitLab on your own server: `peerlink webhook start gitlab-server`, with its signing token, or with none (then peerlink makes a secret token, the older way, which travels with each event).

**GitHub Actions, with GitHub's own token.** `peerlink webhook start github-actions` gives you a step for a workflow:

```yaml
permissions:            # in the job (add "contents: read" when it checks out code)
  id-token: write

steps:
  # ... your steps, then:
  - name: Tell my coding session
    if: always()
    continue-on-error: true
    env:
      PEERLINK_HOOK_URL: https://relay.peerlink-cli.com/h/<secret>
      PEERLINK_HOOK_KEY: <your public key>
      PEERLINK_HOOK_STATUS: ${{ job.status }}
    # One fixed version of peerlink: a newer one never runs here by itself. To update it, change the number.
    run: npx -y peerlink-cli@0.3.0 hook send --wait 60
```

The step runs peerlink's own sender. It seals the event for your public key on GitHub's computer, so the peerlink server cannot read it. GitHub signs an identity token for each run ([OpenID Connect](https://docs.github.com/en/actions/reference/security/oidc)), and your helper checks that it comes from your repository and was made for this URL and this one event. Nothing goes into your repository secrets. The job needs `permissions: id-token: write` (add `contents: read` when it checks out code). The step can send a status (`PEERLINK_HOOK_STATUS`) and a short text (`PEERLINK_HOOK_TEXT`); a pull request from a fork gets no token from GitHub, so nothing arrives for it. To send a file too, for example a test report, add `--file report.xml` to the last line. `continue-on-error` keeps your job green when the session is closed.

**Why one fixed version.** With `id-token: write`, every step of the job can ask GitHub for an identity token, for any audience, and a cloud account (AWS, Google Cloud, Azure) can trust such tokens of your repository. So the step runs the exact version that `peerlink webhook start github-actions` printed (npm never changes a version once it is out, and peerlink-cli has no dependencies that npm installs), never the newest one. It asks GitHub for one token only, made for this webhook's address and the hash of this one event; a cloud account accepts only a token made for it. To update the step, change the number (`npm view peerlink-cli version` shows the newest). If the job also signs in to a cloud account with GitHub's token, put the step in a job of its own, with only `permissions: id-token: write` and no secrets.

**The address in the workflow file.** It is safe to show it: your helper takes an event only with GitHub's token of a run of your repository. A stranger who copies the address cannot send an event, cannot stop your events (the server counts a false request against the stranger's network, not against you), and cannot make you pay: a network that sends a false request is paused at that address for a minute, then 2, 4 and up to 1 hour. What a stranger can do: send requests that `peerlink status` counts, and that your helper checks and drops. If you did not expect them, give the webhook a new URL: `peerlink webhook rotate <name>`. `--wait 60` tries for 1 minute when the session is closed: in a private repository GitHub counts that minute of the runner.

**Your own script.** `peerlink webhook start other` gives you a URL, a signing secret and your public key. `peerlink hook send` sends an event from any computer with Node.js. It needs no peerlink account there. It seals the event before it leaves that computer, so the peerlink server cannot read it:

```bash
export PEERLINK_HOOK_URL='https://relay.peerlink-cli.com/h/<secret>'
export PEERLINK_HOOK_KEY='<your public key>'
export PEERLINK_HOOK_SECRET='<signing secret>'
npx -y peerlink-cli hook send --data '{"event":"deploy","status":"failed","service":"api"}'
```

In PowerShell, set the three values with `$env:PEERLINK_HOOK_URL = '...'`; the last line is the same. The command prints `Sent: the session has the event.` and ends with code 0, or it prints why not and ends with code 1. With `--wait 300` it tries again for 5 minutes when the session is closed. With `--file report.md` it sends a file too.

A program without Node.js can sign with curl. Then the server sees the text for the moment of the request (and stores nothing). The URL looks like `https://relay.peerlink-cli.com/h/<secret>` (22 random characters). Sign the timestamp and the body:

```bash
URL='https://relay.peerlink-cli.com/h/<secret>'
SECRET='<signing secret>'
BODY='{"event":"deploy","status":"failed","service":"api"}'
TS=$(date +%s)
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.*= //')
curl -sS -X POST "$URL" -H 'content-type: application/json' -H 'X-Event-Type: deploy' \
  -H "X-Timestamp: $TS" -H "X-Signature: $SIG" --data "$BODY"
```

Your helper refuses a timestamp more than 5 minutes off, and the same timestamp and body a second time. The session wakes up with your instruction, followed by the body marked as untrusted data.

**A file with an event.** A program can send a test report, a log or a picture (text, code, PNG, JPEG, WebP, GIF, PDF, 10 MB). The session gets one line with the name of the file, and your instruction decides what happens with it, for example: "Read the report, and tell me the first test that failed." The file goes to the folder of received files, where nothing opens or runs, and its content is data. It arrives byte for byte: peerlink changes nothing in it. With `peerlink hook send --file <path>` (also in the GitHub Actions step) the file is sealed with its name, and your helper checks the sender's SHA-256 before it saves the file. With curl, sign the file in the same way as a body and put its name at the end:

```bash
FILE=report.md; TS=$(date +%s)
SIG=$( (printf '%s.' "$TS"; cat "$FILE") | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.*= //')
curl -sS --data-binary "@$FILE" "$URL?file=$FILE" -H "X-Timestamp: $TS" -H "X-Signature: $SIG"
```

A program can also send a form (`multipart/form-data`) with one file and short text fields; then the signature covers the whole form. GitHub, Stripe, GitLab, Slack and Linear webhooks send events only, no files.

### When the session is closed

The peerlink server keeps no event. An event goes to the session when that session is open in this moment. When it is closed, the event is not saved anywhere, and the service gets an answer. peerlink chooses that answer for each service, so that the service does not turn your webhook off. The facts are from each service's own page (read on 2026-12-18):

| Service | What the service does by itself (its own page) | What it hears for a closed session | What it means for you |
| --- | --- | --- | --- |
| GitHub | It does not send a failed event again. A person can send it again for 3 days. These two pages name no rule that turns a failing webhook off. ([failed deliveries](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries), [redelivering](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks)) | `503` | The event shows as failed in the webhook's "Recent deliveries". Open the session, then press **Redeliver** there. |
| GitHub Actions (peerlink's step) | It is peerlink's own sender. | `503` | The step tries for 1 minute (`--wait 60`). Then the log of the run says `Not sent`, and the job stays green. |
| Your own script | It is your sender. | `503`, with `Retry-After: 300` | `peerlink hook send` says `Not sent` and ends with code 1. Send again when the session is open. |
| Stripe | It tries again for up to 3 days (live mode; in a sandbox 3 times in a few hours). An endpoint that answers with errors "for several days" is turned off. A person can press **Resend** for 15 days. ([webhooks](https://docs.stripe.com/webhooks#automatic-retries), [support page](https://support.stripe.com/questions/why-is-stripe-trying-to-reach-my-webhook-endpoints)) | `503` in the first 24 hours that the session is closed, then `200` with `"accepted": false` | Open the session in 24 hours: Stripe's next try brings the event. After that the events are lost, and the endpoint stays on. |
| GitLab | Its page names no second try by itself. 4 failures in a row turn a webhook off for a time, 40 until a person turns it on. A person can select **Resend Request** for 2 days. ([webhooks](https://docs.gitlab.com/user/project/integrations/webhooks/)) | `200` with `"accepted": false` | The event is lost. Open the session, then select **Resend Request** at GitLab. |
| Slack | It tries 3 more times: at once, after 1 minute, after 5 minutes. Failures count for turning event subscriptions off (above 95% in 60 minutes, for apps with 1,000 events an hour or more). ([Events API](https://docs.slack.dev/apis/events-api/)) | `503` in the first 2 minutes, then `200` with `"accepted": false` | The event is lost, except after a short break. |
| Linear | It tries 3 more times: after 1 minute, 1 hour and 6 hours. A URL that stays unresponsive "might be disabled". ([webhooks](https://linear.app/developers/webhooks)) | `503` in the first 2 minutes, then `200` with `"accepted": false` | The event is lost, except after a short break. |

Each answer has a `message` that says the same in one sentence, for the service's own list of deliveries. If the session is open and its helper does not answer in 5 seconds, the service hears `503` (GitLab: `200` with `"accepted": false`), and it is not known if the session has the event; the same event again arrives one time. The service hears `200` only after the agent has the event (or it is kept on your computer for the agent). In the seconds after you close the window, or while the agent loads peerlink again, the helper says so at once, and the service hears the answer for a closed session.

**At a limit** (below), the answer is chosen in the same way, so that a limit never gets your webhook turned off: GitLab always hears `200` with `"accepted": false` (the event is lost, and GitLab counts no failure); GitHub hears `429` (the delivery shows as failed, and you can redeliver it); Slack, Linear and Stripe hear `429` when one of their own next tries comes after the limit ends (Slack: in 5 minutes, Linear: in 6 hours, Stripe: in 3 days), else `200` with `"accepted": false`.

Good to know:

- Claude Code in VS Code cannot be woken: there the events show at your next prompt.
- One webhook wakes its session at most 20 times an hour and 100 times a day. More events are kept on your computer, and peerlink tells you once.
- An event that came before is not delivered twice: the helper remembers the newest 5,000 events, in memory. So "Redeliver" in GitHub for an event that arrived answers `"duplicate": true` and does not wake the session again. After you close and open the session, the helper starts with an empty list. Stripe, Slack, Linear, GitLab's signing token and your own scripts sign the time of each event, so an old copy is refused also then (Linear: after 1 minute, the others after 5). GitHub signs no time: a copy of a GitHub event from before can then arrive again.
- An event with a wrong signature is dropped, and the agent never sees it. From the first one, `peerlink status`, `peerlink webhook` and `peerlink webhook list` say one line: how many requests in the last 24 hours had a wrong signature or were refused, whether the real events of the webhook still arrive, and one next step. The line has fixed words only: nothing of a request is in it.
- An event is at most 1 MB (a file: 10 MB). GitHub and GitLab can send bigger events (25 MB); such an event hears `413`.
- A webhook keeps its name. In a session, type `peerlink webhook list` to see your webhooks, `peerlink webhook rotate deploy` for a new URL (the old one works for 24 more hours), and `peerlink webhook off deploy` to stop it. Your own words work too.
- A webhook wakes the session where you made it. To make it for another session, type it there.
- The URL and the signing secret of a webhook are only on the computer where you made it. The server cannot show them again.
- A new signing secret at the service: type `peerlink webhook off <name>`, then ask for the webhook again with the new secret. The URL changes too.
- One network can send 60 requests a minute and 3,000 a day to one webhook; other networks go on. Real events at that number for 10 minutes turn a webhook off, and peerlink tells you. Make it again with the same name. Events with a wrong signature never turn a webhook off, and never count against your own numbers (120 real events a minute and 2,000 a day for all your webhooks).
- When a GitHub, Stripe, GitLab.com or Linear webhook gets an event with a wrong signature, it takes events only from the networks that the service publishes for its webhooks, until 00:00 UTC (GitHub's, Stripe's, GitLab.com's and Linear's own lists, bundled with the server). A GitLab of your own server (`gitlab-server`) takes events from any network.
- New keys (`rotate_keys`): a sender that seals for your old public key works for 7 more days. Then give it the new key: start the webhook again.

## Commands

| Command | What it does |
| :- | :- |
| `npx -y peerlink-cli setup [--agent ...] [--relay URL] [--username NAME]` | Keys (OS credential store), sign-up with the peerlink server, your peerlink code, a copy of peerlink in `~/.peerlink/app/<version>`, the chosen agents (Claude Code: two plugins from a local marketplace, the full one turned off), the `peerlink` command, and the "commands anywhere" filter (`--no-anywhere` leaves it out). `--username` chooses your username; without it, setup asks for it in a terminal, and asks nothing in a script. (On a server with no usernames, `--name` is the name your contacts see.) Writes no project files: the first `peerlink …` command in a project does that, for that project only. Safe to run again: it repairs. |
| `peerlink invite` / `peerlink status` | An invite link, or your status, from the terminal. |
| `peerlink tasks` / `peerlink tasks on <name>` / `peerlink tasks off <name>` / `peerlink allow <name> to run: <command>` / `peerlink disallow <name> to run: <command>` | The tasks list and the task settings, from the terminal, with the same words as in a session ([Tasks](#tasks)). `peerlink tasks` also works from a script; the settings need a person at the terminal. |
| `peerlink uninstall` | Removes everything: your address at the server (first; if that fails, nothing is removed), your keys, the agent configs, peerlink's keys in each project where it turned itself on, both Claude Code plugins and their marketplace, the command, and peerlink's files in `~/.peerlink`. It deletes only what peerlink wrote: a `peerlink` command or a Codex profile without peerlink's marker line stays, and so do other files in `~/.peerlink`. `--local`: only this computer's part, no request to the server. `--agent codex` (or claude, antigravity, opencode): only from that agent; your account and the others stay. |
| `peerlink` | Show the help. It starts no agent: open Claude Code, Codex or Antigravity as usual, and the first `peerlink …` command you type turns peerlink on there (Claude Code: in that project; Codex, Antigravity: in that session). (`peerlink claude` and `peerlink codex` start nothing and print how it works now. For now, `peerlink opencode` starts OpenCode with peerlink, for that run.) |
| `peerlink doctor` | Check everything; print one fix per problem. |
| `peerlink backup [file]` / `peerlink restore <file>` | Keys and contacts, encrypted with a passphrase (Argon2id); without a file name, the backup goes to your home folder. Messages, shared sessions and webhook settings are not in it. After a restore, your contacts are told that the old sessions ended: share your sessions again, and make your webhooks again. A backup from before a key change (`rotate_keys`) does not work any more. `restore --force` replaces another identity; its files stay next to the new ones as `*.old`. |
| `peerlink whoami` | Your code and fingerprint (only needed for support). |
| `peerlink stats` | Relay usage today (relay operator only). |

You do not need to type a name. In Claude Code (in a terminal), a list opens over the input box while you type `peerlink ...`: first the commands, then the people and the sessions they shared with you (`sara/payments`). Move with the arrow keys, take a row with Enter or Tab, close the list with Esc. `/pe` also lists every command and every session you can write to. In every other window, `peerlink message` shows the same list with numbers, and `peerlink 2: hello` writes to row 2 (the list is good for 10 minutes, in that session). When a message goes out or comes in, the dot in peerlink's status line moves for a second; `PEERLINK_MOTION=0`, a screen reader and Claude Code's reduced motion keep it still. In Codex do not press Tab to complete a name: there Tab sends the line.

In the terminal, the Tab key completes commands, contacts and sessions: `peerlink message sa` + Tab. Setup adds this for the shells you use (zsh, bash with bash-completion, fish; not PowerShell and cmd), and it works in new terminal windows. It reads only peerlink's files on your computer. Setup never edits `~/.zshrc`: if zsh needs a line there, the last screen of setup shows it. `peerlink uninstall` removes the completion files.

Each device has its own code and keys. To use the same identity on a new device, use `backup` and `restore`, run setup on the new device, then run `peerlink uninstall --yes --local` on the old one: one identity works on one computer at a time.

## Fast commands and the status line (Claude Code)

In a Claude Code session where peerlink is on, these exact commands run at once, without a model turn (under a second), also with the word `peerlink` first: `invite`, `accept <peerlink link>`, `message <contact>: <text>`, `reply <contact>: <text>` (answers their last message), `task <contact>: <text>` (then the model starts the task-watch subagent, see [Tasks](#tasks)), `tasks`, `tasks on|off <contact>`, `allow|disallow <contact> to run: <command>`, `share with <contact>`, `unshare <contact>`, `block|unblock <contact>`, `ask <contact> for access`, `allow`/`deny <contact>` (when they asked), `send <contact> the file <file>`, `get <file>`, `files`, `stop files from <contact>`, `peerlink status`, `peerlink doctor`, `peerlink help`, and `yes`/`no` to a question peerlink showed. Each one runs only when it is real (a saved contact, a file that exists, a waiting request); otherwise the prompt goes to the model. `add <word>` first asks if you want an invite link, because "add stripe" may be a coding task; press Enter again on the same words to send them to the model. After a text of more than 2,000 characters the label is "UserPromptSubmit operation blocked by hook", and Claude Code puts the text back in the input box; pressing Enter again does nothing for 30 seconds. While a turn runs, these commands go to the model (except a pasted message, see below), and they never run in `claude -p`. Anything else goes to the model as usual.

The same forms with the word `peerlink` first (`peerlink invite`, `peerlink accept <link>`, `peerlink message <contact>: <text>`, ...) run in the same fast path. The "commands anywhere" filter steps aside there, because it sees a peerlink helper of this Claude Code process. `peerlink add` is an invite with no question: the word peerlink makes it clear.

A message or reply can hold line breaks in two cases: they came in a paste (`message sara: ` and then paste), or you typed the word `peerlink` first (`peerlink message sara: ...`). A line break that you type yourself in the short form sends the prompt to the model, because a coding request may follow. Codex gives a paste as raw text with no wrapper, and its fast path runs only the `peerlink …` forms, so in Codex use `peerlink message <name>:` before a paste. A pasted message never falls through to the model, which would have to copy all of it: an unknown name, a running turn, or a helper that does not answer gets one plain sentence (for example "A turn is running, so nothing was sent. When it ends, press Enter again (your text is still in the input box)."), and Claude Code keeps your text in the input box for another Enter. Sizes and long texts: [Long messages](#long-messages-pasted-text).

## The sharing bar

A shared session must never be forgotten. Claude Code sessions where peerlink is on show one bar under the prompt input (Claude Code's status line, after the project's shared status line or your own one, if there is one). Everything stands inside peerlink's mark:

```
peer>● shared with sara · 5m ago<link
peer>● shared with sara, ali · waiting 5m<link
peer>● not shared<link
peer>○ reconnecting<link
```

- **The sign is the state of this session.** A green `●` is online, and needs no word. Every other state has its own sign and a word, so nothing depends on the color alone: `◐ working` (a turn runs), `○ reconnecting` (the connection is gone and comes back by itself), `✗ not connected` (`peerlink doctor` says why), `– closed`. With `NO_COLOR`, the word `online` is there too.
- **Who can write to it:** at most two names, then how many more (`+3`).
- **The last thing, in as few words as possible**, for one hour. Your last message was read: only the time. Else a word: `answered 5m ago`, `waiting 5m`, `not delivered`. The person it is about is the last one in the list, so no name stands two times; somebody who is not in the list has a name there.
- A notice for you (`sara accepted your invite`) and the result of a task take the same place for 10 minutes. A person who asks for access, and a chat app that wants to connect, stay there until you answer.
- A short window loses the last thing first, then names. The state and "shared" always stay.

peerlink adds the bar to a project's `.claude/settings.local.json` only if that file has no `statusLine` yet. Codex shows no bar: peerlink does not change your own Codex footer. In Codex, the start line and the notices below take its place.

When a shared session starts or resumes, it also says so in one line: "peerlink: this session is shared with Sara and Ali. To stop it: peerlink unshare". Claude Code and Codex show it when the session starts, Antigravity CLI at your first prompt; OpenCode shows it when its plugin connects, with no model turn. A new session in a folder that was shared before says: "This new session is shared with nobody. To share it, type: peerlink share with sara".

Notices for you only never start a model turn. "Sara accepted your invite" (or "Your Codex session accepted your invite link") stays in the Claude Code bar for 10 minutes. Codex and Antigravity CLI have no bar: their next hook shows the notice to you once, as a line ("peerlink: Sara accepted your invite."), never to the model. OpenCode adds it to the session as a line, with no turn. Only the variant that asks for a new contact name (you already have a contact with that name) goes to the agent, because it needs an answer.

### OpenCode: the peerlink tasks list in the sidebar

In `peerlink opencode`, the session sidebar has a "peerlink tasks" section with the tasks that this session sent, newest first (at most 8), one line each, for example `● started · Sara · run the payment tests · 2m`. The dot has a status color and the word says the last state (never color alone): green for sent, delivered or queued; blue for started or waiting for approval; gray for done or replied; amber when the task waits (their session is not open, is offline, or closed before the end); red for refused, failed or expired. When a task gets its result, or will not run, OpenCode shows a short toast ("Sara replied to your task"). The list reads only `~/.peerlink/state.json` on this computer (every 2 seconds) and never starts a model turn. With no task, the section is not shown.

## Commands in any session ("Commands anywhere")

Setup adds this by itself (`--no-anywhere` leaves it out). A session where peerlink is not loaded yet runs these exact commands as a script, in about a second, with no model: `peerlink invite`, `peerlink username <name>`, `peerlink accept <link>`, `peerlink message <name>: <text>`, `peerlink reply <name>: <text>`, `peerlink task <name>: <text>`, `peerlink status`, `peerlink help`. They need the word `peerlink` first, so a coding prompt never matches. Another peerlink command (for example `peerlink share with sara`) gets an answer with the steps to load peerlink; a long sentence that starts with peerlink goes to the model. For plain words ("please add Ali") a small skill, `add-invite-or-message-a-person-with-peerlink`, lets the model answer with the exact line to type. A task's result comes back as a message, so that session gets it only after peerlink is on there (the answer says how). Only the text of a message, reply or task may have line breaks (a paste, also a big one: the filter passes the whole prompt on); every other command is one line. Any other prompt costs one short shell check (a few milliseconds). The filter is a tiny shell script in each prompt hook: in Claude Code the `peerlink-anywhere` plugin, in Codex one entry in `$CODEX_HOME/hooks.json`. The first such command also turns peerlink on ([On in one project at a time](CODING-AGENTS.md#on-in-one-project-at-a-time)). Until then the session cannot receive messages. After it, Codex can; in Claude Code, type `/reload-plugins` if peerlink says so (in VS Code open a new conversation). A name can have up to 4 words, in any script, and a link can have `< >` or quotes around it. In a Claude Code session where peerlink is on, the filter steps aside and the plugin runs the command. `peerlink uninstall` removes this filter and puts Codex's `hooks.json` back as it was.

## Windows

peerlink works on Windows 10 and 11 without WSL, with Claude Code in a terminal and with Codex. Use Git Bash, PowerShell or cmd: `peerlink` works in all of them.

- If setup says that the terminal does not find `peerlink` yet, open a new terminal. Until then, the line that setup shows works.
- Your keys are in the Windows Credential Manager. peerlink's folder is `.peerlink` in your user folder, and only you, Windows and the administrators of the computer can open it.
- A turn that handles another person's message runs no PowerShell command.
- peerlink is newer on Windows than on macOS and Linux. Our tests there use real Claude Code and Codex windows, but a model on the test computer, not a signed-in account. Antigravity CLI and `peerlink opencode` are not tested there. In WSL, peerlink works as on Linux.

## Lost computer

A lost or stolen computer holds your keys, so act soon.

**You have a backup** (made after your last key change):

1. On the new computer, run `npx -y peerlink-cli restore <file>`, then `npx -y peerlink-cli setup`.
2. In a session where peerlink is on, ask: "rotate my peerlink keys". The server then refuses the old keys, and your contacts get a notice.
3. Connect with each contact again: `peerlink invite` (or they send you a link). Until then they cannot send to you.
4. Make a new backup. The old one does not work any more.

**You have no backup:** nobody can restore or delete the old identity.

1. Tell your contacts in another way. Each one types `peerlink remove <your name>`, so nothing from the lost computer reaches their sessions.
2. On the new computer, run `npx -y peerlink-cli setup`. You get a new code.
3. Connect again with new invites.
4. Delete the old webhooks at the services (GitHub, Stripe and others), and make new ones.
