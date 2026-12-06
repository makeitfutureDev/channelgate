// Background-work + approval tools for the gateway control MCP server: daemon-owned background
// jobs and agents, plan approvals in the conversation, progress-report snapshots, and Claude's
// permission-prompt target. Split out of gateway-server.js — registered via
// register(server, ctx); the tool contracts are unchanged. The words name the conversation's own
// chat system (its adapter's label), never one chat system for all.
import { z } from "zod";
import { progressReportInputSchema } from "../../engines/progress-report.js";
import { requestedToolName } from "../../gateway/direct-permission-requests.ts";
import { audience } from "../tool-audience.ts";
import { platformOfConversation } from "../../platforms/ids.js";
import { platformOr } from "../../platforms/registry.js";

/** The name of the chat system this conversation runs on ("Slack", "Microsoft Teams", …). */
const chatSystemLabel = (channelId) => platformOr(platformOfConversation(channelId)).label;

export function register(server, ctx) {
  const { channelId, slug, createdBy, threadKey, admissionThreadKey = threadKey, text, daemon } = ctx;
  const chatLabel = chatSystemLabel(channelId);

  // ── Background jobs (auto/admin channels) ───────────────────────────────────────
  // Hand a long-running shell command to the DAEMON instead of backgrounding it yourself with
  // `nohup … &`. Your `claude -p` process exits the moment this turn ends, so a self-detached job
  // would finish with nobody to react. The daemon tracks the job and, when it finishes, RE-INVOKES
  // you in this same thread (your session resumes with full context) to continue automatically.
  server.registerTool(
    "run_in_background",
    audience("everyone", {
      description:
        "Run a long-running shell COMMAND in the background and CONTINUE AUTOMATICALLY when it finishes. " +
        "The gateway daemon owns the job (not your turn), so you MUST end your turn right after calling " +
        "this — do NOT poll, sleep, tail logs, or wait. When the job exits, you will be re-invoked in " +
        "THIS thread with a plain-language outcome + output tail, and your session resumes with full " +
        "context so you can pick up where you left off. The command runs with bash in this channel's " +
        `working folder. \`label\` is a short human name shown in ${chatLabel}. Use this for builds, long ` +
        "transcriptions/ASR, test suites, data jobs — anything over a minute. Requires the channel to be " +
        "in auto mode (or admin mode with an admin author). In auto mode the job runs inside this channel's " +
        "container and starts directly, with no approval card — the same confinement and auto-approval your own " +
        "Bash calls have. Admin mode starts directly only for an admin author. Only a job outside a container " +
        "(plain bash on the daemon account) posts a durable approval with the exact command that a gateway admin " +
        "must click; then the tool returns immediately after saving the request, and the Run it button remains " +
        "valid across daemon/engine restarts and directly starts that one exact command once. " +
        "run_agent_in_background is the alternative when the work can run as a normal confined agent (every mode). " +
        "In either case, STOP and end your turn.",
      inputSchema: { command: z.string(), label: z.string().optional() },
    }),
    async ({ command, label }) => {
      if (!channelId) return text("No channel context — can't run a background job here.");
      if (!daemon.available("background")) return text("Background jobs are unavailable right now.");
      try {
        const data = await daemon.call("background", { channelId, slug, authorId: createdBy, threadKey, admissionThreadKey, command, label: label || "" }, { timeoutMs: 15_000 });
        if (!data.ok) return text(`Couldn't start the background job: ${data.error || "unknown error"}`);
        if (data.pendingApproval) {
          return text(
            `⏳ Approval saved for background job *${data.label}*. The exact-command *Run it* button remains active across restarts. ` +
              `END YOUR TURN — when a gateway admin clicks it, the daemon starts the job directly and posts its status/result here. ` +
              `Do not wait or poll.`
          );
        }
        return text(
          `✅ Started background job *${data.label}* (id ${data.id}). It's running on the daemon now. ` +
            `END YOUR TURN — I'll be re-invoked in this thread automatically when it finishes, and continue from there. ` +
            `Do not wait or poll.`
        );
      } catch (e) {
        return text(`Couldn't start the background job: ${e.message}`);
      }
    }
  );

  // The durable form of a subagent. The engine's own Agent/Task background option dies with your
  // process (a Stop hook blocks you from orphaning one mid-turn), so for delegated work that should
  // continue AFTER your reply, hand the task to the daemon: it runs a fresh engine session in this
  // channel's folder and posts the self-contained agent report directly when it finishes.
  server.registerTool(
    "run_agent_in_background",
    audience("everyone", {
      description:
        "Launch a BACKGROUND AGENT: the gateway daemon runs a separate engine session (Claude or Codex, " +
        "same channel folder/lockdown/mode) on the given TASK and POSTS ITS FINAL REPORT DIRECTLY into " +
        "this thread when it finishes. Use this INSTEAD of the " +
        "built-in Agent/Task background option whenever delegated work should outlive your current turn " +
        "(long research, big builds/analyses, multi-step side quests). The daemon owns the job, so you MUST " +
        "end your turn right after calling this — do NOT poll or wait. Write `task` as a complete, " +
        "self-contained brief (the agent starts with no context from this conversation); `label` is a short " +
        `human name shown in ${chatLabel}. Works in every channel mode — the agent obeys the channel's own ` +
        "permissions exactly like a normal turn; in an ADMIN channel an admin's agent runs at the auto tier " +
        "(writable + auto-approved, still sandboxed — never sandbox-off). Agents may run up to a week. " +
        "The report uses the normal sanitized/chunked reply pipeline and does not depend on a second " +
        "parent-model turn. Returns a job id; after that, STOP and end your turn.",
      inputSchema: {
        task: z.string(),
        label: z.string().optional(),
        // Optional runtime for the agent: a skill that prefers the OTHER engine is delegated this
        // way (skill-runtime.js). Validated daemon-side against the enabled, channel-approved
        // engines and the engine's model patterns; an unknown pair refuses, never silently drops.
        engine: z.string().optional().describe("Run the agent on this engine (e.g. \"claude\", \"codex\") instead of the conversation's"),
        model: z.string().optional().describe("Run the agent with this model (must belong to the chosen/current engine)"),
      },
    }),
    async ({ task, label, engine, model }) => {
      if (!channelId) return text("No channel context — can't run a background agent here.");
      if (!daemon.available("background")) return text("Background agents are unavailable right now.");
      try {
        const data = await daemon.call("background", {
          kind: "agent", channelId, slug, authorId: createdBy, threadKey, admissionThreadKey, task, label: label || "",
          ...(engine ? { engine: String(engine) } : {}), ...(model ? { model: String(model) } : {}),
        }, { timeoutMs: 15_000 });
        if (!data.ok) return text(`Couldn't start the background agent: ${data.error || "unknown error"}`);
        return text(
          `✅ Started background agent *${data.label}* (id ${data.id}). It's running on the daemon now. ` +
            `END YOUR TURN — the daemon will post the agent's final report directly in this thread when it finishes. ` +
            `Do not wait or poll.`
        );
      } catch (e) {
        return text(`Couldn't start the background agent: ${e.message}`);
      }
    }
  );

  server.registerTool(
    "request_approval",
    audience("everyone", {
      description:
        "Ask the user to approve a plan or proposed action before continuing. Use this instead " +
        `of ending your reply with a plain approval question. The gateway posts a visual ${chatLabel} approval ` +
        "object in this thread with Approve, Deny, and Comment/request-changes controls, waits for the " +
        "decision, and returns JSON: { approved, feedback, decided_by }. If approved, continue. If denied " +
        "or feedback is present, incorporate the feedback before proceeding.",
      inputSchema: {
        title: z.string().optional(),
        details: z.string(),
        approve_label: z.string().optional(),
        deny_label: z.string().optional(),
      },
    }),
    async ({ title, details, approve_label, deny_label }) => {
      if (!channelId) return text(JSON.stringify({ approved: false, feedback: "No channel context — cannot request an approval.", decided_by: "" }));
      if (!daemon.available("approval")) return text(JSON.stringify({ approved: false, feedback: "Approvals are unavailable right now.", decided_by: "" }));
      try {
        const data = await daemon.call("approval", {
          approvalType: "agent",
          channelId,
          slug,
          authorId: createdBy,
          threadKey,
          toolName: title || "Approval requested",
          toolInput: { details },
          approveText: approve_label || "Approve",
          denyText: deny_label || "Deny",
        }, { timeoutMs: 280_000 });
        return text(JSON.stringify({ approved: Boolean(data.allow), feedback: data.comment || data.reason || "", decided_by: data.decidedBy || "" }));
      } catch (e) {
        return text(JSON.stringify({ approved: false, feedback: `Approval request failed: ${e.message}`, decided_by: "" }));
      }
    }
  );

  // ── Progress report (any allowed user) ──────────────────────────────────────
  // The daemon renders this tool's normalized engine event in the chat system. The MCP handler only
  // acknowledges the already-validated snapshot; it intentionally owns no rendering or state.
  if (ctx.progressReport) {
    server.registerTool(
      "report_progress",
      audience("always", {
        description:
          "Publish a progress-report snapshot for long work with known stages. Call this " +
          "before substantive work, then send the full authoritative snapshot at stage boundaries. " +
          "Preserve stable step IDs and order across updates, keep at most one step in_progress, and " +
          "use semantic user-facing stages rather than Read, Bash, or other internal tool calls. Mark " +
          "failed stages as error. This is distinct from the automatic tool-call trace: it communicates " +
          `the work's meaningful stages, while the daemon renders the snapshot in ${chatLabel}.`,
        inputSchema: progressReportInputSchema,
      }),
      async () => text("Foreground progress plan accepted.")
    );
  }

  registerPermissionPrompt(server, ctx);
}

