// Files between the person of a chat app and ONE session: the tool, the links, and what must not work (CASES.md, section
// CHATONE, part 4). A link belongs to the session that the chat app named; the page says its name and never asks.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatHash, fromB64, lockCheckedFile, lockForPage, randomBytes, sealCheckedFile, sealOutsideFile, toB64url, unlockCheckedFile } from "@peerlink/protocol";
import { fetchFromChat } from "../src/files.ts";
import { PAGE_FORMS } from "../src/page.ts";
import { ChatApp, ISSUER } from "./client.ts";
import { FakeRelay } from "./fake-relay.ts";

let relay: FakeRelay;
let app: ChatApp;
let id = "";
const photo = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const sha = async (b: Uint8Array): Promise<string> => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>))].map((x) => x.toString(16).padStart(2, "0")).join("");

beforeEach(async () => {
  relay = new FakeRelay();
  const addr = relay.start();
  app = new ChatApp(`${ISSUER}/m/${addr}`, relay);
  await app.finish((await app.press(await app.begin())).next);
  id = relay.addrs.get(chatHash(addr))!.app;
  relay.share("shop", id);
  relay.share("payments", id);
});
afterEach(() => vi.unstubAllGlobals());

const openLink = async (session = "shop", message = "Save it as me.png"): Promise<{ link: string; message_id: string }> => (await app.tool("peerlink_send_file", { session, message })).structuredContent;
const put = (link: string, body: BodyInit, headers: Record<string, string> = {}) => app.fetch(link, { method: "PUT", body, headers });
const hashOfLink = (link: string): string => chatHash(link.split("/f/")[1]!);

