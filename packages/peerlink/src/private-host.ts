// Is this host inside a private network? An invite link from another person must never make this computer connect there.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

function privateIp(ip: string): boolean {
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(ip);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && (b === 168 || b === 0)) || (a === 198 && (b === 18 || b === 19));
  }
  const x = ip.toLowerCase();
  return x === "::" || x === "::1" || /^f[cd]/.test(x) || /^fe[89a-f]/.test(x) || /^ff/.test(x) || /^::ffff:/.test(x) || /^64:ff9b:/.test(x);
}

/** The name itself, and every address it has now. A name that cannot be found is not private (connecting fails by itself). */
export async function isPrivateHost(hostname: string): Promise<boolean> {
  const h = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (isIP(h)) return privateIp(h);
  if (!h.includes(".") || /\.(?:local|localhost|internal|intranet|lan|home|corp|private|arpa)$/.test(h)) return true;
  const all = await lookup(h, { all: true }).catch(() => []);
  return all.some((a) => privateIp(a.address));
}
