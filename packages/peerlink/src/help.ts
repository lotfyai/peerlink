// "peerlink help": every command, in five groups. Short, because most people choose from a list ("/peer", "$peer").
import { answer, step, type Group } from "./say.ts";

const GROUPS = (session: string | null): Group[] => [
  {
    title: "Talk",
    rows: [
      ["message sara: <text>", "write to a session that Sara shared, or to your own"],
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
      ["share with sara", "Sara can write to this session"],
      ["unshare sara", "stop it"],
      ["ask sara for access", "ask for one of Sara's sessions"],
      ["requests", "who asks you"],
      ["block sara", "stop everything from Sara (unblock: undo it)"],
      ["remove sara", "delete a contact"],
    ],
  },
  {
    title: "See",
    rows: [
      ["status", "this session, and what did not arrive (status all: everything)"],
      ["sessions", "all sessions, yours and shared ones"],
      ["tasks", "tasks that you sent and got (tasks on sara: let Sara send them)"],
      ["files", "files that you sent and got (get a.png, read a.md)"],
    ],
  },
  {
    title: "Other ways in",
    rows: [
      ["mcp start", "Claude, ChatGPT or another chat app can ask this session"],
      ["webhook start", "GitHub, Stripe or a script can wake this session"],
    ],
  },
  {
    title: "You",
    rows: [
      ["rename api", session ? `a new name for this session, now ${session}` : "a new name for a session"],
      ["username", "your name, chosen one time"],
      ["email", "check a mail address for your username"],
      ["doctor", "find and fix a problem"],
    ],
  },
];

/** `session`: the name of this session now; null: a terminal. */
export const helpText = (session: string | null, codex: boolean): string => {
  const text = answer("All commands, with the word peerlink before them", { groups: GROUPS(session), next: codex ? step("choose from a list", "$peer") : step("remove peerlink, in a terminal", "peerlink uninstall") });
  return text;
};
