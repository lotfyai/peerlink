export interface Limits {
  maxEnvelopeBytes: number;
  peerPerMinute: number;
  peerPerDayPair: number;
  /** Requests of one sender's network to one webhook in a minute. Real events at this number for `hookDisableAfterMinutes` minutes turn the webhook off. */
  hookPerMinute: number;
  hookDisableAfterMinutes: number;
  /** A network that sent a false event to a webhook is refused there for this long, doubled for each further one (at most 1 hour). 0: no pause. */
  hookPauseMs: number;
  /** 1: on a day with false events, a webhook of GitHub, Stripe, GitLab.com or Linear takes events only from the networks that the service publishes. 0: never (a relay whose services all run on its operator's own servers). */
  hookServiceNetworks: number;
  envelopeTtlMs: number;
  /** An open session confirms a message in some hundredths of a second (its helper saved it). After this time the relay stores the message. */
  confirmMs: number;
  maxPendingRequests: number;
  maxRequestsPerSender: number;
  /** A webhook event is at most this long. Checked before anything is passed on to a session. */
  maxHookBodyBytes: number;
  /** The request of a service waits at most this long for the answer of the session's helper (Slack: half, Linear: four fifths, Sentry: 15 percent; a file: 6 times). */
  hookAnswerMs: number;
  /** Proof-of-work bits for a NEW code (about 1 s on a laptop at 20). */
  powBits: number;
  /**
   * Open sessions (WebSocket logins) of one person at the same time. Every open agent window is one, also a window that
   * never used peerlink and is shared with nobody. With 10, a person with 12 open windows could not use the session that
   * they shared (the owner, 2026-12-23). An idle connection costs nothing (its pings do not wake the server), and what a
   * person can spend has its own limits for a day (logins, frames, messages, calls), so this one only stops a runaway.
   */
  maxSessions: number;
  /** Files from outside (a chat app, a webhook): plaintext bytes per file (the relay allows the encryption overhead on top). */
  maxFileBytes: number;
  /**
   * A file between two people's sessions: it goes end to end in pieces, and the server keeps none of it (the owner,
   * 2026-12-19: "remove the file limitation"). What is left is the memory of the receiving computer: today it holds the
   * whole file a few times while it opens it (a 200 MB file took 756 MB), so 250 MB until the pieces go to the disk.
   */
  peerFileBytes: number;
  /** Bytes waiting (not downloaded) for one session; new files to it are refused above this. */
  waitingBytesPerSession: number;
  /** Bytes stored in the file bucket at any time. */
  bucketBytes: number;
  /** A file is deleted this long after its upload started, downloaded or not. */
  fileTtlMs: number;
  /** Upload part size (R2 multipart: at least 5 MiB, except the last part). */
  filePartBytes: number;
  /**
   * New codes per network (IP) per day. The first `freeCodesPerIpDay` cost the normal proof of work;
   * each further `codesPerExtraPowBit` add 1 bit (double the work), at most `maxExtraPowBits`.
   * `newCodesPerIpDay` is the hard stop.
   */
  newCodesPerIpDay: number;
  freeCodesPerIpDay: number;
  codesPerExtraPowBit: number;
  maxExtraPowBits: number;
  /** New contact requests: one person gets at most this many a day, and at most `requestsPerNetworkDay` of one network. */
  requestsPerRecipientDay: number;
  requestsPerNetworkDay: number;
  requestsPerSenderDay: number;
  /** WebSocket frames per minute from all sessions of one code, after login. */
  framesPerMinute: number;
  /** Sockets that have not logged in yet, per code; older ones are closed first. */
  maxPendingLogins: number;
  /** A socket must log in within this time. */
  loginDeadlineMs: number;
  /** Codes one mailbox can allow (accepted contacts). */
  maxContacts: number;
  /** Unexpired invites per code, and new invites per code per day. */
  maxOpenInvites: number;
  invitesPerDay: number;
  /** Real webhook events per code (all hooks together; events that the person's helper took): per minute and per day. A false event never counts here: it counts against its sender's network (relay hook-gate.ts). */
  hookEventsPerMinuteTotal: number;
  hookEventsPerDay: number;
  /** Bytes of real webhook events (not files) that the server passes on to the sessions of one code in a day. */
  hookBytesPerDay: number;
  /** Envelopes waiting in one mailbox. */
  maxQueued: number;
  /** End-to-end encrypted receipts one code can send per minute. */
  receiptsPerMinute: number;
  // One code in one UTC day, all its sessions together (see "Daily limits" in docs/SECURITY.md for the numbers of real use).
  /** Messages to all people together (and 300 to one, peerPerDayPair). */
  messagesPerDay: number;
  /** Encrypted receipts. */
  receiptsPerDay: number;
  /** Bytes of all envelopes that this code sends. */
  envelopeBytesPerDay: number;
  /** Operations that can write (allow, share lists, invites, webhooks, files ...). Reading is free. */
  opsPerDay: number;
  /** Logins of sessions (a computer with a bad connection logs in often). */
  loginsPerDay: number;
  /** WebSocket frames, confirmations too. */
  framesPerDay: number;
  /** Calls to mailboxes of other people: a message, a receipt, a question for a state. Each is a paid request. */
  callsPerDay: number;
  /** Requests with the pass of this code (each new connection is one), counted by the Worker before any mailbox opens. */
  codeRequestsPerDay: number;
  /** Requests of one sender's network to one webhook URL in a day, also refused ones (other senders go on). */
  hookRequestsPerDay: number;
  /**
   * Chat apps, counted before any mailbox opens: calls of one chat app (by its address), calls of all chat apps of one
   * account together, and looks at the sign-in page of one address (a look needs no token, so it has its own small number).
   */
  chatCallsPerDay: number;
  chatAccountCallsPerDay: number;
  chatLooksPerDay: number;
  /**
   * The chat Worker, for one network in one UTC day (a /56 2 times, a /48 4 times), checked before its next storage call
   * (S5 of the sixth review): requests that found nothing (a made-up address at the sign-in page, a link for a file that
   * does not exist, the route that ends an address, a sign-in grant that does not exist), tokens that did not hold at the
   * address of a chat app (a chat company's network has the expired tokens of all its people: a bigger number), and new
   * registrations of a chat app (each one writes a record that is kept 90 days). 0: no limit.
   */
  chatMissesPerDay: number;
  chatBadTokensPerDay: number;
  chatRegistrationsPerDay: number;
  // One network in one UTC day: an IPv4 address or an IPv6 /64. A /56 has 2 times and a /48 4 times the number.
  /** Bytes of files announced from one network (each upload start counts, also one that never ends). */
  fileBytesPerNetworkDay: number;
  /** Requests to the relay, known webhook URLs not counted. 0: no limit. */
  networkRequestsPerDay: number;
  /** What all codes of one network do inside their mailboxes: calls to others, and a twentieth of their frames. 0: no limit. */
  networkWorkPerDay: number;
  /** Requests with no pass of a registered code (sign-up, an older peerlink, a script). 0: none: only a peerlink with a pass can connect. */
  unknownRequestsPerDay: number;
  /** Usernames: names one code may try per day, and names tried and new names per network (IP) per day. 0 new names: this relay has no usernames. */
  usernameTriesPerCodeDay: number;
  usernameTriesPerIpDay: number;
  newUsernamesPerIpDay: number;
  /**
   * After the names and tries above, a network is not locked out (a talk, a company, a school behind one address): each
   * further claim needs proof of work, from `powBits`, one bit more for each `usernamesPerExtraPowBit` names (and three
   * times as many tries), at most `maxUsernamePowBits` more. `maxUsernamesPerIpDay`: the last guard for one network.
   */
  usernamesPerExtraPowBit: number;
  maxUsernamePowBits: number;
  maxUsernamesPerIpDay: number;
  /**
   * Mails of the verified email and of orgs. `mailsPerDay`: the whole relay, in three parts (mailPartOf), so that an attack
   * on one part leaves the others open. 0: this relay sends no mail. Then per code and per network (IP), and the
   * proof-of-work bits for each mail.
   */
  mailsPerDay: number;
  mailsPerCodeDay: number;
  mailsPerIpDay: number;
  mailPowBits: number;
  /** Chat apps: how many one account can connect (0: this relay has none), sessions that one of them reaches, and messages of one app over all its sessions. */
  mcpApps: number;
  chatSessionsPerApp: number;
  mcpMessagesPerHour: number;
  mcpMessagesPerDay: number;
  /** Files from outside (a chat app, a webhook): for each app or webhook in one UTC day, and all of one person together. */
  outsideFilesPerDay: number;
  outsideFilesPerPersonDay: number;
  /** A link for one file of a chat lives this long. */
  fileLinkMs: number;
  /**
   * Orgs (accounts with a checked mail address at one company domain see each other's usernames). An org with no proof by
   * the company holds at most `orgOpenPeople` mailboxes at one time and takes at most `orgJoinsPer30Days` new ones in 30
   * days: the worst case when a public mail domain is in no list. One mail address carries `orgAccountsPerAddress` accounts.
   */
  orgOpenPeople: number;
  orgJoinsPer30Days: number;
  orgAccountsPerAddress: number;
  /** Mails with an org code: to the addresses of one domain, and from one network (IP), in one UTC day. A whole office is behind one address. */
  orgMailsPerDomainDay: number;
  orgMailsPerIpDay: number;
  /**
   * Org mails that nobody can use up from outside (DESIGN-org, "after the audit"). `orgKeptPercent` of a domain's day and of
   * the relay's org part of the day are kept for a clean request: an account with no unanswered org mail, from a network
   * with no unanswered org mail today, with `orgKeptWorkBits` more work. `orgOpenMailsPerIpDay`: org mails of one network
   * (IP) that nobody answered yet today (a right code gives its place back). `orgUnansweredPerCode`: an account that sent
   * this many org mails that nobody answered waits 7 days. `orgMailsPerNewAddressWeek`: mails to a mailbox that never
   * answered a code, in 7 days.
   */
  orgKeptPercent: number;
  orgKeptWorkBits: number;
  orgOpenMailsPerIpDay: number;
  orgUnansweredPerCode: number;
  orgMailsPerNewAddressWeek: number;
  /** One account in one UTC day: looks at the org list, and first notices to colleagues who do not have it as a contact. */
  orgListsPerCodeDay: number;
  orgNewContactsPerDay: number;
  /** Check the address again after this many days. 0: never (prepared, not used). */
  orgRecheckDays: number;
}

