// What the relay reaches outside, for tests: a mail company and a DNS server, in the memory of the test process.
// No real mail is ever sent, and no name is ever looked up.
export interface Mail {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html: string;
}
const mails: Mail[] = [];
let down = false;

/** By the name of the domain: nomail.* does not exist, null.* refuses mail, aonly.* has only an address, quiet.* has no DNS answer. */
function dns(name: string, type: string): Response {
  if (name.startsWith("quiet.")) return new Response("no", { status: 500 });
  if (name.startsWith("nomail.")) return Response.json({ Status: 3 });
  if (name.startsWith("null.")) return Response.json({ Status: 0, Answer: type === "MX" ? [{ type: 15, data: "0 ." }] : [{ type: 1, data: "192.0.2.1" }] });
  if (name.startsWith("aonly.")) return Response.json({ Status: 0, Answer: type === "A" ? [{ type: 1, data: "192.0.2.1" }] : [] });
  if (name.startsWith("empty.")) return Response.json({ Status: 0 });
  return Response.json({ Status: 0, Answer: type === "MX" ? [{ type: 15, data: "10 mx.example." }] : [] });
}

export async function outside(req: { url: string; method: string; json(): Promise<unknown> }): Promise<Response> {
  const url = new URL(req.url);
  if (url.hostname === "cloudflare-dns.com") return dns(url.searchParams.get("name") ?? "", url.searchParams.get("type") ?? "");
  if (url.hostname === "api.resend.com") {
    const m = (await req.json()) as Mail;
    if (down) return new Response("broken", { status: 500 });
    if (m.to[0]!.endsWith("@bounce.example")) return Response.json({ message: `${m.to[0]} is suppressed` }, { status: 422 });
    mails.push(m);
    return Response.json({ id: String(mails.length) });
  }
  // For the tests themselves: the mails to one address, newest last; switch the company off and on.
  if (url.hostname === "outside.test") {
    if (url.pathname === "/down") down = url.searchParams.get("on") === "1";
    return Response.json(mails.filter((m) => m.to[0] === url.searchParams.get("to")));
  }
  return new Response("no internet in tests", { status: 599 });
}
