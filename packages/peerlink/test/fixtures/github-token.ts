// GitHub's identity tokens for a test: our own key in place of GitHub's, and tokens signed with it (or with another key).
import { toB64url, utf8 } from "@peerlink/protocol";
import { forgetKeys, github } from "../../src/hook-oidc.ts";

const rsa = () => crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
const b64 = (v: unknown): string => toB64url(utf8(JSON.stringify(v)));

export interface FakeGithub {
  /** How often the helper asked for GitHub's keys. */
  loads: () => number;
  /** A token of a run of Sara/Shop, for this audience. `other`: signed with a key that is not GitHub's. */
  token: (aud: string, claims?: Record<string, unknown>, o?: { other?: boolean; head?: Record<string, unknown> }) => Promise<string>;
  b64: (v: unknown) => string;
  restore: () => void;
}

export async function fakeGithub(): Promise<FakeGithub> {
  const [real, other] = [await rsa(), await rsa()];
  const load = github.load;
  let loads = 0;
  let n = 0;
  forgetKeys();
  github.load = async () => {
    loads++;
    return [{ ...((await crypto.subtle.exportKey("jwk", real.publicKey)) as JsonWebKey), kid: "k1", alg: "RS256" }];
  };
  return {
    loads: () => loads,
    b64,
    token: async (aud, claims = {}, o = {}) => {
      const now = Math.floor(Date.now() / 1000);
      const body = {
        iss: "https://token.actions.githubusercontent.com", aud, iat: now, nbf: now - 5, exp: now + 300, jti: `jti-000000-${++n}`,
        repository: "Sara/Shop", repository_id: "4242", ref: "refs/heads/main", workflow: "CI", workflow_ref: "Sara/Shop/.github/workflows/ci.yml@refs/heads/main",
        event_name: "push", actor: "sara", run_id: "777", ...claims,
      };
      const signed = `${b64({ alg: "RS256", typ: "JWT", kid: "k1", ...o.head })}.${b64(body)}`;
      const s = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", (o.other ? other : real).privateKey, utf8(signed) as Uint8Array<ArrayBuffer>));
      return `${signed}.${toB64url(s)}`;
    },
    restore: () => {
      github.load = load;
      forgetKeys();
    },
  };
}
