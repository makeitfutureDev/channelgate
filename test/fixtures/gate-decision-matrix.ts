// What the control-plane gate (buildControlPlane in src/mcp/gateway-server.js) decides for a call:
// who may make it (authz), who must click its card (tier), whether a card is posted at all, how
// the card's call is kept (saved for the click, answered inline, or prepared by the gate itself),
// which rank the saved call holds its requester to, and why a call is refused before any card.
//
// gateDecisions() evaluates a fixed matrix of sample calls — each gated tool with arguments that
// move its decision (sudo or not, a scope, a purpose, a switch on or off, the caller's own account
// or another person's) under each kind of caller and conversation — against TODAY's gate.
// test/fixtures/gate-decisions-base.json is that answer frozen when the per-action gate was
// introduced. A later change that merges tools compares against it: every row of the base must get
// the same decision now, through the call its retired name stands for when its tool was renamed
// (./retired-calls.ts over src/mcp/tool-names.ts).
//
// Never regenerate the base for a rename; a reviewed difference is declared in
// test/retired-tool-names.test.ts. Regenerate only for a reviewed change of the gate itself:
//   WRITE_GATE_DECISIONS_BASE=1 node scripts/run-tests.mjs test/retired-tool-names.test.ts
// Call ensureTestEnv() before importing this module.
import { readFileSync } from "node:fs";
import { retiredCallForTest } from "./retired-calls.ts";

const load = (name: string) => import(name);

export const GATE_BASE_FILE = new URL("./gate-decisions-base.json", import.meta.url);

export const GATE_ADMIN = "U_GATE_ADMIN";
export const GATE_MEMBER = "U_GATE_MEMBER";
export const GATE_OTHER = "U_GATE_OTHER";
const CHANNEL = "C_GATE_MATRIX";
const SLUG = "gate-matrix";

export interface GateDecision {
  tool: string;
  context: string;
  args: Record<string, unknown>;
  authz: string;
  tier: string;
  card: boolean;
  /** How a card's call is kept: "saved" for the click, "inline" (answered in the turn), "prepared" by the gate. */
  save?: string;
  requesterTier?: string;
  /** The gate canonicalises the arguments before anything else (an egress destination). */
  prepare?: boolean;
  precheck: string;
}

type Args = Record<string, unknown>;

