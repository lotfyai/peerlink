// The Directory in many objects. One Durable Object does about 1,000 simple requests a second, so nothing that grows with the
// number of people may meet in one object. Each row lives in exactly one object, named by what it is looked up with:
//
//   k-<xx>  webhook, invite and MCP addresses      xx: the first 2 characters of the address's hash (256 objects)
//   n-<xx>  usernames (a name is unique)           xx: of the hash of the name's look-alike form    (256 objects)
//   c-<xx>  what one code owns on the whole relay  xx: the last 2 characters of the code            (1,024 objects)
//   i-<xx>  counts of one network and day          xx: of the hash of its largest network           (256 objects)
//   o-<xx>  the members of orgs (org-book.ts)       xx: the first 2 characters of the org's id        (256 objects)
//   stats   the usage counters (a sample)
//   global  bytes in the file bucket and the verified email (a few requests a day for each person, or none), and the
//           copy of the rows above for the way back to an older relay (DIRECTORY_MIRROR)
//
// An object costs nothing while nobody uses it. The numbers must never change: a row would be looked up in the wrong object.
import { normalizeCode, usernameSkeleton } from "@peerlink/protocol";
import { sha256Hex, type Env } from "./util.ts";

type Env_ = Pick<Env, "DIRECTORY">;

export const GLOBAL = "global";
export const STATS = "stats";
export const keyShard = (hash: string): string => `k-${hash.slice(0, 2)}`;
export const nameShard = async (name: string): Promise<string> => `n-${(await sha256Hex(`name\n${usernameSkeleton(name)}`)).slice(0, 2)}`;
export const codeShard = (code: string): string => `c-${(normalizeCode(code) ?? code).slice(-2).toLowerCase()}`;
/** `nets`: ipHash(). The /64, the /56 and the /48 of one address are counted together, so they live in one object. */
export const netShard = (nets: string): string => `i-${nets.split(",").pop()!.slice(0, 2)}`;

/** `id`: the keyed hash of the org's mail domain. All members of one org are in one object: a list is one request. */
export const orgShard = (id: string): string => `o-${id.slice(0, 2)}`;
export const orgs = (env: Env_, id: string) => env.DIRECTORY.getByName(orgShard(id));

export const keys = (env: Env_, hash: string) => env.DIRECTORY.getByName(keyShard(hash));
export const names = async (env: Env_, name: string) => env.DIRECTORY.getByName(await nameShard(name));
export const codes = (env: Env_, code: string) => env.DIRECTORY.getByName(codeShard(code));
export const nets = (env: Env_, hashes: string) => env.DIRECTORY.getByName(netShard(hashes));
export const stats = (env: Env_) => env.DIRECTORY.getByName(STATS);
/** Not for anything that grows with each message, login or request. */
export const global = (env: Env_) => env.DIRECTORY.getByName(GLOBAL);

/**
 * A question that changes nothing, or that can be asked again with the same result: when the object moved or restarted at this
 * moment, ask again after a short random wait. An object with too much work is not asked again: that makes it worse.
 */
export async function again<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      const { retryable, overloaded } = e as { retryable?: boolean; overloaded?: boolean };
      if (!retryable || overloaded || i >= 2) throw e;
      await new Promise((r) => setTimeout(r, Math.random() * 100 * 2 ** i));
    }
  }
}