describe("peerlink_send_file with a link", () => {
  it("the page names the session", async () => {
    relay.onMessage = () => "Saved.";
    const r = await app.tool("peerlink_send_file", { session: "shop", message: "Save it as me.png" });
    const a = r.structuredContent;
    expect(a).toMatchObject({ state: "waiting_for_file", session: "shop", account: "omar", link: expect.stringMatching(new RegExp(`^${ISSUER}/f/[A-Za-z0-9_-]{22}$`)) });
    // No command for the model: a server's text is never run (the directory's rule). The person chooses the file.
    expect(a.upload_command).toBeUndefined();
    expect(JSON.stringify(r)).not.toMatch(/curl|upload_command/);
    expect(r.content[0].text).toContain(`Open this link and choose the file for "shop": ${a.link} (one file, 30 minutes).`);
    // The link belongs to that one session and this app from the moment it is made.
    expect(relay.msgs.get([...relay.msgs.keys()][0]!)).toMatchObject({ session: { name: "shop" }, state: "upload", app: id });
    const page = await app.fetch(a.link);
    const html = await page.text();
    // The person sees where the file goes before choosing it. The page has no choice of a session.
    expect(html).toContain("<title>Send a file to &#34;shop&#34;</title>");
    expect(html).toContain("<h1>Send a file to &#34;shop&#34;</h1>");
    expect(html).not.toMatch(/payments|<select|name="session"/);
    const csp = page.headers.get("content-security-policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toMatch(/script-src 'nonce-[0-9a-f-]{36}'/);
    expect(html).toContain(`<script nonce="${/nonce-([0-9a-f-]+)/.exec(csp)![1]}">`);
    const early = await app.tool("peerlink_get_answer", { message_id: a.message_id });
    expect(early.structuredContent).toMatchObject({ state: "waiting_for_file", session: "shop", tell_user: expect.stringContaining("did not come yet") });
    // What the browser then sends: sealed for the session's computer, with the SHA-256 of the file inside. This Worker passes it on without reading it.
    const c = JSON.parse(/id="c">(.*?)<\/script>/.exec(html)![1]!);
    expect(c).toMatchObject({ max: 10_000, pk: expect.any(String), id: expect.any(String) });
    const sealed = await sealCheckedFile({ name: "me.png", bytes: photo }, fromB64(c.pk), c.id);
    const up = await put(a.link, sealed as Uint8Array<ArrayBuffer>, { "x-peerlink-sealed": "1" });
    expect([up.status, await up.text()]).toEqual([200, "Sent. The coding session has the file now.\n"]);
    expect(relay.files).toEqual([{ name: "me.png", bytes: photo, sha256: await sha(photo), text: "Save it as me.png", session: "shop" }]);
    expect((await app.tool("peerlink_get_answer", { message_id: a.message_id })).structuredContent).toMatchObject({ state: "answered", session: "shop", answer: "Saved." });
  });

  it("the browser's own code makes the form that the session's computer opens, byte for byte", async () => {
    const { link } = await openLink();
    const c = JSON.parse(/id="c">(.*?)<\/script>/.exec(await (await app.fetch(link)).text())![1]!);
    // The same text that the page runs (page.ts FORMS), in this runtime's WebCrypto.
    const forms = new Function(`${PAGE_FORMS}; return { seal, unlock };`)() as { seal: (n: string, b: Uint8Array, pk: string, id: string) => Promise<Uint8Array>; unlock: (l: Uint8Array, k: string) => Promise<{ name: string; bytes: Uint8Array }> };
    // A JPEG with Exif, an ICC profile and an MPF segment: every byte arrives.
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 8, 0x45, 0x78, 0x69, 0x66, 0, 0, 0xff, 0xe2, 0, 14, 0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0, 0xff, 0xe2, 0, 6, 0x4d, 0x50, 0x46, 0, 0xff, 0xd9]);
    const sealed = await forms.seal("cam.jpg", jpeg, c.pk, c.id);
    expect(sealed[0]).toBe(3);
    expect((await put(link, sealed as Uint8Array<ArrayBuffer>, { "x-peerlink-sealed": "1" })).status).toBe(200);
    expect(relay.files[0]).toMatchObject({ name: "cam.jpg", bytes: jpeg, sha256: await sha(jpeg) });
    // One byte of the sealed file changed on the way: the session's computer takes nothing.
    const other = await openLink("payments");
    const c2 = JSON.parse(/id="c">(.*?)<\/script>/.exec(await (await app.fetch(other.link)).text())![1]!);
    const bad = await forms.seal("cam.jpg", jpeg, c2.pk, c2.id);
    bad[bad.length - 3]! ^= 1;
    expect((await put(other.link, bad as Uint8Array<ArrayBuffer>, { "x-peerlink-sealed": "1" })).status).toBe(422);
    // The form of before (no SHA-256 inside) is not taken as a sealed file.
    expect((await put(other.link, (await sealOutsideFile({ name: "a.png", bytes: photo }, fromB64(c2.pk), c2.id)) as Uint8Array<ArrayBuffer>, { "x-peerlink-sealed": "1" })).status).toBe(400);
    expect(relay.files).toHaveLength(1);
    // A file of the session for the person: the same code opens the locked form, and refuses changed bytes.
    const key = randomBytes(32);
    const locked = await lockCheckedFile({ name: "report.pdf", bytes: jpeg }, key);
    expect(await forms.unlock(locked, toB64url(key))).toEqual({ name: "report.pdf", bytes: jpeg });
    await expect(forms.unlock(locked, toB64url(randomBytes(32)))).rejects.toThrow();
  });

  it("no name, no link", async () => {
    for (const args of [{ message: "save it" }, { session: "", message: "save it" }, { session: "pay", message: "save it" }, { session: "billing", message: "save it" }]) {
      const r = await app.tool("peerlink_send_file", args);
      expect(r.structuredContent).toMatchObject({ state: "not_shared", sessions: [{ session: "shop", state: "open" }, { session: "payments", state: "open" }] });
      expect(r.structuredContent.link).toBeUndefined();
      expect(r.content[0].text).toMatch(/^Nothing was sent\. No coding session (?:was named|with the name "(?:pay|billing)" is shared with this chat app)\. Shared: shop \(open\), payments \(open\)\.$/);
    }
    expect([relay.links.size, relay.msgs.size]).toEqual([0, 0]);
    // A closed session: no link either.
    relay.session("shop").state = "closed";
    const closed = await app.tool("peerlink_send_file", { session: "shop", message: "x" });
    expect([closed.structuredContent.state, closed.structuredContent.link, relay.links.size]).toEqual(["closed", undefined, 0]);
    expect((await app.tool("peerlink_send_file", { session: "shop", message: " " })).isError).toBe(true);
  });

  it("a name the relay cannot make", async () => {
    const { link } = await openLink("shop");
    const l = relay.links.get(hashOfLink(link))!;
    // The relay has only the hash of the link. It tries another name: locked with a key from the hash, from another link, and in plain.
    for (const forged of [lockForPage(hashOfLink(link), "payments"), lockForPage(toB64url(randomBytes(16)), "payments"), btoa("payments"), ""]) {
      l.name = forged;
      const html = await (await app.fetch(link)).text();
      // A name that does not open: the page shows no name.
      expect(html).toContain("<h1>Send a file to your coding session</h1>");
      expect(html).not.toContain("payments");
    }
    l.name = lockForPage(link.split("/f/")[1]!, "shop");
    expect(await (await app.fetch(link)).text()).toContain("Send a file to &#34;shop&#34;");
  });

  it("a link works one time; a guessed link, a wrong form and a name in the address give nothing", async () => {
    const { link } = await openLink();
    expect((await put(`${link}/a.png`, photo)).status).toBe(200);
    // (A plain file from a program: this Worker sealed it, with the SHA-256 that the session's computer checks.)
    expect(relay.files[0]).toMatchObject({ name: "a.png", bytes: photo, sha256: await sha(photo), session: "shop" });
    for (const r of [await put(`${link}/b.png`, photo), await app.fetch(link), await put(`${ISSUER}/f/${toB64url(randomBytes(16))}/a.png`, photo), await app.fetch(`${ISSUER}/f/${toB64url(randomBytes(16))}`)]) expect(r.status).toBe(410);
    expect((await put(`${ISSUER}/f/short/a.png`, photo)).status).toBe(404);
    expect((await app.fetch(`${link}/a/b.png`, { method: "PUT", body: photo })).status).toBe(404);
    expect(relay.files).toHaveLength(1);
  });

  it("wrong sizes and kinds are refused, and the link still works after that", async () => {
    const { link } = await openLink();
    expect((await put(`${link}/big.png`, new Uint8Array(10_001))).status).toBe(413);
    expect((await put(`${link}/empty.txt`, new Uint8Array())).status).toBe(400);
    expect((await put(link, photo)).status).toBe(400); // no name
    expect((await put(link, photo, { "x-peerlink-sealed": "1" })).status).toBe(400); // not sealed
    for (const n of ["run.exe", "page.svg", "a.zip", "noending", "%E0%A4%A.png"]) expect([400, 415], n).toContain((await put(`${link}/${n}`, photo)).status);
    expect(relay.files).toEqual([]);
    // A name with folders in it keeps its last part only.
    expect((await put(`${link}/..%2F..%2F.ssh%2Fx.png`, photo)).status).toBe(200);
    expect(relay.files[0]!.name).toBe("x.png");
  });

  it("a link ends with its session", async () => {
    const { link } = await openLink("shop");
    relay.session("shop").state = "closed";
    const page = await app.fetch(link);
    expect([page.status, (await page.text()).includes("This link does not work any more")]).toEqual([410, true]);
  });

  it("another web page cannot use a link through its visitor, and no answer is ever a page of this address", async () => {
    const { link } = await openLink();
    const pre = await app.fetch(link, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "PUT" } });
    expect(pre.headers.get("access-control-allow-origin")).toBeNull();
    const r = await put(`${link}/a.html`, "<script>alert(1)</script>");
    expect(r.headers.get("content-type")).toContain("text/plain");
    expect(await r.text()).not.toContain("alert");
  });

  it("a disconnected app: one clear sentence, no link", async () => {
    relay.apps.clear();
    const gone = await app.tool("peerlink_send_file", { session: "shop", message: "x" });
    expect(gone.content[0].text).toBe("The owner of the coding sessions ended this connection. To connect again, the user needs a new code: the owner types in a coding session: peerlink mcp start");
    expect(relay.links.size).toBe(0);
  });
});

