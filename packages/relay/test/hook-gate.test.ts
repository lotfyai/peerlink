// Who sends a webhook request, and what one copy of the Worker learns about that sender (src/hook-gate.ts); and what a service
// hears at a limit (src/hooks.ts limitAnswer, outsideAnswer). Pure functions: no object, no network.
import { describe, expect, it } from "vitest";
import { HOOK_RANGES, RANGES_READ } from "../src/hook-ranges.ts";
import { CLOSED_AFTER, HookGate, STRICT_KINDS, WIDE_AFTER, inRange, parseRange, pauseMs, servicesOf, sourceOf, withBodyId, type Learned } from "../src/hook-gate.ts";
import { closedAnswer, limitAnswer, outsideAnswer, SIGNING_KINDS } from "../src/hooks.ts";

const headers = (h: Record<string, string> = {}) => new Headers(h);
const learned = (verdict: Learned["verdict"], more: Partial<Learned> = {}): Learned => ({ kind: "github", strict: 0, verdict, ...more });
const OK = { status: 200, body: { ok: true } };

describe("the networks that the services publish for their webhooks", () => {
  it("the bundled list: every service, every entry a network, from the service's own page, and not older than the code that reads it", () => {
    expect(Object.keys(HOOK_RANGES).sort()).toEqual(["github", "gitlab", "linear", "sentry", "stripe"]);
    // A Sentry on a company's own server sends from any network, so a Sentry webhook is never limited to the list.
    expect([...STRICT_KINDS].sort()).toEqual(["github", "gitlab", "linear", "stripe"]);
    for (const [kind, s] of Object.entries(HOOK_RANGES)) {
      expect(s.ranges.length, kind).toBeGreaterThan(0);
      for (const r of s.ranges) expect(parseRange(r), `${kind} ${r}`).not.toBeNull();
      expect(s.page).toMatch(/^https:\/\/(docs\.github\.com|docs\.stripe\.com|docs\.gitlab\.com|linear\.app|docs\.sentry\.io)\//);
    }
    expect(RANGES_READ).toMatch(/^\d{4}-\d\d-\d\d$/);
  });

  it("an address inside or outside a network, IPv4 and IPv6 (also an IPv4 address written as IPv6)", () => {
    const v4 = parseRange("140.82.112.0/20")!;
    expect([inRange("140.82.112.1", v4), inRange("140.82.127.255", v4), inRange("140.82.128.0", v4), inRange("::ffff:140.82.112.9", v4)]).toEqual([true, true, false, true]);
    const one = parseRange("3.18.12.63")!;
    expect([inRange("3.18.12.63", one), inRange("3.18.12.64", one)]).toEqual([true, false]);
    const v6 = parseRange("2a0a:a440::/29")!;
    expect([inRange("2a0a:a440::1", v6), inRange("2a0a:a447:ffff::1", v6), inRange("2a0a:a448::1", v6), inRange("140.82.112.1", v6)]).toEqual([true, true, false, false]);
    for (const bad of ["1.2.3", "1.2.3.256", "1.2.3.4/33", "::1::2", "x::/64", "2001:db8::/129"]) expect(parseRange(bad), bad).toBeNull();
    expect(parseRange("0.0.0.0/0") && inRange("8.8.8.8", parseRange("0.0.0.0/0")!)).toBe(true);
  });

  it("servicesOf: GitHub's, Stripe's, GitLab.com's, Linear's and Sentry's senders; any other network is none of them", () => {
    expect(servicesOf("140.82.115.10")).toEqual(["github"]);
    expect(servicesOf("2606:50c0:8000::153")).toEqual(["github"]);
    expect(servicesOf("54.187.174.169")).toEqual(["stripe"]);
    expect(servicesOf("34.74.226.7")).toEqual(["gitlab"]);
    expect(servicesOf("35.231.147.226")).toEqual(["linear"]);
    expect(servicesOf("34.141.31.19")).toEqual(["sentry"]);
    expect(servicesOf("10.1.2.3")).toEqual([]);
    expect(servicesOf("2001:db8::1")).toEqual([]);
    expect(servicesOf("unknown")).toEqual([]);
  });
});

describe("the source of a request", () => {
  it("a network: an IPv4 address, or an IPv6 /64 with its /48 around it", () => {
    expect(sourceOf("198.51.100.7", headers())).toEqual({ key: "net:198.51.100.7", wide: null, svcs: [], shared: false });
    expect(sourceOf("2001:db8:1:2:3::9", headers())).toEqual({ key: "net:2001:db8:1:2::/64", wide: "wide:2001:db8:1::/48", svcs: [], shared: false });
  });

  it("inside a service's networks: the service and the id of its webhook, so a stranger's own GitHub webhook is another source than yours", () => {
    expect(sourceOf("140.82.115.10", headers({ "x-github-hook-id": "4242" })).key).toBe("svc:github:4242");
    expect(sourceOf("140.82.115.11", headers({ "x-github-hook-id": "9999" })).key).toBe("svc:github:9999");
    expect(sourceOf("34.74.226.7", headers({ "x-gitlab-webhook-uuid": "0b2a-77" })).key).toBe("svc:gitlab:0b2a-77");
    // Stripe and Linear name no webhook: all of their deliveries are one source.
    expect(sourceOf("54.187.174.169", headers({ "x-github-hook-id": "1" })).key).toBe("svc:stripe:");
    // Outside GitHub's networks the header means nothing.
    expect(sourceOf("198.51.100.7", headers({ "x-github-hook-id": "4242" })).key).toBe("net:198.51.100.7");
    // A header cannot carry a sentence into the key.
    expect(sourceOf("140.82.115.10", headers({ "x-github-hook-id": "1 2:3|x" })).key).toBe("svc:github:123x");
  });
});

describe("a service that names the sender's webhook in the body", () => {
  const named = (ip: string, body: unknown) => withBodyId(sourceOf(ip, headers()), new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)));
  it("Linear's webhookId and Sentry's installation.uuid, each only inside that service's own networks", () => {
    expect(named("35.231.147.226", { webhookId: "w-1" })).toMatchObject({ key: "svc:linear:w-1", shared: false });
    expect(named("34.141.31.19", { installation: { uuid: "7a48-c9" } })).toMatchObject({ key: "svc:sentry:7a48-c9", shared: false });
    expect(named("34.141.31.19", { installation: { uuid: "7a 48:c|9" } }).key).toBe("svc:sentry:7a48c9");
    expect(named("34.141.31.19", { webhookId: "w-1" })).toMatchObject({ key: "svc:sentry:", shared: true });
    expect(named("35.231.147.226", { installation: { uuid: "x" } })).toMatchObject({ key: "svc:linear:", shared: true });
    expect(named("198.51.100.7", { installation: { uuid: "x" } }).key).toBe("net:198.51.100.7");
    for (const odd of ["", "{no", "null", "[]", '{"installation":null}', '{"installation":"x"}']) expect(named("34.141.31.19", odd), odd).toMatchObject({ key: "svc:sentry:", shared: true });
  });
});

