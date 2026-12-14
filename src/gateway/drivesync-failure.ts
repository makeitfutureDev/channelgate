// What a failed Google Drive sync pass means, read from rclone's own output (./drivesync.js keeps
// its last ~8 KB). Pure: no file, no setting, no clock.
//
// rclone bisync ends EVERY critical failure with "Bisync aborted. Must run --resync to recover.",
// including a --resync pass that failed because Google Drive answered 404 for the folder. That
// advice alone therefore does not mean the channel's sync state is damaged: the Drive folder may
// simply be unreachable (wrong id, not shared with the sync account, a refused key, a quota, the
// network), or the very first pass never completed. Only a conversation that HAS completed a pass,
// whose listings no pass can use any more, needs an admin's Resync (./drivesync.js decides that
// with this module's answer and the pass's own facts).

/** Why Google Drive could not be reached, or null when the output names no such cause. */
export type DriveRemoteFailure = "not_found" | "no_access" | "auth" | "quota" | "network";

// rclone colours its bisync lines; the classification reads plain text.
const plain = (tail: unknown): string => String(tail || "").replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");

// The order matters: a Drive quota refusal is a 403 too, and is not a missing permission.
const PATTERNS: ReadonlyArray<readonly [DriveRemoteFailure, RegExp]> = Object.freeze([
  ["quota", /rateLimitExceeded|userRateLimitExceeded|quotaExceeded|storageQuotaExceeded|dailyLimitExceeded|googleapi: Error 429\b/i],
  ["auth", /oauth2: "?cannot fetch token|invalid_grant|unauthorized_client|invalid_client|googleapi: Error 401\b|failed (?:when )?making oauth client|error (?:reading|opening) service account/i],
  ["not_found", /googleapi: Error 404\b|\bnotFound\b/],
  ["no_access", /googleapi: Error 403\b|insufficientFilePermissions|insufficientPermissions|appNotAuthorizedToFile|\bforbidden\b/i],
  ["network", /dial tcp|no such host|connection refused|i\/o timeout|network is unreachable|TLS handshake timeout|connection reset by peer/i],
] as const);

/** The Drive-side cause of a failed pass, read from rclone's output, or null. */
export function driveRemoteFailure(tail: unknown): DriveRemoteFailure | null {
  const text = plain(tail);
  for (const [kind, pattern] of PATTERNS) if (pattern.test(text)) return kind;
  return null;
}

/** The causes that stay until a person fixes the folder's sharing or id (an alert is worth it). */
export function folderAccessLost(kind: DriveRemoteFailure | null | undefined): boolean {
  return kind === "not_found" || kind === "no_access";
}

const accountWords = (account: string): string => (account ? `the sync account ${account}` : "the sync service account");

/** One plain sentence (or two) for a pass that could not reach the Drive folder, with the remedy that helps. */
export function driveUnreachableSummary(kind: DriveRemoteFailure, { folderId = "", account = "" }: { folderId?: string; account?: string } = {}): string {
  const folder = folderId ? `The Google Drive folder ${folderId}` : "The linked Google Drive folder";
  const who = accountWords(account);
  switch (kind) {
    case "not_found":
      return `${folder} cannot be opened by ${who}: Google Drive answers that it does not exist for that account. Share the folder (Editor) with ${account || "the sync account"} or correct the folder id. Nothing was synced; the next pass tries again.`;
    case "no_access":
      return `${folder} cannot be opened by ${who}: Google Drive refused access. Share the folder (Editor) with ${account || "the sync account"} or correct the folder id. Nothing was synced; the next pass tries again.`;
    case "auth":
      return `Google refused the sign-in of ${who}: an admin checks the service-account key (Settings → Google Drive sync). Nothing was synced; the next pass tries again.`;
    case "quota":
      return "Google Drive refused the pass for a rate or storage quota. Nothing was synced; the next pass tries again (if it keeps failing, check the Drive account's quota).";
    default:
      return "Google Drive could not be reached from the gateway (a network error). Nothing was synced; the next pass tries again.";
  }
}

/** The summary of a FIRST pass that failed for a reason other than the Drive folder: no Resync advice, it retries from the start. */
export function firstPassFailedSummary(diagnostic: string): string {
  const detail = String(diagnostic || "").trim();
  return `The first sync pass did not complete${detail ? `: ${detail}` : ""}. Nothing needs to be reset: the next pass starts again from the beginning.`;
}

/** rclone's output with its generic "Must run --resync" advice removed (it does not apply to a pass that never completed). */
export function withoutResyncAdvice(tail: unknown): string {
  return plain(tail).split(/\r?\n/).filter((line) => !/Must run --resync/i.test(line)).join("\n");
}

/** The admin alert for a conversation that HAS synced and whose Drive folder can no longer be opened (not a damaged state). */
export function folderLostNotice({ label, folderId = "", account = "", kind }: { label: string; folderId?: string; account?: string; kind: DriveRemoteFailure }): string {
  const folder = folderId ? `folder ${folderId}` : "its Drive folder";
  const why = kind === "not_found" ? "Google Drive answers that it does not exist for that account" : "Google Drive refused access";
  return [
    `⚠️ Google Drive sync for *${label}* has stopped: ${accountWords(account)} can no longer open ${folder} (${why}). The channel's files are untouched.`,
    `Fix: share the folder (Editor) with ${account || "the sync account"} again, or link the channel to the right folder. This is not a damaged sync state.`,
  ].join("\n");
}
