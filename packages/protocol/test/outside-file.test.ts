import { describe, expect, it } from "vitest";
import { x25519 } from "@noble/curves/ed25519.js";
import {
  CHECKED_FILE_EXTRA,
  OUTSIDE_FILE_EXTRA,
  chatAppName,
  chatMessageId,
  chatFolder,
  chatNameTag,
  chatProof,
  chatProofText,
  equalName,
  chatSameHolds,
  chatSameProof,
  lockChatAnswer,
  lockChatFirst,
  lockChatName,
  lockCheckedFile,
  lockFile,
  lockForPage,
  openChatAnswer,
  openChatFirst,
  openChatName,
  openCheckedFile,
  openForPage,
  openOutsideFile,
  randomBytes,
  sealCheckedFile,
  sealOutsideFile,
  splitChatMessageId,
  toB64,
  toB64url,
  toHex,
  ulid,
  unlockCheckedFile,
  unlockFile,
} from "../src/index.ts";
import { sha256 } from "@noble/hashes/sha2.js";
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
  it("the checked forms: the SHA-256 of the file is inside, and the receiver checks every byte", async () => {
    // A JPEG with Exif, an ICC profile and an MPF segment: it arrives byte for byte.
    const jpeg = { name: "cam.jpg", bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 8, 0x45, 0x78, 0x69, 0x66, 0, 0, 0xff, 0xe2, 0, 14, 0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0, 0xff, 0xe2, 0, 6, 0x4d, 0x50, 0x46, 0, 0xff, 0xd9]) };
    const sum = toHex(sha256(jpeg.bytes));
    const s = await sealCheckedFile(jpeg, pk, "A1");
    expect(s[0]).toBe(3);
    expect(await openCheckedFile(s, pk, sk, "A1")).toEqual({ ...jpeg, sha256: sum });
    expect(s.length).toBeLessThanOrEqual(jpeg.bytes.length + CHECKED_FILE_EXTRA);
    // Another id, another key, one byte changed, and the form with no SHA-256 inside: nothing opens.
    expect(await openCheckedFile(s, pk, sk, "A2")).toBeNull();
    const other = randomBytes(32);
    expect(await openCheckedFile(s, x25519.getPublicKey(other), other, "A1")).toBeNull();
    const bad = s.slice();
    bad[60]! ^= 1;
    expect(await openCheckedFile(bad, pk, sk, "A1")).toBeNull();
    expect(await openCheckedFile(await sealOutsideFile(jpeg, pk, "A1"), pk, sk, "A1")).toBeNull();
    expect(await openOutsideFile(s, pk, sk, "A1")).toBeNull();
    // Locked for a browser.
    const key = randomBytes(32);
    const l = await lockCheckedFile(jpeg, key);
    expect(l[0]).toBe(4);
    expect(await unlockCheckedFile(l, key)).toEqual({ ...jpeg, sha256: sum });
    expect(await unlockCheckedFile(l, randomBytes(32))).toBeNull();
    expect(await unlockFile(l, key)).toBeNull();
    expect(await unlockCheckedFile(await lockFile(jpeg, key), key)).toBeNull();
  });
  it("the pages of the chat Worker make and open the same forms with the browser's own cryptography", async () => {
    const page = new Function(`${PAGE_FORMS};return{seal,unlock}`)() as { seal: (n: string, b: Uint8Array, pk: string, id: string) => Promise<Uint8Array>; unlock: (l: Uint8Array, k: string) => Promise<{ name: string; bytes: Uint8Array }> };
    const sum = toHex(sha256(file.bytes));
    expect(await openCheckedFile(await page.seal(file.name, file.bytes, toB64(pk), "A1"), pk, sk, "A1")).toEqual({ ...file, sha256: sum });
    const long = await openCheckedFile(await page.seal(`${"ض".repeat(5000)}.png`, new Uint8Array(3), toB64(pk), "x"), pk, sk, "x");
    expect(long && long !== "changed" && long.name.endsWith(".png")).toBe(true);
    const key = randomBytes(32);
    expect(await page.unlock(await lockCheckedFile(file, key), toB64url(key))).toEqual(file);
    await expect(page.unlock(await lockCheckedFile(file, key), toB64url(randomBytes(32)))).rejects.toThrow();
    // The form with no SHA-256 inside is not opened by the page any more.
    await expect(page.unlock(await lockFile(file, key), toB64url(key))).rejects.toThrow();
  });
});