// Claude's --permission-prompt-tool target, on its own so a REDUCED toolset (the delivered agent
// message, gateway-server.js AGENT_MESSAGE_TOOLSET) can keep approval cards without the job tools.
export function registerPermissionPrompt(server, ctx) {
  const { channelId, slug, createdBy, threadKey, text, daemon } = ctx;
  const chatLabel = chatSystemLabel(channelId);
  // ── Permission prompt (Claude's --permission-prompt-tool target) ────────────────
  // Claude calls this for any tool that isn't pre-approved (non-bypass runs). We forward the
  // request to the daemon, which posts approval buttons in the conversation and blocks until someone decides,
  // then return Claude's required decision JSON. Fail-safe: anything unexpected → deny.

  // Mask secret-bearing argument values in the COPY of the input that travels to the daemon: it
  // gets rendered in approval buttons and could end up logged. A value is secret when its own
  // argument name says so (token/secret/password/api-key), or when it is the `value` of a pair
  // whose `key` or `name` names a secret — change_setting's `personal.composioToken`, an
  // environment secret's `value` (add_credential with type `secret`, or the older set_secret). The
  // original input is still returned untouched in `updatedInput` so the approved tool call runs
  // with the real value.
  const SECRET_KEY_RE = /token|secret|password|api[-_]?key|credential/i;
  const secretPair = (object, toolName) => /(^|__)set_secret$/.test(String(toolName || ""))
    || (/(^|__)add_credential$/.test(String(toolName || "")) && object.type === "secret")
    || ["key", "name"].some((field) => typeof object[field] === "string" && SECRET_KEY_RE.test(object[field]));
  function maskSecrets(value, toolName) {
    if (Array.isArray(value)) return value.map((item) => maskSecrets(item));
    if (value && typeof value === "object") {
      const out = {};
      const pair = secretPair(value, toolName);
      for (const [k, v] of Object.entries(value)) {
        const secret = SECRET_KEY_RE.test(k) || (pair && k === "value");
        out[k] = secret && typeof v === "string" && v ? "(redacted)" : maskSecrets(v);
      }
      return out;
    }
    return value;
  }
  server.registerTool(
    "permission_prompt",
    audience("always", {
      description:
        "Internal — Claude Code's permission-prompt target. Routes a tool-permission request to " +
        `${chatLabel} approval buttons and returns allow/deny. Not meant to be called directly.`,
      // Accept whatever Claude sends (field names vary across versions); unknown keys are dropped.
      inputSchema: { tool_name: z.string().optional(), input: z.any().optional(), tool_input: z.any().optional(), tool_use_id: z.string().optional() },
    }),
    async (args) => {
      const toolName = requestedToolName(args);
      const toolInput = args?.input ?? args?.tool_input ?? {};
      const decide = (allow, message) =>
        text(JSON.stringify(allow ? { behavior: "allow", updatedInput: toolInput } : { behavior: "deny", message: message || "Denied" }));
      if (!daemon.available("approval")) return decide(false, "Approvals are unavailable right now.");
      try {
        // Only Claude Code's harness calls this tool on its own. In a run whose signed engine is
        // another CLI the caller can only be the model, so the daemon is told: such an approval is
        // decided once and never remembered (gateway/direct-permission-requests.ts). A Claude run
        // is told apart on the daemon's side, from the engine's own output stream.
        const data = await daemon.call("approval", { channelId, slug, authorId: createdBy, threadKey, toolName, toolInput: maskSecrets(toolInput, toolName), ...(ctx.permissionPromptModelOnly === true ? { modelRequested: true } : {}) }, { timeoutMs: 280_000 });
        return decide(Boolean(data.allow), data.reason || `Denied in ${chatLabel}`);
      } catch (e) {
        return decide(false, `Approval request failed: ${e.message}`);
      }
    }
  );
}