describe("a file of the session", () => {
  /** The session's answer with one file, as the helper writes it (packages/peerlink/src/chat-desk.ts fileFor). */
  const give = async (name: string, bytes: Uint8Array, text = "here it is"): Promise<string> => {
    const key = randomBytes(32);
    const link = toB64url(randomBytes(16));
    const locked = await lockCheckedFile({ name, bytes }, key);
    const line = `File ${name} (${bytes.length} bytes). The user opens this link to save it (it works while this session is open, until the file is saved, at most 24 hours): ${ISSUER}/f/${link}#${toB64url(key)}`;
    const m = relay.answer(null, `${text}\n\n${line}`, true, { app: id, session: "shop" });
    relay.links.set(chatHash(link), { dir: "out", id: "01KCST00000000000000000001", state: "open", until: Date.now() + 9999, maxBytes: 1, boxPk: "", name: lockForPage(link, "shop"), msg: m, out: locked });
    return link;
  };

  it("a picture goes to the chat's model as an image, a text file as text; no link and no page, and the file is taken one time", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const link = await give("me.png", png);
    const r = await app.tool("peerlink_get_answer", {});
    expect(r.content.map((b: { type: string }) => b.type)).toEqual(["text", "text", "image"]);
    expect(r.content[0].text).toContain("here it is");
    expect(r.content[1].text).toBe(`File me.png (${png.length} bytes):`);
    expect(r.content[2].mimeType).toBe("image/png");
    expect(fromB64(r.content[2].data)).toEqual(png);
    expect(JSON.stringify(r)).not.toContain("/f/");
    expect(r.structuredContent.answer).toBe(`here it is\n\nFile me.png (${png.length} bytes): a picture, in this result.`);
    // The inner link ended: no page, no route, and a second read says it.
    expect(relay.links.has(chatHash(link))).toBe(false);
    expect((await app.fetch(`${ISSUER}/f/${link}`)).status).toBe(410);
    expect((await app.fetch(`${ISSUER}/f/${link}/get`, { method: "POST" })).status).not.toBe(200);
    // A text file (valid UTF-8, no NUL byte): its exact content.
    const md = new TextEncoder().encode("# Report\n\nAll green ✓\n");
    await give("report.md", md, "the report");
    const t = await app.tool("peerlink_get_answer", {});
    expect(t.content.at(-1).text).toBe(`File report.md (${md.length} bytes):\n\n# Report\n\nAll green ✓\n`);
  });

  it("a file that cannot be content: one sentence, no link (too large, or not a picture or a text)", async () => {
    await give("data.bin", new Uint8Array([1, 0, 2, 0, 3]), "binary");
    const bin = await app.tool("peerlink_get_answer", {});
    expect(bin.content.at(-1).text).toBe("data.bin (5 bytes) cannot be shown in a chat: a chat shows pictures and text files only.");
    expect(JSON.stringify(bin)).not.toContain("/f/");
    const big = new Uint8Array(70_000).fill(65);
    await give("big.txt", big, "big text");
    expect((await app.tool("peerlink_get_answer", {})).content.at(-1).text).toBe("big.txt (70000 bytes) cannot be shown in a chat: it is too large.");
  });
});