describe("what one Worker copy learns", () => {
  const ip = "198.51.100.7";
  it("a source that sent a false event is refused at that address for as long as the mailbox says (1 minute, then 2, 4 ... at most 1 hour); other sources and other addresses go on", () => {
    expect([1, 2, 3, 6, 7, 30].map((n) => pauseMs(n))).toEqual([60_000, 120_000, 240_000, 1_920_000, 3_600_000, 3_600_000]);
    expect(pauseMs(3, 0)).toBe(0);
    const g = new HookGate();
    const eve = sourceOf(ip, headers());
    const t = 1_000_000;
    expect(g.before("h1", eve, t)).toBeNull();
    g.after("h1", "pl-A", eve, learned("false", { pause: t + pauseMs(1) }), { status: 401, body: { ok: false } }, t);
    const refused = g.before("h1", eve, t + 1000)!;
    expect(refused.why).toBe("paused");
    expect([refused.answer.status, refused.answer.headers?.["retry-after"]]).toEqual([429, "59"]);
    expect(refused.answer.body.message).toContain("this network sent events with a wrong signature to this webhook, so it is paused here until");
    expect(g.before("h1", sourceOf("198.51.100.8", headers()), t + 1000)).toBeNull();
    expect(g.before("h2", eve, t + 1000)).toBeNull();
    expect(g.before("h1", eve, t + 61_000)).toBeNull();
    g.after("h1", "pl-A", eve, learned("false", { pause: t + 61_000 + pauseMs(2) }), { status: 401, body: { ok: false } }, t + 61_000);
    expect(g.before("h1", eve, t + 61_000 + 119_000)?.why).toBe("paused");
    expect(g.before("h1", eve, t + 61_000 + 121_000)).toBeNull();
    // A relay whose operator turned pauses off: the mailbox names no pause, and nothing is refused.
    g.after("h3", "pl-A", eve, learned("false"), { status: 401, body: { ok: false } }, t);
    expect(g.before("h3", eve, t + 1)).toBeNull();
  });

  it(`IPv6: one /64 is paused alone; when the mailbox pauses the /48 (false events from ${WIDE_AFTER} of its /64 networks), every /64 in it is refused there`, () => {
    const g = new HookGate();
    const t = 5_000_000;
    const first = sourceOf("2001:db8:7:1::1", headers());
    g.after("h", "pl-A", first, learned("false", { pause: t + 60_000 }), OK, t);
    expect(g.before("h", sourceOf("2001:db8:7:99::1", headers()), t)).toBeNull();
    g.after("h", "pl-A", sourceOf(`2001:db8:7:${WIDE_AFTER}::1`, headers()), learned("false", { pause: t + 60_000, widePause: t + 60_000 }), OK, t);
    expect(g.before("h", sourceOf("2001:db8:7:99::1", headers()), t)?.why).toBe("paused");
    expect(g.before("h", sourceOf("2001:db8:8:1::1", headers()), t)).toBeNull();
  });

  it("on a day with false events, a webhook of a service with published networks takes only them; a webhook of the person's own server is never strict", () => {
    const g = new HookGate();
    const t = 9_000_000;
    const eve = sourceOf(ip, headers());
    g.after("gh", "pl-A", eve, learned("false", { strict: t + 3_600_000 }), OK, t);
    const other = sourceOf("203.0.113.9", headers());
    expect(g.before("gh", other, t)).toMatchObject({ why: "outside", answer: { status: 403 } });
    expect(g.before("gh", sourceOf("140.82.115.10", headers({ "x-github-hook-id": "1" })), t)).toBeNull();
    // GitLab and Linear can turn a failing webhook off: they hear 200, "accepted": false.
    g.after("gl", "pl-A", eve, { kind: "gitlab", strict: t + 3_600_000, verdict: "false" }, OK, t);
    expect(g.before("gl", other, t)?.answer).toMatchObject({ status: 200, body: { ok: true, accepted: false } });
    // A webhook of a script, or of a GitLab on the person's own server: the mailbox says strict 0.
    g.after("own", "pl-A", eve, { kind: "gitlab", strict: 0, verdict: "false" }, OK, t);
    expect(g.before("own", other, t)).toBeNull();
    // The day ends.
    expect(g.before("gh", other, t + 3_600_001)).toBeNull();
  });

  it(`a closed session that one source floods: after ${CLOSED_AFTER} requests in a minute this copy answers for the mailbox for a minute; a real event ends it`, () => {
    const g = new HookGate();
    const t = 60_000 * 1000;
    const src = sourceOf(ip, headers());
    const closed = closedAnswer("github", 5000);
    for (let i = 0; i < CLOSED_AFTER - 1; i++) g.after("h", "pl-A", src, learned("closed"), closed, t + i);
    expect(g.before("h", src, t + 20)).toBeNull();
    g.after("h", "pl-A", src, learned("closed"), closed, t + 30);
    expect(g.before("h", src, t + 40)).toEqual({ why: "closed", answer: closed });
    expect(g.before("h", sourceOf("198.51.100.99", headers()), t + 40)).toBeNull();
    expect(g.before("h", src, t + 60_031)).toBeNull();
    g.after("h", "pl-A", src, learned("closed"), closed, t + 61_000);
    g.after("h", "pl-A", src, learned("real"), OK, t + 61_001);
    expect(g.before("h", src, t + 61_002)).toBeNull();
  });

  it("a person whose day is full: every address of that person is answered here, until 00:00 UTC", () => {
    const g = new HookGate();
    const t = 1_000;
    g.after("a", "pl-A", sourceOf(ip, headers()), learned("refused", { full: t + 3_600_000 }), OK, t);
    g.after("b", "pl-A", sourceOf(ip, headers()), { kind: "gitlab", strict: 0, verdict: "real" }, OK, t);
    expect(g.before("b", sourceOf("203.0.113.1", headers()), t)).toMatchObject({ why: "full", answer: { status: 200, body: { accepted: false } } });
    expect(g.before("a", sourceOf("203.0.113.1", headers()), t)).toMatchObject({ why: "full", answer: { status: 429 } });
    expect(g.before("b", sourceOf("203.0.113.1", headers()), t + 3_600_001)).toBeNull();
  });

  it("the refusals that it gives alone are told to the mailbox: the first one, then each 25th", () => {
    const g = new HookGate();
    const told = Array.from({ length: 60 }, () => g.tally("h")).filter((n) => n > 0);
    expect(told).toEqual([1, 25, 25]);
  });
});

