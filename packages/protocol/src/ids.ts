import { CROCKFORD, randomBytes, toB64url } from "./encoding.ts";

/** ULID: 48-bit time + 80-bit randomness, Crockford base32, 26 chars. */
export function ulid(now: number = Date.now()): string {
  let t = now;
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const r = randomBytes(10);
  let rand = "";
  let buf = 0;
  let bits = 0;
  for (const b of r) {
    buf = (buf << 8) | b;
    bits += 8;
    while (bits >= 5) {
      rand += CROCKFORD[(buf >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buf &= (1 << bits) - 1;
  }
  return time + rand;
}

export const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** Random URL-safe token with `bits` of entropy. */
export function randomToken(bits = 128): string {
  return toB64url(randomBytes(Math.ceil(bits / 8)));
}

/** Readable random session name, e.g. "blue-otter". */
const ADJ = [
  "amber", "blue", "brave", "bright", "calm", "clever", "coral", "crisp", "dusty", "eager",
  "fair", "gentle", "golden", "green", "happy", "jolly", "keen", "kind", "lively", "lucky",
  "mellow", "misty", "noble", "olive", "proud", "quick", "quiet", "rapid", "rosy", "rusty",
  "sandy", "sharp", "shy", "silver", "sly", "snowy", "solar", "steady", "sunny", "swift",
  "tidy", "warm", "wild", "wise", "witty", "young", "zesty", "bold",
];
const ANIMAL = [
  "otter", "falcon", "panda", "lynx", "heron", "badger", "beaver", "bison", "camel", "cobra",
  "crane", "dingo", "eagle", "ferret", "gecko", "goose", "hare", "ibis", "jackal", "koala",
  "lemur", "llama", "marten", "moose", "newt", "orca", "owl", "puffin", "quail", "raven",
  "robin", "seal", "shrew", "sloth", "swan", "tapir", "tiger", "toucan", "turtle", "viper",
  "walrus", "whale", "wolf", "yak", "zebra", "fox", "lark", "mole",
];

export function randomSessionName(): string {
  const r = randomBytes(2);
  return `${ADJ[r[0]! % ADJ.length]}-${ANIMAL[r[1]! % ANIMAL.length]}`;
}

export const SESSION_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/**
 * Reserved session name for control messages between two people's helpers (share, unshare, access
 * requests): the relay gives a copy to every live session of the recipient, and helpers never show it.
 */
export const CONTROL_SESSION = "x-control";
export const INSTANCE_RE = /^[a-z0-9]{6}$/;

export function isSessionName(s: unknown): s is string {
  return typeof s === "string" && SESSION_RE.test(s);
}

/** A delivery target: "name" (any instance) or "name~inst" (one instance when names repeat). */
export function isSessionTarget(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const [name, inst, extra] = s.split("~");
  return extra === undefined && isSessionName(name) && (inst === undefined || INSTANCE_RE.test(inst));
}

export function splitTarget(s: string): { name: string; instance: string | null } {
  const [name, inst] = s.split("~");
  return { name: name!, instance: inst ?? null };
}

/** Random 6-char instance id for one helper process. */
export function randomInstanceId(): string {
  const r = randomBytes(6);
  const abc = "abcdefghijkmnpqrstuvwxyz23456789";
  let out = "";
  for (const b of r) out += abc[b % abc.length];
  return out;
}

/** Session name from a folder name: lowercase, safe characters, max 32. */
export function sessionNameFromFolder(folder: string): string {
  const s = folder
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 32);
  return s || "session";
}