describe("a chat app as a sender: what the chat Worker and the helper make in the same way", () => {
  const [key, other] = [randomBytes(32), randomBytes(32)];

  it("one rule for equal names", () => {
    for (const [a, b] of [["SHOP", "shop"], ["  shop ", "shop"], ["ｓｈｏｐ", "shop"], ["Café", "cafe"], ["متجر أحمد", "متجر احمد"], ["my-shop", "my shop"], ["shop\u200b", "shop"]] as const) expect(equalName(a), `${a} = ${b}`).toBe(equalName(b));
    for (const [a, b] of [["shop", "shop2"], ["shop", "sho"], ["shop", "shops"], ["payments", "payment"], ["a b", "ab"]] as const) expect(equalName(a)).not.toBe(equalName(b));
    // The tag of a name: the same for equal names, another one for another key (two chat apps), and no part of a name fits.
    expect(chatNameTag(key, "SHOP ")).toBe(chatNameTag(key, "shop"));
    expect(chatNameTag(key, "shop")).not.toBe(chatNameTag(other, "shop"));
    expect(chatNameTag(key, "shop")).toMatch(/^[0-9a-f]{64}$/);
    expect(chatNameTag(key, "sho")).not.toBe(chatNameTag(key, "shop"));
    // Two sessions of one chat app with one name: each tag holds its folder, and the name alone fits neither.
    const [a, b] = [chatNameTag(key, "api", chatFolder("/Users/omar/client-a/api")), chatNameTag(key, "api", chatFolder("C:\\work\\client-b\\api"))];
    expect(new Set([a, b, chatNameTag(key, "api")]).size).toBe(3);
    expect([chatFolder("/Users/omar/client-a/api"), chatFolder("C:\\work\\client-b\\api"), chatFolder("/api"), chatFolder("/x/a\"b/c\nd")]).toEqual(["client-a/api", "client-b/api", "api", "a b/c d"]);
  });

  it("a locked name, an answer and the words for a page open only with their own key", () => {
    const name = lockChatName(key, "shop", "projects/shop");
    expect([openChatName(key, name), openChatName(other, name)]).toEqual([{ name: "shop", folder: "projects/shop", two: false }, null]);
    expect(openChatName(key, lockChatName(key, "api", "client-a/api", true))).toEqual({ name: "api", folder: "client-a/api", two: true });
    // A locked name never opens as an answer, and an answer never as a name.
    expect(openChatAnswer(key, name)).toBeNull();
    const about = { id: ulid(), tag: chatNameTag(key, "shop") };
    const answer = lockChatAnswer(key, "41 tests ran", about);
    expect([openChatAnswer(key, answer), openChatAnswer(other, answer), openChatName(key, answer)]).toEqual([{ ...about, text: "41 tests ran" }, null, null]);
    // S10 of the sixth review: an answer holds its message and its session; a text that a key locked with no such head opens as nothing.
    expect(openChatAnswer(key, lockChatName(key, "x\ny"))).toBeNull();
    // The helper's word that one message is a repeat of another: only the app's key makes it.
    const [asked, one] = [ulid(), ulid()];
    expect([chatSameHolds(key, asked, one, chatSameProof(key, asked, one)), chatSameHolds(key, one, asked, chatSameProof(key, asked, one)), chatSameHolds(other, asked, one, chatSameProof(key, asked, one)), chatSameHolds(key, asked, one, undefined)]).toEqual([true, false, false, false]);
    // Words for a page with no token: the key comes from the plain address or link, never from its hash.
    const link = toB64url(randomBytes(16));
    const words = lockForPage(link, "shop");
    expect([openForPage(link, words), openForPage(toHex(sha256(new TextEncoder().encode(link))), words), openForPage(toB64url(randomBytes(16)), words)]).toEqual(["shop", null, null]);
    const first = lockChatFirst(link, { session: "shop", row: "me" });
    expect([openChatFirst(link, first), openChatFirst("x".repeat(22), first), openChatFirst(link, lockForPage(link, '{"session":"shop","row":"admin"}')), openChatFirst(link, "")]).toEqual([{ session: "shop", row: "me" }, null, null, null]);
    // More sessions, chosen while the address waited: how many, and nothing that is no number.
    for (const [more, says] of [[2, { more: 2 }], [0, {}], [-1, {}], ["9", {}], [1e6, { more: 99 }]] as const) expect(openChatFirst(link, lockForPage(link, JSON.stringify({ session: "shop", row: "read", more })))).toEqual({ session: "shop", row: "read", ...says });
    for (const bad of ["", "AAAA", "not base64 !", toB64(randomBytes(10))]) expect([openChatName(key, bad), openChatAnswer(key, bad), openForPage(link, bad)]).toEqual([null, null, null]);
  });

  it("the proof holds the session, the time, the text and the file", () => {
    const m = { id: ulid(), text: "run the tests", tag: chatNameTag(key, "shop"), at: 1_800_000_000_000 };
    const p = chatProof(key, m);
    expect(p).toMatch(/^[0-9a-f]{64}$/);
    for (const change of [{ tag: chatNameTag(key, "payments") }, { at: m.at + 1 }, { text: "run the test" }, { id: ulid() }, { file: ulid() }]) expect(chatProof(key, { ...m, ...change }), JSON.stringify(change)).not.toBe(p);
    expect(chatProof(other, m)).not.toBe(p);
    // A message without a file is never one with a file whose text starts like an id.
    const file = ulid();
    expect(chatProofText({ ...m, file })).not.toBe(chatProofText({ ...m, text: `${file}\n${m.text}` }));
  });

  it("the id that a chat app gets holds a part of the session's tag", () => {
    const [id, tag] = [ulid(), chatNameTag(key, "shop")];
    const full = chatMessageId(id, tag);
    expect(full).toBe(`${id}.${tag.slice(0, 16)}`);
    expect(splitChatMessageId(full)).toEqual({ id, tag: tag.slice(0, 16) });
    for (const bad of [id, `${id}.`, `${id}.zz`, `../x.${tag.slice(0, 16)}`, `${id}.${tag}`, 5, null, undefined]) expect(splitChatMessageId(bad)).toBeNull();
  });

  it("the name of a chat app comes from the checked host, and always ends with chat", () => {
    expect([chatAppName("claude.ai"), chatAppName("claude.com"), chatAppName("chatgpt.com"), chatAppName("chat.openai.com"), chatAppName("gemini.google.com"), chatAppName("grok.com"), chatAppName("chat.mistral.ai")]).toEqual(["claude chat", "claude chat", "chatgpt chat", "chatgpt chat", "gemini chat", "grok chat", "mistral chat"]);
    // An app that peerlink does not know has its host as the name: it can never have one of the known names.
    expect([chatAppName("claude.ai.evil.example"), chatAppName("evil-claude.ai"), chatAppName("Chat.Example.org"), chatAppName("", true), chatAppName("claude.ai", true), chatAppName("")]).toEqual(["claude.ai.evil.example chat", "evil-claude.ai chat", "chat.example.org chat", "local app chat", "local app chat", "unknown app chat"]);
  });
});
