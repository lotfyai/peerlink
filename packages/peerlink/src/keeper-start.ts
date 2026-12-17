// Becomes the keeper. A window of Codex or Antigravity where peerlink slept has a past: the agent said hello to the sleeping
// server already, and a hook said which conversation woke it. That goes into the keeper's first note.
import { agyWake } from "./antigravity.ts";
import { takeWake } from "./codex-sleeper.ts";

const codex = takeWake();
const agy = codex ? null : agyWake();
const lines = codex ? codex.lines : agy ? [agy.hello] : [];
(globalThis as Record<symbol, unknown>)[Symbol.for("peerlink.keeper.start")] = {
  // The sleeping server answered the hello itself: the agent must not hear a second answer.
  hello: lines.find((l) => /"method":\s*"initialize"/.test(l)) ?? null,
  lines: lines.filter((l) => !/"method":\s*"initialize"/.test(l)),
  note: codex ? { v: 1, woken: true, thread: codex.thread, sure: false } : agy ? { v: 1, woken: true, agy: { pid: agy.agyPid, dataDir: agy.dataDir, conversation: agy.conversation, again: agy.again } } : null,
};
await import(new URL("./keeper.js", import.meta.url).href);
