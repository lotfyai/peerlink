// A native notification on this computer (not in any coding session): used for access requests, which
// must never enter or wake a session. Best effort; tests write to PEERLINK_NOTIFY_LOG instead.
import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";

export function notifyOs(text: string): void {
  const clean = text.replace(/[\u0000-\u001f\u007f"\\]/g, " ").slice(0, 200);
  if (process.env.PEERLINK_NOTIFY_LOG) {
    appendFileSync(process.env.PEERLINK_NOTIFY_LOG, `${clean}\n`);
    return;
  }
  const done = () => {};
  if (process.platform === "darwin") execFile("osascript", ["-e", `display notification "${clean}" with title "peerlink"`], done);
  else if (process.platform === "linux") execFile("notify-send", ["peerlink", clean], done);
  else if (process.platform === "win32")
    execFile("powershell", ["-NoProfile", "-Command", `[void][System.Reflection.Assembly]::LoadWithPartialName('System.Windows.Forms'); $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; $n.ShowBalloonTip(8000, 'peerlink', '${clean.replace(/'/g, "''")}', 'Info')`], done);
}
