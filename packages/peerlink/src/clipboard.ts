// Put text on this computer's clipboard (best effort), so the user can paste an invite link whole: a
// long link copied from a terminal can break where the screen wraps it. Off in tests (PEERLINK_NO_CLIPBOARD=1).
import { spawn } from "node:child_process";

export async function copyToClipboard(text: string): Promise<boolean> {
  if (process.env.PEERLINK_NO_CLIPBOARD === "1") return false;
  // Over SSH these commands fill the clipboard of the other computer, not the one the person pastes from.
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return false;
  const tries: Array<[string, string[]]> =
    process.platform === "darwin" ? [["pbcopy", []]] : process.platform === "win32" ? [["clip", []]] : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]];
  for (const [cmd, args] of tries) {
    const ok = await new Promise<boolean>((resolve) => {
      try {
        const p = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"] });
        p.on("error", () => resolve(false));
        p.on("close", (code) => resolve(code === 0));
        p.stdin.end(text);
      } catch {
        resolve(false);
      }
    });
    if (ok) return true;
  }
  return false;
}