// Arguments that move a decision. Values never matter beyond that: the matrix records the gate's
// answer, not the handler's.
// `SUDO_SCHEDULE` stands for the id of the one sudo schedule the matrix seeds (a fresh id per run).
export const SUDO_SCHEDULE = "<the seeded sudo schedule>";
function sampleArgs(): Record<string, Args[]> {
  const sudoScheduleId = SUDO_SCHEDULE;
  const scopes = ["personal", "conversation", "organization"];
  const onOff = [{ enabled: true }, { enabled: false }];
  return {
    create_schedule: [{ sudo: true, description: "Nightly", prompt: "Clean the build cache." }, { sudo: false, prompt: "Remind me." }, { prompt: "Remind me." }],
    update_schedule: [{ id: "no-such-schedule" }, { id: "no-such-schedule", sudo: false }, { id: "no-such-schedule", sudo: true, prompt: "Run it as root." },
      { id: sudoScheduleId }, { id: sudoScheduleId, sudo: false }, { id: sudoScheduleId, prompt: "Changed task." }],
    set_channel_admin_mode: onOff,
    set_channel_vpn: onOff,
    allow_channel_ssh_host: [{ host: "git.example.com" }, { host: "git.example.com", port: 2222 }],
    allow_channel_private_host: [{ host: "db.internal", port: 5432, address: "10.0.0.5" }],
    revoke_channel_private_host: [{ host: "db.internal", port: 5432 }],
    set_channel_network: onOff,
    set_channel_approved_harnesses: [{ approved: ["claude"] }, { approved: [] }],
    set_channel_bash: onOff,
    set_channel_auto_mode: onOff,
    set_channel_skill_swap: onOff,
    set_channel_agent_profile: [{ description: "Answers billing questions." }],
    set_channel_workdir: [{ path: "/srv/project" }],
    clear_channel_workdir: [{}],
    add_channel_folder: [{ path: "/srv/shared", mode: "ro" }, { path: "/srv/shared", mode: "rw" }, { path: "/srv/shared" }],
    remove_channel_folder: [{ path: "/srv/shared" }],
    set_channel_drive_folder: [{ folder: "https://drive.google.com/drive/folders/abc" }],
    clear_channel_drive_folder: [{}],
    add_channel_mcps: [{ names: ["github"] }],
    remove_channel_mcps: [{ names: ["github"] }],
    update_skill_template: [{ template: "sales", add: ["pdf"] }, { template: "sales", remove: ["pdf"] }, { template: "sales", add: ["pdf"], remove: ["csv"] }],
    decide_skill_proposal: [{ id: 999_999, decision: "approve" }, { id: 999_999, decision: "reject" }],
    sync_skill_sources: [{}],
    publish_skill: [{ slug: "onboarding" }],
    set_skill_scope: [{ slug: "onboarding", scope: "organization" }],
    add_org_skills: [{ slugs: ["pdf", "csv"] }],
    remove_org_skills: [{ slugs: ["pdf"] }],
    add_skill_source: [{ kind: "git", url: "https://example.com/skills.git", token: "example-token" }, { kind: "git", url: "https://example.com/skills.git" }],
    set_skill_source: [{ id: 1, enabled: false }],
    remove_skill_source: [{ id: 1 }],
    set_skill_excluded: [{ slug: "pdf", excluded: true }],
    set_skill_governance: [{ slug: "pdf", mandatory: true }],
    create_public_file_link: [{ path: "report.pdf", purpose: "share" }, { path: "report.pdf", purpose: "share", minutes: 120 }, { path: "report.pdf", purpose: "share", minutes: -1 },
      { path: "report.pdf", purpose: "upload" }],
    update_channel_instructions: [{ mode: "append", text: "Answer in French." }, { mode: "replace", text: "Answer in French." }],
    update_gateway: [{}],
    restart_gateway: [{}],
    update_gateway_guide: [{ file: "references/tables.md", content: "x" }, { content: "x" }],
    reset_gateway_guide: [{}],
    // gateway_guide's two actions added after the base was frozen (compare, keep): their rows are
    // APPENDED to the base, every earlier row unchanged (test/guide-override-staleness.test.ts).
    gateway_guide: [{ action: "compare", file: "references/tables.md" }, { action: "keep", file: "references/tables.md" }],
    // gateway_settings was added after the base was frozen: its rows are APPENDED to the base,
    // every earlier row unchanged (test/gateway-settings-tool.test.ts). An open setting, a batch
    // with a setting closed to the agent's door, and the read.
    gateway_settings: [{ action: "list" }, { action: "change", settings: { maxConcurrentRuns: 5 } },
      { action: "change", settings: { maxConcurrentRuns: 5, containerEgressMode: "bridge" } }],
    change_setting: [{ key: "runtime.model", value: "opus" }],
    set_my_reply_mentions: onOff,
    set_my_voice_auto_start: onOff,
    set_my_composio_token: [{ token: "example-token" }],
    clear_my_composio_token: [{}],
    set_secret: scopes.map((scope) => ({ scope, name: "STRIPE_KEY", value: "example-value" })),
    remove_secret: scopes.map((scope) => ({ scope, name: "STRIPE_KEY" })),
    set_secret_mode: scopes.flatMap((scope) => ["readable", "hidden", "auto"].map((mode) => ({ scope, name: "DB_URL", mode }))),
    allow_secret_host: scopes.map((scope) => ({ scope, name: "STRIPE_KEY", host: "api.stripe.com" })),
    grant_channel_ssh: [{}, { user: GATE_OTHER }],
    revoke_channel_ssh: [{}, { user: GATE_OTHER }],
    set_license_key: [{ key: "example-key" }],
    clear_license_key: [{}],
    propose_thread_forks: [{ forks: [{ title: "A", prompt: "Try A." }] }],
    open_code_channel: [{ task: "Fix the login bug", mode: "in_place" }, { task: "Fix the login bug", mode: "worktree", name: "login" }, { task: "Fix the login bug" }],
    call_user: [{ reason: "The deploy finished." }, { reason: "The deploy finished.", in_minutes: 5 }],
    send_agent_message: [{ to: "#sales", message: "Did the invoice go out?" }],
    archive_code_channel: [{ summary: "Done." }, {}],
  };
}

interface GateContext {
  name: string;
  createdBy: string;
  principalTrusted: boolean;
  origin: string;
  meta: Record<string, unknown>;
}

const channelMeta = { channelId: CHANNEL, platform: "slack", type: "channel", isDM: false, access: "approved", manageAccess: "admins" };
const CONTEXTS: GateContext[] = [
  { name: "member in a channel", createdBy: GATE_MEMBER, principalTrusted: true, origin: "slack_foreground", meta: { ...channelMeta, allowBash: true } },
  { name: "admin in a channel", createdBy: GATE_ADMIN, principalTrusted: true, origin: "slack_foreground", meta: { ...channelMeta, allowBash: true } },
  { name: "member in their own direct message", createdBy: GATE_MEMBER, principalTrusted: true, origin: "slack_foreground", meta: { ...channelMeta, type: "im", isDM: true, dmUserId: GATE_MEMBER } },
  { name: "admin in an Admin-mode channel", createdBy: GATE_ADMIN, principalTrusted: true, origin: "slack_foreground", meta: { ...channelMeta, adminMode: true, allowBash: true } },
  { name: "member's scheduled run", createdBy: GATE_MEMBER, principalTrusted: true, origin: "schedule", meta: { ...channelMeta, allowBash: true } },
  { name: "unvouched run naming a member", createdBy: GATE_MEMBER, principalTrusted: false, origin: "api_foreground", meta: { ...channelMeta, allowBash: true } },
];