describe("ChatGPT gives the file itself", () => {
  const ua = { "user-agent": "openai-mcp/1.0.0" };
  const file = { download_url: "https://files.oaiusercontent.com/file-1?sig=x", file_id: "file_1", file_name: "me.png" };
  const store = (r: () => Response) => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (u: URL | string) => (calls.push(String(u)), r()));
    return calls;
  };

  it("only ChatGPT sees the file field, in the form that its documents ask for", async () => {
    const tool = async (h: Record<string, string>) => (await app.rpc("tools/list", {}, h)).result.tools.find((t: { name: string }) => t.name === "peerlink_send_file");
    const gpt = await tool(ua);
    expect(gpt._meta).toEqual({ "openai/fileParams": ["file"] });
    expect(Object.keys(gpt.inputSchema.properties.file.properties)).toEqual(["download_url", "file_id", "mime_type", "file_name"]);
    expect(gpt.inputSchema.properties.file.required).toEqual(["download_url", "file_id"]);
    const other = await tool({});
    expect(other._meta).toBeUndefined();
    expect(Object.keys(other.inputSchema.properties)).toEqual(["session", "folder", "message"]);
  });

  it("ChatGPT, a named session", async () => {
    relay.onMessage = (_t, _id, s) => `Saved in ${s}.`;
    store(() => new Response(photo));
    expect((await app.tool("peerlink_send_file", { session: "payments", message: "Save it", file })).structuredContent).toMatchObject({ state: "answered", session: "payments", account: "omar", answer: "Saved in payments." });
    expect(relay.files).toEqual([{ name: "me.png", bytes: photo, sha256: await sha(photo), text: "Save it", session: "payments" }]);
    // No name: from the type.
    store(() => new Response(photo, { headers: { "content-type": "image/png" } }));
    await app.tool("peerlink_send_file", { session: "shop", message: "Save it again", file: { ...file, file_name: undefined } });
    expect(relay.files[1]).toMatchObject({ name: "file.png", session: "shop" });
    // No session named: the file is not even fetched from the store... nothing is sent.
    const calls = store(() => new Response(photo));
    const no = await app.tool("peerlink_send_file", { message: "Save it", file });
    expect([no.structuredContent.state, calls, relay.files.length]).toEqual(["not_shared", [], 2]);
  });

  it("no other server is asked, no redirect is followed, and nothing too big comes in", async () => {
    const calls = store(() => new Response(photo));
    for (const u of ["http://files.oaiusercontent.com/a", "https://evil.example/a", "https://oaiusercontent.com.evil.example/a", "https://evil-openai.com/a", "https://x@files.oaiusercontent.com/a", "https://files.oaiusercontent.com:8443/a", "https://169.254.169.254/", "file:///etc/passwd", ""])
      expect((await app.tool("peerlink_send_file", { session: "shop", message: "x", file: { ...file, download_url: u } })).isError, u).toBe(true);
    expect(calls).toEqual([]);
    store(() => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }));
    expect((await app.tool("peerlink_send_file", { session: "shop", message: "x", file })).isError).toBe(true);
    store(() => new Response(new Uint8Array(101)));
    expect(await fetchFromChat(file.download_url, 100)).toEqual({ no: expect.stringContaining("at most") });
    expect((await app.tool("peerlink_send_file", { session: "shop", message: "x", file: { ...file, file_name: "a.exe" } })).isError).toBe(true);
    expect(relay.links.size).toBe(0);
  });
});
