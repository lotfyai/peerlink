export interface Limits {
  maxEnvelopeBytes: number;
  peerPerMinute: number;
  peerPerDayPair: number;
  hookPerMinute: number;
  hookDisableAfterMinutes: number;
  envelopeTtlMs: number;
  maxPendingRequests: number;
  maxRequestsPerSender: number;
  maxHookBodyBytes: number;
  hookSummaryBytes: number;
  /** Proof-of-work bits for a NEW code (about 1 s on a laptop at 20). */
  powBits: number;
  /** Open sessions (WebSocket logins) of one person at the same time. */
  maxSessions: number;
  /** Files: plaintext bytes per file (the relay allows the encryption overhead on top). */
  maxFileBytes: number;
  /** Files one person may send per UTC day (each upload start counts; a re-send counts again). */
  filesPerPersonDay: number;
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
  requestsPerRecipientDay: number;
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
  /** Webhook events per code (all hooks together): per minute and per day. */
  hookEventsPerMinuteTotal: number;
  hookEventsPerDay: number;
  /** Envelopes waiting in one mailbox. */
  maxQueued: number;
  /** End-to-end encrypted receipts one code can send per minute. */
  receiptsPerMinute: number;
  /** Usernames: names one code may try per day, and names tried and new names per network (IP) per day. 0 new names: this relay has no usernames. */
  usernameTriesPerCodeDay: number;
  usernameTriesPerIpDay: number;
  newUsernamesPerIpDay: number;
  /** One change of the username in this time. (A correction on the first day, before anybody saw the name, does not count.) */
  usernameChangeMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  // 64 KB of text, plus the file descriptions of a message, after encryption and base64.
  maxEnvelopeBytes: 160 * 1024,
  peerPerMinute: 30,
  peerPerDayPair: 300,
  hookPerMinute: 60,
  hookDisableAfterMinutes: 10,
  envelopeTtlMs: 7 * 24 * 3600 * 1000,
  maxPendingRequests: 100,
  maxRequestsPerSender: 10,
  maxHookBodyBytes: 1024 * 1024,
  hookSummaryBytes: 8 * 1024,
  powBits: 20,
  maxSessions: 10,
  maxFileBytes: 10_000_000,
  filesPerPersonDay: 50,
  waitingBytesPerSession: 500_000_000,
  bucketBytes: 5_000_000_000,
  fileTtlMs: 24 * 3600 * 1000,
  filePartBytes: 5 * 1024 * 1024,
  newCodesPerIpDay: 100,
  freeCodesPerIpDay: 20,
  codesPerExtraPowBit: 20,
  maxExtraPowBits: 4,
  requestsPerRecipientDay: 20,
  requestsPerSenderDay: 5,
  framesPerMinute: 600,
  maxPendingLogins: 5,
  loginDeadlineMs: 10_000,
  maxContacts: 2000,
  maxOpenInvites: 20,
  invitesPerDay: 50,
  hookEventsPerMinuteTotal: 120,
  hookEventsPerDay: 2000,
  maxQueued: 2000,
  receiptsPerMinute: 600,
  usernameTriesPerCodeDay: 10,
  usernameTriesPerIpDay: 60,
  newUsernamesPerIpDay: 20,
  usernameChangeMs: 365 * 24 * 3600 * 1000,
};

/** Workers Free plan daily limits (for /stats percentages). */
export const FREE_PLAN = { workerRequests: 100_000, doRequests: 100_000, rowsWritten: 100_000, rowsRead: 5_000_000 };

export const MAX_HOP = 6;
/** Text in one message, in UTF-8 bytes; longer text goes as a file. */
export const MAX_TEXT_BYTES = 64 * 1024;
/** @deprecated kept for older imports: the limit is MAX_TEXT_BYTES (bytes, not characters). */
export const MAX_TEXT_CHARS = MAX_TEXT_BYTES;
