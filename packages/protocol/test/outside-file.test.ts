import { describe, expect, it } from "vitest";
import { x25519 } from "@noble/curves/ed25519.js";
import { OUTSIDE_FILE_EXTRA, lockFile, mcpProofText, openOutsideFile, randomBytes, sealOutsideFile, toB64, toB64url, unlockFile } from "../src/index.ts";
import { PAGE_FORMS } from "../../chat/src/page.ts";

const sk = randomBytes(32);
const pk = x25519.getPublicKey(sk);
const file = { name: "صورة me.jpg", bytes: randomBytes(5000) };

describe("a file from outside", () => {
  it("only its owner opens it, only under its own id, and not when one byte changed", async () => {
    const s = await sealOutsideFile(file, pk, "A1");
    expect(await openOutsideFile(s, pk, sk, "A1")).toEqual(file);
    expect(s.length).toBeLessThanOrEqual(file.bytes.length + OUTSIDE_FILE_EXTRA);
    expect(await openOutsideFile(s, pk, sk, "A2")).toBeNull();
    const other = randomBytes(32);
    expect(await openOutsideFile(s, x25519.getPublicKey(other), other, "A1")).toBeNull();
    for (const at of [0, 5, 40, s.length - 1]) {
      const bad = s.slice();
      bad[at]! ^= 1;
      expect(await openOutsideFile(bad, pk, sk, "A1"), String(at)).toBeNull();
    }
    expect(await openOutsideFile(s.slice(0, -1), pk, sk, "A1")).toBeNull();
    expect(await openOutsideFile(new Uint8Array(10), pk, sk, "A1")).toBeNull();
  });
  it("an empty file and a name that is far too long", async () => {
    expect(await openOutsideFile(await sealOutsideFile({ name: "a.txt", bytes: new Uint8Array() }, pk, "x"), pk, sk, "x")).toEqual({ name: "a.txt", bytes: new Uint8Array() });
    const long = await openOutsideFile(await sealOutsideFile({ name: `${"ض".repeat(5000)}.png`, bytes: new Uint8Array(3) }, pk, "x"), pk, sk, "x");
    expect(long!.name.endsWith(".png")).toBe(true);
  });
  it("locked for a browser: only with the key", async () => {
    const key = randomBytes(32);
    const l = await lockFile(file, key);
    expect(await unlockFile(l, key)).toEqual(file);
    expect(await unlockFile(l, randomBytes(32))).toBeNull();
  });
  it("the pages of the chat Worker make and open the same forms with the browser's own cryptography", async () => {
    const page = new Function(`${PAGE_FORMS};return{seal,unlock}`)() as { seal: (n: string, b: Uint8Array, pk: string, id: string) => Promise<Uint8Array>; unlock: (l: Uint8Array, k: string) => Promise<{ name: string; bytes: Uint8Array }> };
    expect(await openOutsideFile(await page.seal(file.name, file.bytes, toB64(pk), "A1"), pk, sk, "A1")).toEqual(file);
    const long = await openOutsideFile(await page.seal(`${"ض".repeat(5000)}.png`, new Uint8Array(3), toB64(pk), "x"), pk, sk, "x");
    expect(long!.name.endsWith(".png")).toBe(true);
    const key = randomBytes(32);
    expect(await page.unlock(await lockFile(file, key), toB64url(key))).toEqual(file);
    await expect(page.unlock(await lockFile(file, key), toB64url(randomBytes(32)))).rejects.toThrow();
  });
  it("the proof of a message without a file is never the one of a message with a file", () => {
    expect(mcpProofText("ID", "a", "F")).not.toBe(mcpProofText("ID", "F\na"));
    expect(mcpProofText("ID", "a")).toBe("ID\na");
  });
});
