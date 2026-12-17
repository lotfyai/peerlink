// "peerlink __complete <line>": the answer to the Tab key in a terminal. cli.ts imports this file first, and
// modules run in the order of their imports, so the answer is out before the rest of peerlink (crypto, MCP) loads.
import { answerTab } from "./completion.ts";

if (process.argv[2] === "__complete") {
  answerTab(process.argv[3] ?? "");
  process.exit(0);
}
