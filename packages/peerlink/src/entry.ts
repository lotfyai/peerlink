// dist/cli.js: what agents, hooks and people start. "serve" (or no command) from an agent that did not start a keeper itself
// (keeper-sh.ts) becomes the keeper (keeper.ts), and the keeper starts this file again as the real helper. Everything else is the command line (cli.ts, dist/main.js).
const serve = (process.argv[2] ?? "serve") === "serve";
if (serve && !process.env.PEERLINK_KEEP_FILE && process.env.PEERLINK_NO_KEEPER !== "1" && !process.stdin.isTTY) await import(new URL("./keeper.js", import.meta.url).href);
else await import(new URL("./main.js", import.meta.url).href);
export {};
