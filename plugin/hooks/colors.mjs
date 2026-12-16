// peerlink's colors. Brand: Ink #111418, Paper #F6F6F3, Azure #1D7CF2 (the dot; graphics only, never
// small text). Session status is always a dot and a word, never color alone: the color sits on the dot,
// the word stays in the normal text color, so it reads well on light and dark backgrounds.
export const AZURE = "#1D7CF2";

/** Session status colors, for a light and a dark background (peerlink identity, "Session status"). */
export const STATUS_COLORS = {
  light: { online: "#0F7F3D", working: "#1565D8", closed: "#6B717A", lost: "#B45309", failed: "#C4271B" },
  dark: { online: "#3CCB7F", working: "#5AA2F7", closed: "#9AA0A8", lost: "#F5A524", failed: "#F0605A" },
};

/** A light terminal background? Only COLORFGBG ("fg;bg") says so; unknown means dark. */
export function lightBackground(env = process.env) {
  const bg = Number(String(env.COLORFGBG ?? "").split(";").at(-1));
  return bg === 7 || bg === 15;
}

/** Text in a 24-bit color (the caller decides whether colors are on). */
export function paint(hex, text) {
  const n = Number.parseInt(hex.slice(1), 16);
  return `\x1b[38;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m${text}\x1b[39m`;
}