describe("what a service hears at a limit: never an answer that gets the webhook turned off", () => {
  const of = (kind: string, seconds: number) => {
    const a = limitAnswer(kind, seconds, "too many events. Nothing was delivered.");
    return [a.status, a.headers?.["retry-after"] ?? null, a.body.accepted ?? null];
  };
  it("a limit of a minute, and a limit until 00:00 UTC (10 hours)", () => {
    // GitLab: 4 failures in a row turn a webhook off, and it tries nothing again: always 200 with "accepted": false.
    expect([of("gitlab", 60), of("gitlab", 36_000)]).toEqual([[200, null, false], [200, null, false]]);
    // GitHub: tries nothing again, and turns nothing off: a failure, so that "Redeliver" is possible.
    expect([of("github", 60), of("github", 36_000)]).toEqual([[429, "60", null], [429, "36000", null]]);
    // Slack tries again after 1 and 5 minutes; Linear after 1 minute, 1 hour and 6 hours; Stripe for 3 days.
    expect([of("slack", 60), of("slack", 36_000)]).toEqual([[429, "60", null], [200, null, false]]);
    expect([of("linear", 60), of("linear", 3 * 3600), of("linear", 36_000)]).toEqual([[429, "60", null], [429, "10800", null], [200, null, false]]);
    expect([of("stripe", 60), of("stripe", 36_000)]).toEqual([[429, "60", null], [429, "36000", null]]);
    // Sentry tries again after 5 and 10 minutes, but only after an error such as 502, never after a 429; it turns nothing off.
    expect([of("sentry", 60), of("sentry", 600), of("sentry", 36_000)]).toEqual([[502, "60", null], [502, "600", null], [429, "36000", null]]);
    for (const k of ["hmac-sha256", "github-actions"]) expect(of(k, 36_000), k).toEqual([429, "36000", null]);
    expect(limitAnswer("gitlab", 60, "too many events. Nothing was delivered.").body.message).toBe("too many events. Nothing was delivered, and this event is lost.");
    for (const k of SIGNING_KINDS) expect(limitAnswer(k, 1, "x. Nothing was delivered.").status, k).not.toBe(503);
  });

  it("a network that the service does not publish: GitHub and Stripe hear 403; GitLab and Linear 200 with accepted false", () => {
    expect(outsideAnswer("github")).toMatchObject({ status: 403, body: { error: "forbidden" } });
    expect(outsideAnswer("stripe").status).toBe(403);
    expect(outsideAnswer("gitlab")).toMatchObject({ status: 200, body: { ok: true, accepted: false } });
    expect(outsideAnswer("linear")).toMatchObject({ status: 200, body: { ok: true, accepted: false } });
    expect(outsideAnswer("github").body.message).toBe("this webhook takes events only from the networks that GitHub publishes for its webhooks today, because events with a wrong signature came. Nothing was delivered.");
  });
});