export const DEFAULT_LIMITS: Limits = {
  // 64 KB of text, plus the file descriptions of a message, after encryption and base64.
  maxEnvelopeBytes: 160 * 1024,
  peerPerMinute: 30,
  peerPerDayPair: 300,
  hookPerMinute: 60,
  hookDisableAfterMinutes: 10,
  hookPauseMs: 60_000,
  hookServiceNetworks: 1,
  envelopeTtlMs: 7 * 24 * 3600 * 1000,
  confirmMs: 3000,
  maxPendingRequests: 100,
  maxRequestsPerSender: 1,
  maxHookBodyBytes: 1024 * 1024,
  hookAnswerMs: 5000,
  powBits: 20,
  maxSessions: 50,
  maxFileBytes: 10_000_000,
  peerFileBytes: 250_000_000,
  waitingBytesPerSession: 500_000_000,
  // (R2 is free up to 10 GB for the whole account.)
  bucketBytes: 5_000_000_000,
  fileTtlMs: 24 * 3600 * 1000,
  filePartBytes: 5 * 1024 * 1024,
  newCodesPerIpDay: 100,
  freeCodesPerIpDay: 20,
  codesPerExtraPowBit: 20,
  maxExtraPowBits: 4,
  requestsPerRecipientDay: 100,
  requestsPerNetworkDay: 2,
  requestsPerSenderDay: 5,
  framesPerMinute: 600,
  maxPendingLogins: 5,
  loginDeadlineMs: 10_000,
  maxContacts: 2000,
  maxOpenInvites: 20,
  invitesPerDay: 50,
  hookEventsPerMinuteTotal: 120,
  hookEventsPerDay: 2000,
  hookBytesPerDay: 200_000_000,
  maxQueued: 2000,
  receiptsPerMinute: 600,
  messagesPerDay: 2000,
  receiptsPerDay: 10_000,
  envelopeBytesPerDay: 100_000_000,
  opsPerDay: 3000,
  loginsPerDay: 1000,
  framesPerDay: 30_000,
  callsPerDay: 6000,
  codeRequestsPerDay: 1000,
  hookRequestsPerDay: 3000,
  chatCallsPerDay: 3000,
  chatAccountCallsPerDay: 6000,
  chatLooksPerDay: 100,
  chatMissesPerDay: 300,
  chatBadTokensPerDay: 20_000,
  chatRegistrationsPerDay: 100,
  fileBytesPerNetworkDay: 1_000_000_000,
  // (More than 1,000 active people of one mobile network or company can share one IPv4 address. One person: about 15 and 60.)
  networkRequestsPerDay: 40_000,
  networkWorkPerDay: 80_000,
  unknownRequestsPerDay: 5000,
  usernameTriesPerCodeDay: 10,
  usernameTriesPerIpDay: 60,
  newUsernamesPerIpDay: 20,
  usernamesPerExtraPowBit: 20,
  maxUsernamePowBits: 4,
  maxUsernamesPerIpDay: 500,
  // (Workers Paid includes 3,000 mails a month: 31 days of 90 stay under it.)
  mailsPerDay: 90,
  mailsPerCodeDay: 5,
  mailsPerIpDay: 10,
  mailPowBits: 20,
  mcpApps: 10,
  chatSessionsPerApp: 50,
  mcpMessagesPerHour: 30,
  mcpMessagesPerDay: 200,
  outsideFilesPerDay: 50,
  outsideFilesPerPersonDay: 100,
  fileLinkMs: 30 * 60_000,
  orgOpenPeople: 25,
  orgJoinsPer30Days: 25,
  orgAccountsPerAddress: 3,
  orgMailsPerDomainDay: 20,
  orgMailsPerIpDay: 30,
  orgKeptPercent: 40,
  orgKeptWorkBits: 3,
  orgOpenMailsPerIpDay: 10,
  orgUnansweredPerCode: 3,
  orgMailsPerNewAddressWeek: 2,
  orgListsPerCodeDay: 10,
  orgNewContactsPerDay: 10,
  orgRecheckDays: 0,
};

