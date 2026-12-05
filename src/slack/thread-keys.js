// The session-key → Slack thread rule moved to src/platforms/thread-keys.ts. This re-export is for
// the Slack folder's own files only (approvals.js re-exports it for its callers); code outside
// src/slack imports the neutral module.
export { isSlackTs, slackThreadFor } from "../platforms/thread-keys.ts";
