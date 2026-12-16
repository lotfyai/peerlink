// A native notification on this computer (not in any coding session): used for access requests, which
// must never enter or wake a session. Best effort; tests write to PEERLINK_NOTIFY_LOG instead.
// The text never becomes part of a command: osascript gets it as an argument, PowerShell reads it
// from an environment variable (a contact's name is chosen by that contact).
import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";

/** Letters, digits, spaces and plain punctuation only: no quotes of any kind, no control characters. */
export function notifyText(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N} .,:;!?()/@#+=_-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

export function notifyOs(text: string): void {
  const clean = notifyText(text);
  if (process.env.PEERLINK_NOTIFY_LOG) {
    appendFileSync(process.env.PEERLINK_NOTIFY_LOG, `${clean}\n`);
    return;
  }
  const done = () => {};
  if (process.platform === "darwin")
    execFile("osascript", ["-e", "on run argv", "-e", 'display notification (item 1 of argv) with title "peerlink"', "-e", "end run", clean], done);
  else if (process.platform === "linux") execFile("notify-send", ["--", "peerlink", clean], done);
  else if (process.platform === "win32")
    execFile(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[void][System.Reflection.Assembly]::LoadWithPartialName('System.Windows.Forms'); $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; $n.ShowBalloonTip(8000, 'peerlink', $env:PEERLINK_NOTE, 'Info')",
      ],
      { env: { ...process.env, PEERLINK_NOTE: clean } },
      done,
    );
}
