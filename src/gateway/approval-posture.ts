// The run's own permission posture, as the daemon's approval path must see it.
//
// A permission prompt (Claude Code's `--permission-prompt-tool mcp__gateway__permission_prompt`)
// reaches the daemon's `approval` handler (src/slack/approvals.js requestApproval), which decides
// whether to answer it without a card: Auto mode, or an admin author in an Admin channel. That
// decision used to read only the STORED channel metadata. A run narrowed below the channel — the
// HTTP run API's per-run `mode: "read"` or `"worker"` on an Auto or Admin channel — therefore had
// its prompts auto-approved by the very channel posture the override was meant to remove: the
// read-mode Claude settings left Write unlisted, Claude asked, and the stored Auto answered yes.
//
// The fix carries the run's resolved posture to the daemon in a value the run cannot forge: a
// claim in the daemon-signed run capability (src/gateway/mcp-capability.js). The gateway MCP
// server copies the VERIFIED claim onto the approval request (src/mcp/gateway-server.js
// ctxFromClaims), overwriting anything a tool argument could carry, and requestApproval intersects
// it with the stored channel. Narrowing only: a claim can switch a stored grant off, never on.

export interface ApprovalPosture {
  autoMode: boolean;
  adminMode: boolean;
}

interface PostureMeta {
  autoMode?: unknown;
  adminMode?: unknown;
}

const POSTURE_KEYS = ["autoMode", "adminMode"] as const;

/** The posture a run actually resolved (after per-run, per-thread and author narrowing). */
export function approvalPostureFor(meta: PostureMeta | null | undefined): ApprovalPosture {
  return { autoMode: Boolean(meta?.autoMode), adminMode: Boolean(meta?.adminMode) };
}

/**
 * The exact shape a capability may carry: absent (an older token — the stored channel decides, as
 * before), or an object holding exactly the two booleans. Anything else is a tampered payload.
 */
export function validApprovalPosture(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === POSTURE_KEYS.length &&
    POSTURE_KEYS.every((key) => typeof (value as Record<string, unknown>)[key] === "boolean");
}

/**
 * The stored channel view the approval decision reads, narrowed by the run's signed posture.
 * Without a (valid) posture the stored view is returned unchanged; with one, each grant survives
 * only when BOTH the channel and the run hold it.
 */
export function narrowByRunPosture<T extends PostureMeta>(stored: T, posture: unknown): T {
  if (posture === undefined || posture === null) return stored;
  // A malformed posture never reaches here through a verified capability; if one does, fail closed.
  const run = validApprovalPosture(posture) ? (posture as ApprovalPosture) : { autoMode: false, adminMode: false };
  return {
    ...stored,
    autoMode: Boolean(stored?.autoMode) && run.autoMode,
    adminMode: Boolean(stored?.adminMode) && run.adminMode,
  };
}
