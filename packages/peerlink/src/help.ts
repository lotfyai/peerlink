// "peerlink help": every command, in five groups. Short, because most people choose from a list ("/peer", "$peer").
import { answer, step, type Group } from "./say.ts";

const GROUPS = (session: string | null): Group[] => [
  {
    title: "Talk",
    rows: [
      ["message sara: <text>", "write to a session of Sara, or to your own"],
      ["message <text>", "write again to the one you wrote to last"],
      ["reply sara: <text>", "answer the last message"],
      ["task sara: <text>", "a task that Sara's session may run"],
      ["send sara the file a.png", "text, code, pictures, PDF, 10 MB each"],
    ],
  },
  {
    title: "People and access",
    rows: [
      ["invite", "a link to connect with a person"],
      ["accept <link>", "use an invite link"],
      ["uninvite", "take a link back"],
      ["share with sara", "Sara can write to this session (3 rows)"],
      ["inbox", "a message that waits for your yes or no"],
      ["unshare sara", "stop it"],
      ["ask sara for access", "ask for one of Sara's sessions"],
      ["requests", "who asks you (allow sara, deny sara)"],
      ["block sara", "stop everything from Sara (unblock: undo it)"],
      ["remove sara", "delete a contact"],
    ],
  },
  {
    title: "See",
    rows: [
      ["status", "this session, now (status all: everything)"],
      ["sessions", "all sessions, yours and shared ones"],
      ["tasks", "tasks that you sent and got"],
      ["tasks on sara", "Sara may send tasks (allow sara to run: <cmd>)"],
      ["files", "files that you sent and got (get, read a.png)"],
      ["save a.png as img/a.png", "put a received file into the project"],
    ],
  },
  {
    title: "Other ways in",
    rows: [
      ["mcp start", "Claude or ChatGPT can ask this session"],
      ["webhook start", "GitHub, Stripe or a script can wake it"],
    ],
  },
  {
    title: "You",
    rows: [
      ["rename api", session ? `a new name for this session, now ${session}` : "a new name for a session"],
      ["username", "your name, chosen one time"],
      ["email", "check a mail address for your username"],
      ["doctor", "find and fix a problem"],
      ["service", "work for closed sessions; service stop: off"],
      ["stop work", "end the work that runs here with no window"],
    ],
  },
];

/** `session`: the name of this session now; null: a terminal. */
export const helpText = (session: string | null, codex: boolean): string => {
  const text = answer("All commands, with the word peerlink before them", { groups: GROUPS(session), next: codex ? step("choose from a list", "$peer") : step("remove peerlink, in a terminal", "peerlink uninstall") });
  return text;
};
