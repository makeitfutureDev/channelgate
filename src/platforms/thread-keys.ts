// A run's `threadKey` is its SESSION key, which is not always a Slack thread. Scheduled runs use
// `sched-<id>-<ts>`, background agents `<realTs>::agent-<id>`, and API jobs their own shapes.
// Posting one of those as `thread_ts` makes Slack reject the call outright (invalid_thread_ts), so
// anything that posts into "the run's thread" must resolve it first. Kept in its own tiny module
// (rather than in gateway/approvals.ts, which pulls in the whole run/engine graph) so the MCP tool
// servers — separate child processes — can share the exact same rule. It lives in the chat-surface
// layer, not in the Slack folder: it is a pure rule about session keys with no dependency, and
// the scheduler, background jobs, the run API, the dashboard and the MCP tools all ask it.
//
// A Slack message timestamp is "<seconds>.<microseconds>" — and ONLY that shape is accepted as a
// thread_ts.
export function isSlackTs(value: unknown): boolean {
  return /^\d+\.\d+$/.test(String(value ?? ""));
}

// Resolve the real Slack thread for a session key: the key itself when it IS a ts, its `<ts>::`
// prefix when the key was derived from a real thread, and otherwise null — meaning "post this
// TOP-LEVEL in the channel", which is the only thing Slack will accept for a synthetic key.
export function slackThreadFor(threadKey: unknown): string | null {
  const key = String(threadKey ?? "");
  if (isSlackTs(key)) return key;
  const head = key.split("::")[0];
  return isSlackTs(head) ? head : null;
}

// The thread a chat system shows for a session key: its adapter's own `displayThread` (Slack's is
// slackThreadFor above), otherwise the key itself, which that chat system's connector scopes (a
// Google Chat thread name, a Teams reply chain, or top level in a flat conversation). The adapter
// is passed in, so this module keeps no dependency.
export function displayThreadFor(adapter: { displayThread?: (threadKey: string) => string | null } | null | undefined, threadKey: string): string | null {
  return typeof adapter?.displayThread === "function" ? adapter.displayThread(threadKey) : threadKey;
}