/**
 * The day's mails of a relay in three parts, so that an attack on one part leaves the others: mails to new addresses of
 * usernames, mails with an org code, and mails for logins. Of 90 a day: 25, 40 and 25.
 */
export type MailPart = "new" | "org" | "login";
export const mailPartOf = (mailsPerDay: number, part: MailPart): number => Math.max(1, Math.floor((mailsPerDay * (part === "org" ? 40 : 25)) / 90));

/** The places of a day (`all`) that any request can use; the rest are kept for a clean request. Of 20: 12 and 8. Of 40: 24 and 16. */
export const openPartOf = (all: number, keptPercent: number): number => Math.max(0, Math.min(all, all - Math.floor((all * keptPercent) / 100)));

/** What Cloudflare includes for one day (for /stats and the alerts). Free: a hard end until 00:00 UTC. */
export const FREE_PLAN = { workerRequests: 100_000, doRequests: 100_000, rowsWritten: 100_000, rowsRead: 5_000_000 };
/** Workers Paid: one day's share of what a month includes (10 million, 1 million, 50 million). More than that goes on and costs money. */
export const PAID_PLAN = { workerRequests: 333_333, doRequests: 33_333, rowsWritten: 1_666_666, rowsRead: 833_333_333 };

export const MAX_HOP = 6;
/** Text in one message, in UTF-8 bytes; longer text goes as a file. */
export const MAX_TEXT_BYTES = 64 * 1024;
/** @deprecated kept for older imports: the limit is MAX_TEXT_BYTES (bytes, not characters). */
export const MAX_TEXT_CHARS = MAX_TEXT_BYTES;