let seeded: Promise<string> | null = null;
/** The users and the one sudo schedule the matrix reads. Idempotent within a test process. */
function seed(): Promise<string> {
  seeded ||= (async () => {
    const { setUser } = await load("../../src/config/store.js");
    const { addSchedule, listForChannel } = await load("../../src/config/schedules.js");
    await setUser(GATE_ADMIN, { approved: true, isAdmin: true, name: "Gate Admin" });
    await setUser(GATE_MEMBER, { approved: true, isAdmin: false, name: "Gate Member" });
    await setUser(GATE_OTHER, { approved: true, isAdmin: false, name: "Gate Other" });
    const existing = listForChannel(CHANNEL).find((s: { sudo?: boolean }) => s.sudo === true);
    if (existing) return existing.id;
    return addSchedule({ channelId: CHANNEL, slug: SLUG, cron: "0 3 * * *", prompt: "Clean the build cache.", description: "Nightly", createdBy: GATE_ADMIN, sudo: true }).id;
  })();
  return seeded;
}

/** The gate plane a context gets, as createGatewayMcpServer builds it. */
async function planeFor(context: GateContext) {
  const { buildControlPlane } = await load("../../src/mcp/gateway-server.js");
  return buildControlPlane({
    loadMeta: async () => context.meta, createdBy: context.createdBy, principalTrusted: context.principalTrusted, channelId: CHANNEL, slug: SLUG,
    threadKey: "1700000000.000100", apiPrincipal: false, agentPrincipal: false, daemon: null, origin: context.origin,
  });
}

/**
 * Today's decision for one call, read through the gate's own helpers: the entry that decides the
 * call (an action's own, for a tool with actions) and the fields it declares. A tool the gate no
 * longer holds under that name is looked up as the call its retired name stands for
 * (./retired-calls.ts), so a merged tool is held to the decisions of every tool it replaced.
 */
export async function gateDecision(plane: Map<string, any>, tool: string, recorded: Args, context: string): Promise<GateDecision | null> {
  const server = await load("../../src/mcp/gateway-server.js");
  const sudoScheduleId = await seed();
  let name = tool;
  let args: Args = recorded.id === SUDO_SCHEDULE ? { ...recorded, id: sudoScheduleId } : recorded;
  if (!plane.has(name)) {
    const resolved = await retiredCallForTest(name, args, { channelId: CHANNEL, slug: SLUG, createdBy: contextNamed(context).createdBy, loadMeta: async () => contextNamed(context).meta });
    if (!resolved) return null;
    ({ tool: name, args } = resolved);
  }
  const gate = plane.get(name);
  if (!gate) return null;
  const entry = server.gateEntryFor(gate, args);
  const authz = server.gateAuthz(entry, args);
  const precheck = typeof entry.precheck === "function" ? String((await entry.precheck(args)) || "") : "";
  const details = await entry.details(args);
  const card = details !== null;
  const tier = server.gateCardTier(entry, args);
  const decision: GateDecision = { tool, context, args: recorded, authz, tier, card, precheck };
  if (entry.prepare) decision.prepare = true;
  if (card) {
    decision.save = entry.durablePrepare ? "prepared" : entry.inline === true ? "inline" : "saved";
    if (decision.save === "saved") {
      const saved = server.savedRequesterTier(entry, authz, tier);
      if (saved.requesterTier !== undefined) decision.requesterTier = saved.requesterTier;
    }
  }
  return decision;
}

const contextNamed = (name: string) => {
  const found = CONTEXTS.find((context) => context.name === name);
  if (!found) throw new Error(`no gate context named "${name}"`);
  return found;
};

/** Every decision of the matrix, in a stable order. */
export async function gateDecisions(): Promise<GateDecision[]> {
  const samples = sampleArgs();
  const out: GateDecision[] = [];
  for (const context of CONTEXTS) {
    const plane = await planeFor(context);
    for (const tool of Object.keys(samples).sort()) {
      for (const args of samples[tool]) {
        const decision = await gateDecision(plane, tool, args, context.name);
        if (!decision) throw new Error(`the gate has no entry for ${tool}`);
        out.push(decision);
      }
    }
  }
  return out;
}

/** The frozen base: the gate's decisions when the per-action gate was introduced. */
export function readGateBase(): GateDecision[] {
  return JSON.parse(readFileSync(GATE_BASE_FILE, "utf8"));
}

/** Today's decision for one row of the base: the same call, in the same kind of conversation. */
export async function decisionNow(row: Pick<GateDecision, "tool" | "context" | "args">): Promise<GateDecision | null> {
  return gateDecision(await planeFor(contextNamed(row.context)), row.tool, row.args, row.context);
}

/** The tools of today's gate, for the test that keeps the matrix complete. */
export async function gatedTools(): Promise<string[]> {
  return [...(await planeFor(CONTEXTS[0])).keys()].sort();
}

/** Stable key of one decision row: the base and the current answer are compared row by row. */
export const decisionKey = (row: Pick<GateDecision, "tool" | "context" | "args">) => `${row.context} | ${row.tool} | ${JSON.stringify(row.args)}`;
export { sampleArgs as __sampleArgs, CONTEXTS as GATE_CONTEXTS, planeFor as gatePlaneFor };
