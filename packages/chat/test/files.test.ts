// Files between the person of a chat app and the session: the tool, the links, and what must not work.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lockFile, randomBytes, sealOutsideFile, fromB64, toB64url } from "@peerlink/protocol";
import { fetchFromChat } from "../src/files.ts";
import { ChatApp, ISSUER } from "./client.ts";
import { FakeRelay } from "./fake-relay.ts";

let relay: FakeRelay;
let app: ChatApp;
const photo = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

beforeEach(async () => {
  relay = new FakeRelay();
  app = new ChatApp(`${ISSUER}/s/${toB64url(randomBytes(16))}`, relay);
  const p = await app.press(await app.begin());
  await relay.pick(p.number);
  await app.finish(p.next);
});
afterEach(() => vi.unstubAllGlobals());

const openLink = async (message = "Save it as me.png"): Promise<{ link: string; message_id: string }> => (await app.tool("send_file", { message })).structuredContent;
const put = (link: string, body: BodyInit, headers: Record<string, string> = {}) => app.fetch(link, { method: "PUT", body, headers });

describe("send_file with a link", () => {
  it("the tool gives a link and a command; the message reaches the session with the file, and get_answer has the answer", async () => {
    relay.onMessage = () => "Saved.";
    const r = await app.tool("send_file", { message: "Save it as me.png" });
    const a = r.structuredContent;
    expect(a).toMatchObject({ state: "waiting_for_file", link: expect.stringMatching(new RegExp(`^${ISSUER}/f/[A-Za-z0-9_-]{22}$`)) });
    expect(a.upload_command).toBe(`curl -sS -T "<path of the file>" "${a.link}/"`);
    expect(r.content[0].text).toContain(a.link);
    expect(relay.files).toEqual([]);
    const early = await app.tool("get_answer", { message_id: a.message_id });
    expect(early.structuredContent).toMatchObject({ state: "waiting_for_file", tell_user: expect.stringContaining("did not come yet") });
    // curl -T photo.png <link>/
    const up = await put(`${a.link}/my%20photo.png`, photo);
    expect([up.status, await up.text()]).toEqual([200, "Sent. The coding session has the file now.\n"]);
    expect(relay.files).toEqual([{ name: "my photo.png", bytes: photo, text: "Save it as me.png" }]);
    expect((await app.tool("get_answer", { message_id: a.message_id })).structuredContent).toMatchObject({ state: "answered", answer: "Saved." });
  });

  it("the page: the key and the limits for the browser, a strict policy, no name of the session", async () => {
    const { link } = await openLink();
    const r = await app.fetch(link);
    const html = await r.text();
    const csp = r.headers.get("content-security-policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toMatch(/script-src 'nonce-[0-9a-f-]{36}'/);
    expect(html).toContain(`<script nonce="${/nonce-([0-9a-f-]+)/.exec(csp)![1]}">`);
    expect(html).not.toContain("payments");
    const c = JSON.parse(/id="c">(.*?)<\/script>/.exec(html)![1]!);
    expect(c).toMatchObject({ max: 10_000, pk: expect.any(String), id: expect.any(String) });
    // What the browser then sends: sealed, and this Worker passes it on without reading it.
    const sealed = await sealOutsideFile({ name: "a.pdf", bytes: photo }, fromB64(c.pk), c.id);
    expect((await put(link, sealed as Uint8Array<ArrayBuffer>, { "x-peerlink-sealed": "1" })).status).toBe(200);
    expect(relay.files[0]).toMatchObject({ name: "a.pdf", bytes: photo });
  });

  it("a link works one time; a guessed link, a wrong form and a name in the address give nothing", async () => {
    const { link } = await openLink();
    expect((await put(`${link}/a.png`, photo)).status).toBe(200);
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

  it("a closed session: the tool, the upload and the answer all say that the file waits 24 hours only", async () => {
    relay.session = "closed";
    const a = (await app.tool("send_file", { message: "x" })).structuredContent;
    const words = "Open it within 24 hours: after that the file is deleted.";
    expect(a.tell_user).toContain(words);
    expect(await (await put(`${a.link}/a.png`, photo)).text()).toContain(words);
    expect((await app.tool("get_answer", { message_id: a.message_id })).structuredContent).toMatchObject({ state: "closed", tell_user: expect.stringContaining(words) });
  });

  it("another web page cannot use a link through its visitor, and no answer is ever a page of this address", async () => {
    const { link } = await openLink();
    const pre = await app.fetch(link, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "PUT" } });
    expect(pre.headers.get("access-control-allow-origin")).toBeNull();
    const r = await put(`${link}/a.html`, "<script>alert(1)</script>");
    expect(r.headers.get("content-type")).toContain("text/plain");
    expect(await r.text()).not.toContain("alert");
  });

  it("an old peerlink in the session, no message, and a disconnected app: one clear sentence, no link", async () => {
    expect((await app.tool("send_file", { message: " " })).isError).toBe(true);
    relay.old = true;
    const r = await app.tool("send_file", { message: "x" });
    expect([r.isError, r.content[0].text.includes("too old to take files")]).toEqual([true, true]);
    relay.old = false;
    relay.apps.clear();
    const gone = await app.tool("send_file", { message: "x" });
    expect(gone.content[0].text).toContain("peerlink mcp start");
    expect(relay.links.size).toBe(0);
  });
});

describe("a file of the session", () => {
  it("the page has no name and no content; the locked file comes once, as a download; then the copy goes", async () => {
    const key = randomBytes(32);
    const link = toB64url(randomBytes(16));
    const locked = await lockFile({ name: "report.html", bytes: photo }, key);
    relay.links.set(link, { dir: "out", id: "x", state: "open", until: Date.now() + 9999, maxBytes: 1, boxPk: "", app: "", msg: "", raw: "", out: locked });
    const page = await (await app.fetch(`${ISSUER}/f/${link}`)).text();
    expect(page).toContain("Save the file");
    expect(page).not.toContain("report");
    expect((await put(`${ISSUER}/f/${link}/a.png`, photo)).status).toBe(410);
    const r = await app.fetch(`${ISSUER}/f/${link}/get`, { method: "POST" });
    expect([r.headers.get("content-type"), r.headers.get("content-disposition")]).toEqual(["application/octet-stream", "attachment"]);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(locked);
    expect((await app.fetch(`${ISSUER}/f/${link}/done`, { method: "POST" })).status).toBe(200);
    expect((await app.fetch(`${ISSUER}/f/${link}/get`, { method: "POST" })).status).toBe(410);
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
    const tool = async (h: Record<string, string>) => (await app.rpc("tools/list", {}, h)).result.tools.find((t: { name: string }) => t.name === "send_file");
    const gpt = await tool(ua);
    expect(gpt._meta).toEqual({ "openai/fileParams": ["file"] });
    expect(Object.keys(gpt.inputSchema.properties.file.properties)).toEqual(["download_url", "file_id", "mime_type", "file_name"]);
    expect(gpt.inputSchema.properties.file.required).toEqual(["download_url", "file_id"]);
    const other = await tool({});
    expect(other._meta).toBeUndefined();
    expect(Object.keys(other.inputSchema.properties)).toEqual(["message"]);
  });

  it("the file goes straight to the session, and the answer comes back in the same call", async () => {
    relay.onMessage = () => "Saved.";
    store(() => new Response(photo));
    expect((await app.tool("send_file", { message: "Save it", file })).structuredContent).toMatchObject({ state: "answered", answer: "Saved." });
    expect(relay.files).toEqual([{ name: "me.png", bytes: photo, text: "Save it" }]);
    // No name: from the type.
    store(() => new Response(photo, { headers: { "content-type": "image/png" } }));
    await app.tool("send_file", { message: "Save it again", file: { ...file, file_name: undefined } });
    expect(relay.files[1]!.name).toBe("file.png");
  });

  it("no other server is asked, no redirect is followed, and nothing too big comes in", async () => {
    const calls = store(() => new Response(photo));
    for (const u of ["http://files.oaiusercontent.com/a", "https://evil.example/a", "https://oaiusercontent.com.evil.example/a", "https://evil-openai.com/a", "https://x@files.oaiusercontent.com/a", "https://files.oaiusercontent.com:8443/a", "https://169.254.169.254/", "file:///etc/passwd", ""])
      expect((await app.tool("send_file", { message: "x", file: { ...file, download_url: u } })).isError, u).toBe(true);
    expect(calls).toEqual([]);
    store(() => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }));
    expect((await app.tool("send_file", { message: "x", file })).isError).toBe(true);
    store(() => new Response(new Uint8Array(101)));
    expect(await fetchFromChat(file.download_url, 100)).toEqual({ no: expect.stringContaining("at most") });
    expect((await app.tool("send_file", { message: "x", file: { ...file, file_name: "a.exe" } })).isError).toBe(true);
    expect(relay.links.size).toBe(0);
  });
});
