// The run's own permission posture, as the daemon's approval path must see it.
//
// A permission prompt (Claude Code's `--permission-prompt-tool mcp__gateway__permission_prompt`)
// reaches the daemon's `approval` handler (src/gateway/approvals.ts requestApproval), which decides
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
  allowBash?: boolean;
}

interface PostureMeta {
  allowBash?: unknown;
  autoMode?: unknown;
  adminMode?: unknown;
}

const POSTURE_KEYS = ["autoMode", "adminMode"] as const;

/** The posture a run actually resolved (after per-run, per-thread and author narrowing). */
export function approvalPostureFor(meta: PostureMeta | null | undefined): ApprovalPosture {
  return { autoMode: Boolean(meta?.autoMode), adminMode: Boolean(meta?.adminMode), allowBash: Boolean(meta?.allowBash) };
}

/**
 * The exact shape a capability may carry: absent (an older token — the stored channel decides, as
 * before), or an object holding the two mode booleans and an optional allowBash boolean.
 * Older signed postures lack allowBash; new ones include it to distinguish Read from Worker.
 */
export function validApprovalPosture(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (keys.length === POSTURE_KEYS.length ||
      (keys.length === POSTURE_KEYS.length + 1 && keys.includes("allowBash") &&
        typeof (value as Record<string, unknown>).allowBash === "boolean")) &&
    POSTURE_KEYS.every((key) => typeof (value as Record<string, unknown>)[key] === "boolean");
}

/**
 * Does the run's own posture let a permission prompt be answered without a card?
 *
 * The daemon first asks whether the STORED channel would auto-approve (Auto mode, or Admin mode
 * with an admin author); this is the second, independent half, and both must agree. It is the
 * DECISION that narrows, not each flag: a run API `mode: "auto"` on an Admin channel resolves to
 * Auto on and Admin off, and must still be answered — the channel would auto-approve (Admin + admin
 * author) and so would the run (Auto). Without a posture (an older token) the stored channel alone
 * decides, as before; a malformed one never auto-approves.
 */
export async function postureAutoApproves(posture: unknown, isAdminAuthor: () => Promise<boolean> | boolean): Promise<boolean> {
  if (posture === undefined || posture === null) return true;
  if (!validApprovalPosture(posture)) return false;
  const run = posture as ApprovalPosture;
  if (run.autoMode) return true;
  return run.adminMode && Boolean(await isAdminAuthor());
}

/**
 * A remembered tool grant must not restore channel capabilities this run removed.
 * Do not reuse it when this run has removed automatic approval or shell/write access. Compare
 * capabilities, not individual flags: Auto on an Admin channel still has both capabilities.
 * Tokens without a posture keep their old behavior; older two-flag postures can narrow the
 * Auto/Admin decision but cannot distinguish Read from Worker. Every new mint carries allowBash.
 */
export async function postureAllowsRememberedApproval(
  posture: unknown,
  channel: PostureMeta,
  isAdminAuthor: () => Promise<boolean> | boolean,
): Promise<boolean> {
  if (posture === undefined || posture === null) return true;
  if (!validApprovalPosture(posture)) return false;
  const run = posture as ApprovalPosture;
  const channelAuto = Boolean(channel.autoMode) || (Boolean(channel.adminMode) && Boolean(await isAdminAuthor()));
  if (channelAuto && !await postureAutoApproves(run, isAdminAuthor)) return false;
  const channelWrites = Boolean(channel.allowBash || channel.autoMode || channel.adminMode);
  return run.allowBash === undefined || !channelWrites || Boolean(run.allowBash || run.autoMode || run.adminMode);
}
