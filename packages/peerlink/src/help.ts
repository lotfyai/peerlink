// "peerlink help": every command, in five groups. Short, because most people choose from a list ("/peer"; in Codex "$peerlink").
import { answer, step, type Group } from "./say.ts";

/** The words of every day: the seven of the agent's own list ("/peer-message" ...). */
const EVERY_DAY: Group = {
  title: "Every day",
  rows: [
    ["message sara: <text>", "write to a session of Sara, or to your own"],
    ["reply <text>", "answer the newest message"],
    ["send sara a.png", "a file: text, code, pictures, PDF, 10 MB each"],
    ["share sara", "Sara can write to this session (ask, always, me)"],
    ["unshare sara", "stop it"],
    ["inbox", "what waits for your yes or no"],
    ["status", "this session, now (status all: everything)"],
  ],
};

const GROUPS = (session: string | null): Group[] => [
  {
    title: "Talk",
    rows: [
      ["message sara: <text>", "write to a session of Sara, or to your own"],
      ["message <text>", "write again to the one you wrote to last"],
      ["reply <text>", "answer the newest message (reply sara: <text>)"],
      ["send sara a.png", "text, code, pictures, PDF, 10 MB each"],
    ],
  },
  {
    title: "People and access",
    rows: [
      ["invite", "a link to connect with a person (invite off: take it back)"],
      ["accept <link>", "use an invite link"],
      ["share sara", "Sara can write to this session (ask, always, me)"],
      ["unshare sara", "stop it"],
      ["inbox", "a message, or a person, that waits for your yes or no"],
      ["ask sara", "ask for one of Sara's sessions"],
      ["block sara", "stop everything from Sara (unblock: undo it)"],
      ["remove sara", "delete a contact"],
    ],
  },
  {
    title: "See",
    rows: [
      ["status", "this session, now (status all: everything, all sessions)"],
      ["files", "files that you sent and got (read a.png)"],
      ["save a.png as img/a.png", "put a received file into the project"],
    ],
  },
  {
    title: "Other ways in",
    rows: [
      ["mcp start", "connect a chat app (Claude, ChatGPT), one time"],
      ["webhook start", "GitHub, Stripe or a script can wake it"],
      ["webhook resume", "your webhooks' commands run again, after you looked at what messages changed"],
    ],
  },
  {
    title: "You",
    rows: [
      ["rename api", session ? `a new name for this session, now ${session}` : "a new name for a session"],
      ["username", "your name, chosen one time"],
      ["email", "check a mail address for your username"],
      ["org", "your colleagues, by a work mail address"],
      ["doctor", "find and fix a problem"],
      ["service", "work for closed sessions; service stop: off"],
      ["stop work", "end the work that runs here with no window"],
    ],
  },
];

/**
 * `session`: the name of this session now; null: a terminal. `root`: what a person types in front of a command in this
 * place ("/peer", "$peerlink", or the word peerlink: root.mjs). `all`: every word ("help all"); else the words of every
 * day and the line that shows the rest.
 */
export const helpText = (session: string | null, root = "peerlink", all = false): string =>
  all
    ? answer(root === "peerlink" ? "All commands, with the word peerlink before them" : `All commands, with ${root} before them`, {
        groups: GROUPS(session),
        next: root === "$peerlink" ? step("choose from a list", "$peerlink") : step("remove peerlink, in a terminal", "peerlink uninstall"),
      })
    : `${answer(root === "peerlink" ? "The commands of every day, with the word peerlink before them" : `The commands of every day, with ${root} before them`, { groups: [EVERY_DAY] })}\n\n  All words: peerlink help all`;
