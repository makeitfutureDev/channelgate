// A background job's status, as cards of the neutral model (src/platforms/ui-intent.ts) every chat
// system renders with its own renderer: the card the job's "started" notice carries, the card a
// "Check status" click answers with, and the `/jobs` list. Their button is the card action router's
// bgjob.status (gateway/card-action-handlers.ts); the `cg_bgjob_status` Block Kit button Slack
// messages carried before the card model is answered by the same action (src/slack/ui-actions.ts).
//
// Authorization is the CALLER's: it must have admitted the clicker to the conversation whose
// `slug` it passes. A job is reported only when it belongs to that conversation, so a job id lifted
// from another conversation reads nothing.
import { readFileSync } from "node:fs";
import path from "node:path";
import { gatewayRoot } from "../config/paths.js";
import { getChannelEntry, getChannelMeta, isAdmin, isApproved } from "../config/store.js";
import { isAuthorized } from "./modes.js";
import { getActiveBackgroundJobs } from "./background.js";
import { UI_CARD_LIMITS, uiActionButton, uiCard } from "../platforms/ui-intent.ts";

export const BACKGROUND_STATUS_ACTION = "bgjob.status";
export const BACKGROUND_ACCESS_DENIED = "You're not authorized to see this conversation's background work.";
const JOB_ID = /^[a-f0-9-]{4,40}$/i;
const TAIL_CHARS = 600;

export function formatSpan(ms) {
  return ms < 60_000 ? "under a minute" : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m`
    : ms < 86_400_000 ? `${(ms / 3_600_000).toFixed(1)}h` : `${(ms / 86_400_000).toFixed(1)}d`;
}

const kindLabel = kind => kind === "agent" ? "Background agent" : "Background job";
const lastLines = (text, count = 6) => String(text || "").trim().split("\n").filter(Boolean).slice(-count).join("\n").slice(-TAIL_CHARS);

// { state: "running" | "finishing" | "finished" | "unknown", ... } for one job of one conversation.
export function backgroundJobStatus({ jobId, slug, jobs = getActiveBackgroundJobs(), root = gatewayRoot } = {}) {
  const id = String(jobId || "");
  if (!JOB_ID.test(id) || !slug) return { state: "unknown", id };
  const live = jobs?.status?.(id);
  if (live && live.slug === slug) {
    return { state: live.finished ? "finishing" : "running", id, kind: live.kind, what: kindLabel(live.kind), label: live.label,
      runtimeMs: live.runtimeMs, maxMs: live.maxMs, recent: lastLines(live.tail) };
  }
  if (live) return { state: "unknown", id };
  // The live record is gone the moment a job finishes, but its log survives: keep the button
  // useful after completion instead of a bare "not running".
  let recent = "";
  try { recent = readFileSync(path.join(root(), "logs", "bg", `${slug}__${id}.log`), "utf8").trim().slice(-TAIL_CHARS); }
  catch { /* no log for this conversation */ }
  return recent ? { state: "finished", id, recent } : { state: "unknown", id };
}

// Who may see a conversation's background work: the same gate as Slack's button and /status — an
// admin or an approved user this conversation admits. `conversationId` must come
// from the surface's verified envelope, never from card data. Returns the conversation's entry.
export async function backgroundAccessEntry(conversationId, userId) {
  const entry = await getChannelEntry(conversationId);
  const meta = entry ? await getChannelMeta(entry.slug) : null;
  if (!meta) return null;
  const [adminUser, approvedUser] = await Promise.all([isAdmin(userId), isApproved(userId)]);
  return isAuthorized(meta, userId, Boolean(meta.isDM), { isAdminUser: adminUser, isApprovedUser: approvedUser }) ? entry : null;
}

// One status as plain lines (Markdown-light: bold only), shared by the card and the text fallback.
export function backgroundStatusLines(status) {
  if (status.state === "running") {
    return [`⏳ **${status.what}** ${status.label} is still running — ${formatSpan(status.runtimeMs)} elapsed (cap ${formatSpan(status.maxMs)}).`,
      status.recent ? `Recent activity:\n${status.recent}` : "No output yet."];
  }
  if (status.state === "finishing") {
    return [`🏁 **${status.what}** ${status.label} finished after ${formatSpan(status.runtimeMs)} — its result is being posted here now.`,
      ...(status.recent ? [`Last activity:\n${status.recent}`] : [])];
  }
  if (status.state === "finished") return ["🏁 This job already finished — its result was posted in this conversation.", `Last activity:\n${status.recent}`];
  return ["This job is no longer running here — it finished or was interrupted, and its result is posted in its conversation."];
}

// The running jobs of one conversation, newest first, for `/jobs`.
export function listBackgroundJobs(slug, { jobs = getActiveBackgroundJobs() } = {}) {
  if (!slug) return [];
  return (jobs?.listForChannel?.(slug) || []).map(job => ({ ...job, what: kindLabel(job.kind) }))
    .sort((a, b) => a.runtimeMs - b.runtimeMs);
}

// A status button names only the job (the card's ref); the click re-authorizes everything.
const statusButton = (label = "Check status") => uiActionButton({ action: BACKGROUND_STATUS_ACTION, label });

// The "started" notice: what is running under its title, and the status button.
export function backgroundStartedUi({ id, kind, label }) {
  const title = `${kind === "agent" ? "🤖" : "⚙️"} ${kindLabel(kind)}: ${label}`;
  const line = "Running — the result will be posted here when it finishes.";
  return uiCard({ ref: id, title, text: `${title}\n${line}`, body: [{ kind: "text", md: line }], actions: [statusButton()] });
}

// What a status click answers with: the headline, the recent activity shown as written (a preview),
// and Refresh while the job lives.
export function backgroundStatusUi(status) {
  const [headline, ...rest] = backgroundStatusLines(status);
  const live = status.state === "running" || status.state === "finishing";
  return uiCard({ ref: status.id, title: "Background work status", text: [headline, ...rest].join("\n\n"),
    body: [{ kind: "text", md: headline }, ...rest.map(line => ({ kind: "preview", text: line, max: UI_CARD_LIMITS.preview }))],
    actions: live ? [statusButton("Refresh")] : [] });
}

// `/jobs` carries one status button PER job, and a card of the neutral model names one record, so
// the list card is each chat system's own (msteams/ and googlechat/ background-controls.js) over
// these lines; the text below is every chat system's fallback.
export const backgroundJobLine = job => `${job.what} **${job.label}** — ${formatSpan(job.runtimeMs)} elapsed (id ${job.id})`;

export function backgroundJobsText(list) {
  if (!list.length) return "No background jobs are running in this conversation.";
  return [`Background work in this conversation (${list.length}):`,
    ...list.slice(0, 10).map(job => `- ${backgroundJobLine(job)}`)].join("\n");
}
