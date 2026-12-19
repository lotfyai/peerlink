// "peerlink webhook test <name> [event]": a sample event of the webhook's own service, signed with the webhook's own secret
// the way that service signs (hook-check.ts verifyHookSignature), sent from this computer to the webhook's URL. The person
// sees how their agent handles an event, with no change at the service. Nothing here is shown to an agent: the secret is
// used on this computer only, and the screen names the event, never the URL or the secret.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { fromB64 } from "@peerlink/protocol";
import type { LocalHook, Provider } from "./hook-local.ts";
import { isGitlabSigningToken } from "./hook-check.ts";

/** The events that each service can send as a test, the first one by default. */
export const SAMPLE_EVENTS: Record<Provider, readonly string[]> = {
  github: ["workflow_run", "push", "pull_request", "issues"],
  stripe: ["payment_intent.payment_failed", "invoice.paid", "charge.refunded"],
  gitlab: ["pipeline", "merge_request", "push"],
  slack: ["message"],
  linear: ["Issue"],
  "hmac-sha256": ["test"],
  "github-actions": [],
};

const hex = (key: string | Uint8Array, data: string): string => createHmac("sha256", key).update(data).digest("hex");
const b64 = (key: string | Uint8Array, data: string): string => createHmac("sha256", key).update(data).digest("base64");

/** The body of a sample event: the fields that the service sends, with plain test values. */
export function sampleBody(provider: Provider, event: string, repo = "you/project", nowMs = Date.now()): Record<string, unknown> {
  const sender = { login: "you" };
  const repository = { full_name: repo, html_url: `https://github.com/${repo}` };
  switch (provider) {
    case "github":
      if (event === "push") return { ref: "refs/heads/main", repository, sender, pusher: { name: "you" }, head_commit: { id: randomBytes(20).toString("hex"), message: "Fix the login page" } };
      if (event === "pull_request")
        return { action: "opened", number: 7, repository, sender, pull_request: { number: 7, title: "Add a dark mode", html_url: `https://github.com/${repo}/pull/7`, user: sender, head: { ref: "dark-mode" }, base: { ref: "main" } } };
      if (event === "issues") return { action: "opened", repository, sender, issue: { number: 12, title: "The page is blank in Safari", html_url: `https://github.com/${repo}/issues/12`, user: sender } };
      return {
        action: "completed",
        repository,
        sender,
        workflow_run: { id: Number(String(nowMs).slice(-9)), name: "CI", conclusion: "failure", status: "completed", head_branch: "main", html_url: `https://github.com/${repo}/actions/runs/1` },
      };
    case "stripe": {
      const object =
        event === "invoice.paid"
          ? { id: `in_test_${randomBytes(6).toString("hex")}`, object: "invoice", amount_paid: 2500, currency: "usd", customer: "cus_test_emma" }
          : event === "charge.refunded"
            ? { id: `ch_test_${randomBytes(6).toString("hex")}`, object: "charge", amount_refunded: 2500, currency: "usd", customer: "cus_test_emma" }
            : { id: `pi_test_${randomBytes(6).toString("hex")}`, object: "payment_intent", amount: 2500, currency: "usd", customer: "cus_test_emma", last_payment_error: { message: "Your card was declined." } };
      return { id: `evt_test_${randomBytes(8).toString("hex")}`, object: "event", type: event, livemode: false, created: Math.floor(nowMs / 1000), data: { object } };
    }
    case "gitlab": {
      const project = { path_with_namespace: repo, web_url: `https://gitlab.com/${repo}` };
      if (event === "push") return { object_kind: "push", ref: "refs/heads/main", project, user_username: "you", commits: [{ id: randomBytes(20).toString("hex"), message: "Fix the login page" }] };
      if (event === "merge_request") return { object_kind: "merge_request", project, user: { username: "you" }, object_attributes: { iid: 7, title: "Add a dark mode", action: "open", url: `https://gitlab.com/${repo}/-/merge_requests/7` } };
      return { object_kind: "pipeline", project, user: { username: "you" }, object_attributes: { id: Number(String(nowMs).slice(-9)), status: "failed", ref: "main" } };
    }
    case "slack":
      return { type: "event_callback", event_id: `Ev${randomBytes(5).toString("hex").toUpperCase()}`, event_time: Math.floor(nowMs / 1000), event: { type: "message", text: "Is the deploy done?", user: "U0TEST", channel: "C0TEST" } };
    case "linear":
      return {
        action: "create",
        type: "Issue",
        webhookId: randomUUID(),
        webhookTimestamp: nowMs,
        data: { id: randomUUID(), identifier: "ENG-42", title: "The checkout button does nothing", url: "https://linear.app/you/issue/ENG-42" },
      };
    default:
      return { event, message: "A test event from peerlink", id: randomUUID() };
  }
}

/** The request of a sample event, signed as the service signs it. A string: why this webhook cannot get one. */
export function signedSample(h: LocalHook, event: string, nowMs = Date.now()): { headers: Record<string, string>; body: string } | string {
  if (h.provider === "github-actions") return "A GitHub Actions webhook takes only GitHub's own proof of a run. To test it, start the workflow.";
  if (!h.signing_secret) return "This webhook has no signing secret on this computer.";
  const s = h.signing_secret;
  const body = JSON.stringify(sampleBody(h.provider, event, h.github_repo ?? "you/project", nowMs));
  const ts = String(Math.floor(nowMs / 1000));
  const json = { "content-type": "application/json", "user-agent": "peerlink-webhook-test" };
  switch (h.provider) {
    case "github":
      return { body, headers: { ...json, "x-github-event": event, "x-github-delivery": randomUUID(), "x-hub-signature-256": `sha256=${hex(s, body)}` } };
    case "stripe":
      return { body, headers: { ...json, "stripe-signature": `t=${ts},v1=${hex(s, `${ts}.${body}`)}` } };
    case "slack":
      return { body, headers: { ...json, "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${hex(s, `v0:${ts}:${body}`)}` } };
    case "linear":
      return { body, headers: { ...json, "linear-event": "Issue", "linear-delivery": randomUUID(), "linear-signature": hex(s, body) } };
    case "gitlab": {
      const kind = event === "push" ? "Push Hook" : event === "merge_request" ? "Merge Request Hook" : "Pipeline Hook";
      if (isGitlabSigningToken(s)) {
        const id = `msg_${randomBytes(12).toString("hex")}`;
        return { body, headers: { ...json, "x-gitlab-event": kind, "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": `v1,${b64(fromB64(s.slice("whsec_".length)), `${id}.${ts}.${body}`)}` } };
      }
      return { body, headers: { ...json, "x-gitlab-event": kind, "x-gitlab-event-uuid": randomUUID(), "x-gitlab-token": s } };
    }
    default: {
      const sig = (h.header ?? "X-Signature").toLowerCase();
      const tsName = (h.ts_header ?? "X-Timestamp").toLowerCase();
      return { body, headers: { ...json, [tsName]: ts, [sig]: hex(s, `${ts}.${body}`) } };
    }
  }
}
