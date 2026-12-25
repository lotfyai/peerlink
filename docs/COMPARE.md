# Do you need peerlink?

Several good tools let coding agents work together. This page says what each one is for, and when peerlink is the wrong choice. The facts come from the documents of each project, read on 22 December 2026; we did not test the other tools side by side. Did something change, or is something wrong here? Please [open an issue](https://github.com/lotfyai/peerlink/issues).

## In one minute

**For your own agents on your own computer, you probably do not need peerlink:**

- **Only Claude Code, only your own sessions:** Claude Code [sends messages between your sessions itself](https://code.claude.com/docs/en/cross-session-messaging).
- **A Codex review inside Claude Code, on one computer:** take [OpenAI's Codex plugin](https://github.com/openai/codex-plugin-cc). It has ready review commands and needs no open Codex session.
- **Many agents of one person, that start and watch each other:** look at [hcom](https://github.com/aannoo/hcom) or [agmsg](https://github.com/fujibee/agmsg).
- **A team that edits one repository with many agents:** look at [Concord](https://github.com/Get-Concord-AI/concord-mcp). It has file claims, tasks, handoffs and a dashboard. peerlink has none of these.

**peerlink is for work between different people and from outside.** Take it when one of these is true:

- You want to give work to **another person's agent**, on another computer, also when they use another coding agent.
- A person **without a coding agent** has to ask your session something, from Claude or ChatGPT.
- A **service** has to wake your open session: a failed CI run, a failed payment, a new issue.
- You want to decide, for each of them, what they can do, and to take it back at any time.

## Side by side

| | Another person's session | Claude Code with Codex | Wakes an open, idle session | Encryption between computers | Price for two people |
| :-- | :-- | :-- | :-- | :-- | :-- |
| **peerlink** | Yes, with an invite link | Yes, both ways | Yes | End-to-end between sessions; not for webhooks of services and chat apps | Free, MIT |
| **Claude Code's own messages** | Described for your own sessions only | No, Claude Code only | Yes | TLS through Anthropic; end-to-end is not stated | Part of a Claude plan |
| **Codex plugin for Claude Code** | No | Claude Code gives Codex a job and gets the result | It starts or continues its own Codex threads | One computer only | The plugin is free (Apache 2.0); Codex needs its own plan or API key |
| **agmsg** | It shares a whole team through a server that you run; we found no invite for one person or one session | Yes, both ways | Claude Code and Codex: yes, in its monitor mode or with its service | Optional end-to-end (`--e2ee`) | Free, MIT; you run the server for a second computer |
| **hcom** | Described for the devices of one person | Yes, both ways | Yes, when the agent starts with `hcom` | End-to-end with one shared key | Free, MIT |
| **Concord** | Yes, in one Cloud organization | Yes, both ways | Yes for many agents; Codex must start through Concord | End-to-end is not stated | Team plan: $15 for each person a month |

"Not stated" means that we found no sentence about it in the project's documents. It does not mean "no".

## Chat apps and services

- **peerlink:** another person's Claude or ChatGPT can ask your session with one link (ChatGPT needs a Business, Enterprise or Edu plan). GitHub, GitHub Actions, Stripe, GitLab, Slack, Linear, Sentry and your own script can wake it.
- **Claude Code** has [channels](https://code.claude.com/docs/en/channels), a research preview: messages from Telegram, Discord or iMessage and webhooks can reach a Claude Code session. You add each person to a list first.
- **Concord** connects Claude and ChatGPT apps to its Cloud. We did not check incoming webhooks there.
- For agmsg, hcom and the Codex plugin, we did not look for this.

## What the receiving person decides

This is the largest difference when the other side is another person.

- **peerlink:** you share one session with one person, in one direction. For each sender you choose one of four rows: Ask first (you see each message and say yes or no before your agent gets it), Read only (your agent answers from this project and changes nothing), Always allow (work in this project only) or It's me (only for yourself). You can take it back at once.
- **Claude Code's own messages:** a setting accepts, holds or refuses messages from your other sessions. The permissions of the receiving session stay in force.
- **Concord:** you allow a person, or the organization is open for all its members. The receiving agent keeps its own tool permissions.
- **hcom:** a device that joins has full control of the other devices. The project says to add only devices that you would give shell access to.
- **agmsg:** the access is for the whole team. We found no approval for one message or one sender in its documents.

## When peerlink is the wrong choice

- You want no account at all. peerlink needs a username and keys, also when you use it alone. (Messages between your own sessions on one computer do not go through the server.)
- You use Cursor, Gemini CLI, Copilot CLI or another agent that is not in [our list](CODING-AGENTS.md). hcom, agmsg and Concord support more agents.
- You want shared tasks, file locks, a message history on a server or a dashboard. peerlink stores no message on its server and has no dashboard.
- Your company needs a review by an outside security company. peerlink had none yet ([SECURITY.md](SECURITY.md)).
- You need every feature on Windows or Linux. Some parts work only on macOS today ([what works where](CODING-AGENTS.md)).
