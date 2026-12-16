// A fixed operator identity, so vitest.config.ts can set OPERATOR_CODE.
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { deriveCode } from "@peerlink/protocol";

export const OP_SIGN_SK = new Uint8Array(32).fill(7);
export const OP_BOX_SK = new Uint8Array(32).fill(9);
export const OP_CODE = deriveCode({ sign: ed25519.getPublicKey(OP_SIGN_SK), box: x25519.getPublicKey(OP_BOX_SK) });
