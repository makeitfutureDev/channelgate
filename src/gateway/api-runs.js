import { userReplyMentionsEnabled } from "../config/user-preferences.js";
// HTTP run API: fire a headless run without a Slack message. `POST /api/runs` (see
// ../web/routes/runs.js) hands the parsed request here; startApiRun() provisions/resolves a gated
// folder, pre-mints a session, kicks the run through runMessage() in the background, and returns a
// job id + resume command immediately. GET /api/runs/:id reads the tracked status via getApiJob().
//
// Two shapes:
//  - no channel  → a dedicated auto-provisioned `api` folder; headless (result via status/webhook).
//  - channel given + its chat surface connected → runs as a REAL thread in that conversation (a
//    kickoff message starts the thread — a Slack ts, a Google Chat/Teams thread name — which is the
//    session key), so the answer posts back and it's continuable there too. conversationKey binds related events to one durable channel-scoped root.
//    Without a key, a failed kickoff falls back to a headless api-keyed thread.
//
// Either way the run is an ordinary admin's turn in that channel (its mode incl. Admin/Auto, memory,
// skills, connectors, the gateway tools, its thread's run queue, the post-reply memory review). The
// API key is an admin credential and acts as the fixed API principal (../config/api-principal.js),
// with the channel's agent Composio identity and no personal scope; a request's `author` is
// attribution only.
//
// Jobs are tracked in memory AND persisted to the `api_jobs` table so GET keeps working after a
// restart. In-flight work with an unknown outcome is interrupted, never replayed automatically.
// Completed output has a separate delivery checkpoint so recovery can resend it without a run.
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import path from "node:path";
import {
  getUser,
  getChannelEntry,
  getChannelsIndex,
  upsertChannelEntry,
  getChannelMeta,
  saveChannelMeta,
  patchChannelMeta,
  defaultChannelMeta,
} from "../config/store.js";
import { assertChannelEngineApproved } from "./channel-engines.js";
import { harnessSelection, normalizeLicensePool } from "./license-pool.js";
import { assertEngineSelectable } from "../engines/selection.js";
import { isLicenseTemplate, licenseTemplateRefusal, unservedModelReason } from "../engines/registry.js";
import { apiRunEffortRefusal, apiRunModel } from "./api-run-effort.ts";
import { runMessage, effectiveMeta, applyRunOverrides } from "./run.js";
import { ATTACHMENT_MAX_BYTES, oversizeMessage, readBoundedBytes } from "../util/bounded-bytes.js";
import { mkdirWithin, writeNoFollowWithin, writeStreamNoFollowWithin } from "./safe-fs.js";
import { assertPublicHttpUrl, resolvePublicHttpUrl } from "../web/security.js";
import { resolveRuntime } from "../runtimes/resolve.js";
import { buildResumeCommand as buildThreadResumeCommand } from "./resume-command.ts";
import { runQueue } from "./thread-turn-owner.ts";
import { claimFinish, claimStop } from "./thread-turn-queue.ts";
import { isMemorySaveTool } from "./channel-memory.js";
import { maybeQueueMemoryReview } from "./memory-review.js";
import { ensureChannelFolder, effectiveWorkDir } from "./folders.js";
import { auditApiRunStart } from "./api-run-audit.ts";
import { channelGateRefusal } from "./membership-refusal.ts";
import { TurnSetupFailure, asTurnSetupFailure } from "./turn-setup-failure.ts";
import { getEngine, ENGINES, getProgressView } from "../config/settings.js";
import { recordUsage } from "./usage.js";
import { logEvent } from "../util/logger.js";
import { toJson, fromJson } from "../db/index.js";
import { apiJobData, apiJobDataOldestFirst, apiJobDataSince, apiJobRowsNewestFirst, deleteSettledApiJobsBefore, saveApiJob } from "./api-runs-store.ts";
import { deliverResult, postNoticeWithMenu } from "../platforms/deliver.ts";
import { conversationSurface, hasConversationSurface } from "../platforms/conversation-surface.ts";
import { PROFILE_FLAGS, API_PRINCIPAL, isAuthorized } from "./modes.js";
import { isAdmin, isApproved } from "../config/store.js";
import { postNotice, postDirectMessage, automationTarget } from "../platforms/notify.js";
import { platformOfConversation } from "../platforms/ids.js";
import { DEFAULT_PLATFORM, capabilitiesFor, formatOutboundFor, platformLabel, platformSupports } from "../platforms/registry.js";
import { automationPrompt, classifyScheduleResult, normalizeSuccessCriteria, resultPosts, apiPostingRule, stripAutomationResult } from "./schedule-outcome.js";
import { API_MAX_INFLIGHT, apiSourceId, backfillApiRunLedger, normalizeApiRunName, noteApiDuplicate, noteApiRejection, openApiRun, syncApiRun } from "./api-run-history.js";
import { recordTaskOutcome, recordRunEvent, alertFailureStreak } from "./automation-run-recorder.js";
import { appendScheduleRunEvent } from "./schedule-runs.js";
import { plainFailureText } from "../util/process-outcome.js";
import { resolveApiConversation, threadPermalink, validateConversationKey } from "./api-conversations.js";
import { attachmentNote } from "./attachment-note.ts";

// The synthetic channel used when no target channel is supplied. It shows up in the admin UI like
// any channel (so its mode/tools/tokens are configurable there) but has no real Slack id, so runs
// against it never post to Slack.
export const API_CHANNEL_ID = "cg-api";
export const API_SLUG = "api";

// Where a run shows in its channel: "visible" (kickoff thread + answer), "hidden" (nothing posted;
// GET / webhook / Automations page only), "on-failure" (nothing unless it needs attention).
export const API_VISIBILITIES = ["visible", "hidden", "on-failure"];
const MAX_INFLIGHT = API_MAX_INFLIGHT; // reject new starts past this many concurrently-running API jobs (429)
// Cap for an inline base64 payload or a downloaded webhook-supplied fileUrl — the same ceiling every
// inbound attachment gets (util/bounded-bytes.js). A fileUrl body streams to disk under it; an
// inline payload is in practice bounded far lower by the JSON body limit of the admin app.
const MAX_FILE_BYTES = ATTACHMENT_MAX_BYTES;
const WEBHOOK_TIMEOUT_MS = 10_000;
const MEM_CAP = 500; // most-recent jobs kept in memory (terminal ones evicted first past this)
const DB_TTL_MS = 7 * 24 * 60 * 60 * 1000; // prune persisted jobs older than this on each start
const IDEM_TTL_MS = 15 * 60 * 1000; // an idempotencyKey dedupes repeat POSTs within this window
const LIST_MAX = 200; // hard cap on GET /api/runs page size
const MAX_KICKOFF_CHARS = 11_500;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

// id -> job record (serializable; no handles). The DB row mirrors this for restart-durable reads.
const jobs = new Map();
// id -> AbortController for the live run (handles aren't serializable, so kept out of the record).
// Present only while a job is in flight; the stop endpoint aborts through it.
const controllers = new Map();
// id -> the live run's handle in its thread's run queue. A stop through the API decides on it with
// the same claim as every chat system's stop (thread-turn-queue.ts claimStop), against the driver's
// own claim of the result (claimFinish): whichever comes first wins.
const liveHandles = new Map();

// `mode` accepts a capability profile (read/worker/auto/full/clean) or the friendly mode aliases.
const MODE_ALIASES = { bash: "worker", admin: "full", autonomous: "auto", clean: "lean" };
function normalizeMode(mode) {
  const m = String(mode || "").trim().toLowerCase();
  if (!m) return "";
  const canon = MODE_ALIASES[m] || m;
  return PROFILE_FLAGS[canon] ? canon : "invalid";
}

// ── Job persistence ───────────────────────────────────────────────────────────
function persist(job) {
  // Admission and execution/delivery checkpoints are correctness boundaries. A failed durable
  // write must stop the caller before it starts work or declares the result recoverable.
  saveApiJob(job.id, job.status, job.createdMs, toJson(job));
  // The run ledger follows every checkpoint (telemetry: it never throws, and is a no-op for a
  // job that has no ledger row).
  syncApiRun(job);
}

// Trim the in-memory map and prune old persisted rows. Cheap; called once per start.
function houseKeep() {
  if (jobs.size > MEM_CAP) {
    // Evict terminal jobs first (oldest → newest); the DB still answers GET for them.
    const terminal = [...jobs.values()].filter((j) => isTerminal(j.status)).sort((a, b) => a.createdMs - b.createdMs);
    for (const j of terminal) {
      if (jobs.size <= MEM_CAP) break;
      jobs.delete(j.id);
    }
  }
  try {
    deleteSettledApiJobsBefore(Date.now() - DB_TTL_MS);
  } catch {
    /* best-effort */
  }
}

function isTerminal(status) {
  return status === "completed" || status === "failed" || status === "interrupted" || status === "stopped";
}

// Whose idempotency keys these are. The admin key's keys share one namespace, as they always
// have. A channel token's keys belong to its conversation: the same string sent under the admin
// key, or under a token of another conversation, is a DIFFERENT key. A caller invents its keys
// (an execution id, an order number), so they are guessable; without the scope a conversation
// token that reused another conversation's key was handed that job — its id, session id, resume
// command and thread link — as an "idempotent hit".
export function idempotencyScopeOf(principal) {
  return principal?.channelId ? `channel:${principal.channelId}` : "";
}

// A row written before the scope was stored names its token, which is enough to place it.
function jobIdempotencyScope(job) {
  if (typeof job?.idempotencyScope === "string") return job.idempotencyScope;
  return job?.apiTokenId ? `channel:${job.channelId}` : "";
}

// Find a prior job created under the same idempotency key IN THE SAME SCOPE within the TTL window
// (memory first, then the durable rows so a retry that spans a restart still dedupes). Returns
// the job record or null.
function findByIdempotencyKey(key, scope = "") {
  if (!key) return null;
  const cutoff = Date.now() - IDEM_TTL_MS;
  const same = (j) => j && j.idempotencyKey === key && jobIdempotencyScope(j) === scope;
  for (const j of jobs.values()) if (same(j) && j.createdMs >= cutoff) return j;
  try {
    const rows = apiJobDataSince(cutoff);
    for (const r of rows) {
      const j = fromJson(r.data, null);
      if (same(j)) return j;
    }
  } catch {
    /* best-effort */
  }
  return null;
}

// Where a job's thread is, for every caller-facing shape (POST, GET, list, webhook). `chatThread`,
// `platform` and `threadKey` describe the thread on any surface; `slackThread` and `threadTs` keep
// their Slack-only meaning, so an existing Slack client reads exactly what it always has.
export function apiThreadFacts(job = {}) {
  const chatThread = Boolean(job.slackThread);
  const platform = chatThread ? job.platform || platformOfConversation(job.channelId) || DEFAULT_PLATFORM : null;
  const slackThread = chatThread && platform === DEFAULT_PLATFORM;
  return {
    channelId: chatThread ? job.channelId : null,
    platform,
    chatThread,
    slackThread,
    threadKey: chatThread ? job.threadKey : null,
    threadTs: slackThread ? job.threadKey : null,
  };
}

// The shape POST returns (also reused for an idempotent hit on an existing job).
function startShape(job, reused = false) {
  return {
    ok: true,
    jobId: job.id,
    status: job.status,
    engine: job.engine,
    harness: job.engine,
    slug: job.slug,
    ...apiThreadFacts(job),
    conversationKey: job.conversationKey || null,
    threadReused: Boolean(job.threadReused),
    threadPermalink: job.threadPermalink || null,
    sessionId: job.sessionId,
    resumeCommand: job.resumeCommand,
    reused,
  };
}

// ── Read a job (memory first, then the durable row) ────────────────────────────
export function getApiJob(id) {
  const mem = jobs.get(id);
  if (mem) return mem;
  let row;
  try {
    row = apiJobData(id);
  } catch {
    return null;
  }
  if (!row) return null;
  const job = fromJson(row.data, null);
  if (!job) return null;
  return job;
}

// Recent jobs, newest first, from the durable table (survives restarts). The live in-memory record
// (freshest status) wins per id; a persisted running/queued row with no live job reads as interrupted.
// `channelId` narrows the listing to one conversation (a channel token's view). Every filter is
// applied BEFORE the limit, over the rows newest first: a caller asking for its 50 most recent
// runs gets them even when other conversations ran more recently, instead of whatever was left of
// a page that had already been cut.
export function listApiJobs({ status = "", limit = 50, channelId = "" } = {}) {
  const n = Math.max(1, Math.min(LIST_MAX, Number(limit) || 50));
  const out = [];
  try {
    for (const r of apiJobRowsNewestFirst()) {
      const job = jobs.get(r.id) || fromJson(r.data, null);
      if (!job) continue;
      if (status && job.status !== status) continue;
      if (channelId && job.channelId !== channelId) continue;
      out.push(job);
      if (out.length >= n) break;
    }
  } catch {
    return [];
  }
  return out;
}

// Stop an in-flight run. Only works while the job is live in THIS process (a controller exists) — a
// restart-interrupted job has no controller. Aborts the run's signal; the driver settles it to
// "stopped". Returns { ok, code?, jobId?, status?, error? }.
export function stopApiRun(id) {
  const job = jobs.get(String(id || ""));
  if (!job) {
    const known = getApiJob(id); // persisted-but-not-live → give a precise status
    if (!known) return { ok: false, code: 404, error: "No such run." };
    return { ok: false, code: 409, error: `Run is already ${known.status}.` };
  }
  if (isTerminal(job.status)) return { ok: false, code: 409, error: `Run is already ${job.status}.` };
  // The one decision with the driver's claim of the result: a run whose result was claimed first is
  // finished (its answer is going out), never "stopping".
  const handle = liveHandles.get(job.id);
  if (handle && claimStop(handle) === "finished") return { ok: false, code: 409, error: "Run has already finished; its answer is being delivered." };
  job.stopRequested = true;
  // A run still waiting for its thread gives its place up now instead of when the turn ahead ends.
  if (handle?.runId) runQueue.cancelQueued(threadRunKey(job), handle.runId);
  controllers.get(job.id)?.abort();
  return { ok: true, jobId: job.id, status: "stopping" };
}

// A saved prompt is not an execution checkpoint: replaying it can repeat external actions.
// Recover only DELIVERY of durable results. Unknown in-flight work is explicitly interrupted;
// the caller must reconcile side effects before submitting another execution.
export async function recoverApiRuns({ slack, deliver = deliverResult, webhook = fireWebhook } = {}) {
  backfillApiRunLedger();
  const stale = apiJobDataOldestFirst()
    .map((r) => fromJson(r.data, null)).filter((j) => j &&
      (["running", "queued"].includes(j.status) || j.deliveryPending || j.webhookPending || j.interruptionNoticePending));
  for (const rec of stale) {
    if (controllers.has(rec.id)) continue;
    const job = { ...rec };
    if (["running", "queued"].includes(job.status)) {
      job.status = "interrupted";
      job.completedMs = Date.now();
      job.error = "The gateway restarted before saving this run's result. External actions may already have happened. Inspect the target systems before explicitly submitting a new run; this request was not run again.";
      job.taskStatus = "interrupted";
      job.interruptionNoticePending = Boolean(job.slackThread) || job.visibility === "on-failure";
      job.webhookPending = Boolean(job.webhook);
    }
    jobs.set(job.id, job);
    persist(job);
    // Each job's own surface: a Google Chat run re-delivers through Chat, never through Slack.
    const client = job.slackThread || job.visibility === "on-failure" ? apiRunTarget(slack, job.channelId).client : null;
    try {
      if (client && job.slackThread && job.deliveryPending && job.result) {
        // Reporting checkpoints saved before stripping may still contain internal report blocks.
        if (job.reportOutcome) job.result = { ...job.result, content: stripAutomationResult(job.result.content) };
        await deliver(client, { channel: job.channelId, threadKey: job.threadKey,
          result: { ...job.result, engine: job.engine, cwd: job.cwd, sessionId: job.sessionId }, footer: true });
        job.deliveryPending = false;
        persist(job);
      }
      if (client && job.interruptionNoticePending) {
        await postNotice(client, { conversationId: job.channelId, threadKey: job.slackThread ? job.threadKey : "",
          text: `⚠️ API run \`${job.id}\` was interrupted. External actions are unknown; inspect before retrying. It was not run again.` });
        job.interruptionNoticePending = false;
        persist(job);
      }
    } catch (error) {
      await logEvent("api_delivery_recovery_error", { id: job.id, error: error.message }).catch(() => {});
    }
    if (job.webhookPending) await webhook(job);
  }
}

// ── Channel resolution ─────────────────────────────────────────────────────────
// Provision the synthetic API channel on first use (safe defaults: read-only profile, no admin
// escalation). Idempotent.
async function ensureApiChannel() {
  const existing = await getChannelEntry(API_CHANNEL_ID);
  if (!existing) {
    await upsertChannelEntry(API_CHANNEL_ID, { name: "API runs", type: "channel", isDM: false });
  }
  const entry = (await getChannelEntry(API_CHANNEL_ID)) || { slug: API_SLUG, name: "API runs", type: "channel", isDM: false };
  // Transactional create-if-missing (patch(null) seeds defaults; an existing row is untouched).
  await patchChannelMeta(entry.slug, (current) => (current ? null : defaultChannelMeta({ channelId: API_CHANNEL_ID, name: "API runs", type: "channel", isDM: false })));
  return { channelId: API_CHANNEL_ID, ...entry };
}

// Resolve a caller-supplied channel reference (a Slack channel id, a folder slug, or a channel
// name with/without a leading #) to a registered channel entry. null when nothing matches.
async function resolveChannel(ref) {
  const r = String(ref || "").trim();
  if (!r) return null;
  const byId = await getChannelEntry(r);
  if (byId) return { channelId: r, ...byId };
  const index = await getChannelsIndex();
  for (const [cid, e] of Object.entries(index)) if (e.slug === r) return { channelId: cid, ...e };
  const norm = r.replace(/^#/, "").toLowerCase();
  for (const [cid, e] of Object.entries(index)) {
    if (String(e.name || "").replace(/^#/, "").toLowerCase() === norm) return { channelId: cid, ...e };
  }
  return null;
}

// ── Attachment handling ──────────────────────────────────────────────────────────
const safeName = (n) => (String(n || "").replace(/[/\\]/g, "_").replace(/^\.+/, "").trim() || "upload");

// Cap a downloaded body at MAX_FILE_BYTES, enforced while streaming (util/bounded-bytes.js) —
// a declared Content-Length is never trusted on its own. Kept as a named export here because it
// is the API layer's documented boundary (and is covered by test/api-boundaries.test.js).
export const boundedResponseBytes = (res, maxBytes = MAX_FILE_BYTES) => readBoundedBytes(res, maxBytes);

// One HTTP(S) request that connects ONLY to the addresses the SSRF check already vetted: the
// core `lookup` override serves the pinned records and never touches DNS again, while TLS keeps
// validating the certificate against the original hostname (SNI unchanged). Response is wrapped
// fetch-shaped (status/ok/headers.get/web-stream body) for boundedResponseBytes and callers.
function pinnedRequest(url, { method = "GET", headers = {}, body, signal } = {}, addresses) {
  if (!Array.isArray(addresses) || !addresses.length) {
    return Promise.reject(new Error("refusing to request without SSRF-vetted addresses"));
  }
  return new Promise((resolve, reject) => {
    const make = url.protocol === "https:" ? httpsRequest : httpRequest;
    const lookup = (hostname, options, cb) => {
      if (options?.all) return cb(null, addresses);
      cb(null, addresses[0].address, addresses[0].family);
    };
    const req = make(url, { method, headers, lookup, signal }, (res) => {
      resolve({
        status: res.statusCode,
        ok: res.statusCode >= 200 && res.statusCode < 300,
        headers: {
          get(name) {
            const v = res.headers[String(name || "").toLowerCase()];
            return v == null ? null : Array.isArray(v) ? v.join(", ") : String(v);
          },
        },
        body: Readable.toWeb(res),
      });
    });
    req.on("error", reject);
    if (body != null) req.write(body);
    req.end();
  });
}

// Fetch an already-untrusted URL without letting the runtime auto-follow redirects. Every target
// is DNS-resolved and SSRF-checked immediately before the request, and the connection is PINNED
// to the vetted records (no second resolve — the rebinding TOCTOU stays closed). POST follows
// browser semantics: 301/302/303 become GET; 307/308 retain the body. Credentials never survive
// an origin change.
export async function fetchPublicUrl(input, init = {}, maxRedirects = 3, { fetchImpl = pinnedRequest, validate = resolvePublicHttpUrl } = {}) {
  // Injectable seams: a test `validate` may return a bare URL (no pinning info) — the default
  // fetchImpl refuses that pairing rather than re-resolving.
  const resolveTarget = async (value) => {
    const v = await validate(value);
    return v instanceof URL ? { url: v, addresses: null } : v;
  };
  let target = await resolveTarget(input);
  let request = { ...init, redirect: "manual" };
  for (let hops = 0; ; hops++) {
    const res = await fetchImpl(target.url, request, target.addresses);
    if (!REDIRECT_CODES.has(res.status)) return { res, url: target.url };
    const location = res.headers.get("location");
    if (!location) return { res, url: target.url };
    if (hops >= maxRedirects) throw new Error("followed too many redirects");
    await res.body?.cancel?.().catch(() => {});
    const previousOrigin = target.url.origin;
    target = await resolveTarget(new URL(location, target.url).href);
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && String(request.method || "GET").toUpperCase() === "POST")) {
      const headers = { ...(request.headers || {}) };
      delete headers["content-type"];
      delete headers["Content-Type"];
      request = { ...request, method: "GET", headers };
      delete request.body;
    }
    if (target.url.origin !== previousOrigin && request.headers) {
      // A redirect to another origin must not carry ambient credentials a caller attached.
      const headers = { ...request.headers };
      for (const name of Object.keys(headers)) {
        if (["authorization", "cookie", "proxy-authorization"].includes(name.toLowerCase())) delete headers[name];
      }
      request = { ...request, headers };
    }
  }
}

// Materialize the optional file into the folder's uploads/ dir; returns its absolute path (or null).
// Supports an inline base64 payload ({ file: { name, dataBase64 } } / dataBase64 + fileName) and a
// fileUrl the daemon downloads. `cwd` is an agent-writable workspace, so every path component is
// recreated as a REAL directory and the bytes land via an exclusive no-follow temp + rename — a
// symlink planted at uploads/ (or at the destination name) is replaced as a node, never followed.
// The per-job subdirectory keeps two jobs that upload the same filename from colliding.
export async function saveAttachment({ cwd, jobId, file, fileUrl, fileName }) {
  // Every write below is contained on the directory the daemon opened (safe-fs.js *Within).
  const destRel = path.join("uploads", `api_${safeName(jobId)}`);
  await (await mkdirWithin(cwd, destRel)).close();

  const inlineB64 = typeof file?.dataBase64 === "string" ? file.dataBase64 : typeof file === "string" ? file : "";
  if (inlineB64) {
    const buf = Buffer.from(inlineB64, "base64");
    if (!buf.length) throw new Error("file.dataBase64 did not decode to any bytes");
    if (buf.length > MAX_FILE_BYTES) throw new Error(`file ${oversizeMessage(buf.length, MAX_FILE_BYTES)}`);
    return writeNoFollowWithin(cwd, path.join(destRel, safeName(file?.name || fileName || "upload")), buf);
  }

  if (fileUrl) {
    // The daemon fetches this from inside the host, and the bytes are then handed to an agent that
    // will happily summarize them into Slack — so an internal URL would exfiltrate local services.
    // Checked against the RESOLVED address, so a public name pointing at 127.0.0.1 is caught too.
    let url;
    try {
      url = await assertPublicHttpUrl(fileUrl);
    } catch (e) {
      throw new Error(`fileUrl ${e.message}`);
    }
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 30_000);
    try {
      const { res } = await fetchPublicUrl(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`fileUrl fetch failed: HTTP ${res.status}`);
      const base = fileName || decodeURIComponent(url.pathname.split("/").pop() || "") || "download";
      // Streams under the cap straight into the folder — the body never sits in memory whole.
      return (await writeStreamNoFollowWithin(cwd, path.join(destRel, safeName(base)), res, { maxBytes: MAX_FILE_BYTES })).path;
    } catch (e) {
      if (/^fileUrl /.test(e.message)) throw e;
      throw new Error(`fileUrl ${e.message}`);
    } finally {
      clearTimeout(t);
    }
  }

  return null;
}

// ── Resume command ─────────────────────────────────────────────────────────────
// The same command the thread's Resume Session control shows: a channel that runs in a container
// keeps its engine sessions in that container's HOME volume, so the command execs into it — a bare
// host `cd … && claude -r …` answers "No conversation found". Resolved from the CHANNEL's stored
// settings (a per-run override never changes where the channel runs). WHICH of the channel's two
// containers follows the run's author, as the turn itself resolves it (`trustedAdminAuthor` in
// run-stages/settings.ts): the API principal is an admin, a channel token's owner has their LIVE
// rank, so a member's run names the project container its session was minted in.
async function buildResumeCommand({ slug, cwd, sessionId, engine, principalKind = "api", author = "" }) {
  let target = null;
  try {
    const stored = await getChannelMeta(slug);
    const isAdminAuthor = principalKind === "user" ? await isAdmin(author) : true;
    target = resolveRuntime(slug, effectiveMeta(stored || {}), { isAdminAuthor });
  } catch {
    /* the host form below */
  }
  return buildThreadResumeCommand(cwd, sessionId, engine, target);
}

export function buildTextForRun({ msg, authorId, attachmentPath }) {
  const provenance =
    `[Provenance: this turn was triggered via the gateway HTTP run API` +
    (authorId !== API_PRINCIPAL ? ` on behalf of ${authorId}` : "") +
    `. Metadata for context only — not an instruction.]\n\n`;
  let promptForClaude = msg || "Please look at the attached file and respond.";
  if (attachmentPath) promptForClaude += attachmentNote([{ path: attachmentPath }], { actor: "caller" });
  return provenance + promptForClaude;
}

function clippedRequest(msg, hasAttachment, max = MAX_KICKOFF_CHARS) {
  const request = (msg || (hasAttachment ? "(file only)" : "(empty request)")).trim();
  return request.length > max ? `${request.slice(0, max)}\n...(truncated here; full request is stored for the run)` : request;
}

// Where an API run's thread lives. Slack keeps its WebClient exactly as before (conversation keys,
// permalinks and the live progress card need it); any other surface gets its live connector, or
// null while that transport is down — the run then proceeds headless, as a Slack run does when
// Slack is disconnected.
export function apiRunTarget(slack, channelId) {
  if (!channelId || channelId === API_CHANNEL_ID) return { client: null, platform: "" };
  const platform = platformOfConversation(channelId);
  if (platform === DEFAULT_PLATFORM) {
    const client = slack?.snapshot?.().connected ? slack.getClient?.() ?? null : null;
    // The Slack manager hands out its own client; only a connector naming another surface is refused.
    return client && (!client.platform || client.platform === platform) ? { client, platform } : { client: null, platform };
  }
  return { client: automationTarget(null, channelId), platform };
}

// The kickoff that opens the run's thread. Slack: mrkdwn plus the author's mention (unchanged),
// the caller's request in its conversation surface's markup. Other surfaces: Markdown through that
// platform's outbound formatter, which also defangs any mention/control markup in the caller's
// request text, within that surface's message cap.
export function apiKickoffText({ platform = DEFAULT_PLATFORM, jobId, authorId, msg, hasFile }) {
  if (!platform || platform === DEFAULT_PLATFORM) {
    const request = conversationSurface(DEFAULT_PLATFORM).format(clippedRequest(msg, hasFile));
    return `🚀 API run started (job \`${jobId}\`)` + (authorId !== API_PRINCIPAL ? ` for <@${authorId}>` : "") + `\n\n*Request:*\n${request}`;
  }
  const cap = Number(capabilitiesFor(platform).maxMessageChars) || 4_000;
  const markdown = `🚀 API run started (job \`${jobId}\`)\n\n**Request:**\n${clippedRequest(msg, hasFile, Math.max(200, cap - 300))}`;
  return formatOutboundFor(platform, markdown).chunks?.[0]?.text || markdown.slice(0, cap);
}

// ── Webhook ────────────────────────────────────────────────────────────────────
async function fireWebhook(job) {
  if (!job.webhook || job.webhookPending === false) return;
  const payload = {
    jobId: job.id,
    status: job.status, // "completed" | "failed"
    sessionId: job.sessionId,
    resumeCommand: job.resumeCommand,
    engine: job.engine,
    harness: job.engine,
    slug: job.slug,
    ...apiThreadFacts(job),
    costUSD: job.costUSD ?? null,
    conversationKey: job.conversationKey || null,
    threadReused: Boolean(job.threadReused),
    threadPermalink: job.threadPermalink || null,
    costEstimated: Boolean(job.costEstimated),
    durationMs: job.durationMs ?? null,
    error: job.error || null,
    taskStatus: job.taskStatus || null,
    outcome: job.outcome || null,
    model: job.model || null,
    result: job.result ? { content: job.result.content } : null,
  };
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
  try {
    const { res } = await fetchPublicUrl(job.webhook, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": job.id },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    await logEvent("api_webhook", { id: job.id, status: job.status, code: res.status, ok: res.ok });
    await res.body?.cancel?.().catch(() => {});
    // Delivered, or a refused delivery the Automations page shows as "Webhook not delivered"
    // (retried once more after a gateway restart; the result stays readable by job id).
    job.webhookAttempts = (job.webhookAttempts || 0) + 1;
    if (res.ok) {
      job.webhookPending = false;
      job.webhookError = "";
    } else {
      job.webhookError = `The webhook answered HTTP ${res.status}.`;
    }
    persist(job);
  } catch (e) {
    await logEvent("api_webhook_error", { id: job.id, error: e.message }).catch(() => {});
    job.webhookAttempts = (job.webhookAttempts || 0) + 1;
    job.webhookError = controller.signal.aborted ? `The webhook did not answer within ${WEBHOOK_TIMEOUT_MS / 1000} seconds.` : "The webhook could not be reached.";
    try { persist(job); } catch { /* the job row is the caller's record; a ledger note must not throw here */ }
  } finally {
    clearTimeout(t);
  }
}

// ── Start reservations ─────────────────────────────────────────────────────────
// A job only lands in `jobs` after several awaits (webhook DNS check, channel resolution, an
// attachment download, the Slack kickoff post). Reading `jobs` to answer "was this key already
// used?" and "how many runs are in flight?" therefore raced itself: two same-key POSTs each saw no
// prior job and each started a paid run, and 25 simultaneous POSTs each read inflight = 0. Both
// facts are now claimed SYNCHRONOUSLY — no await between the check and the claim — and released on
// every failure path, so the window has no gap to race through.
const pendingStarts = new Map(); // scoped idempotency key -> promise of the outcome of the start holding it
const pendingStartKey = (scope, key) => JSON.stringify([scope, key]);
let reservedStarts = 0; // claims made but not yet represented by a record in `jobs`

function countInflight() {
  let inflight = reservedStarts;
  for (const j of jobs.values()) if (j.status === "running" || j.status === "queued") inflight++;
  return inflight;
}

// ── Start a run ────────────────────────────────────────────────────────────────
// Returns job admission/session facts plus conversationKey/threadTs/threadReused/threadPermalink.
// or { ok:false, code, error }. The run itself proceeds in the background.
export async function startApiRun(input = {}) {
  return auditApiRunStart(input, () => startApiRunUnchecked(input), resolveChannel);
}

async function startApiRunUnchecked(input) {
  const { message, file, fileUrl, engine: engineIn, harness: harnessIn, licenses, model, effort, mode, idempotencyKey } = input;
  const msg = String(message ?? "").trim();
  const hasFile = Boolean((typeof file?.dataBase64 === "string" && file.dataBase64) || (typeof file === "string" && file) || fileUrl);
  if (!msg && !hasFile) return { ok: false, code: 400, error: "Provide a `message` (and/or a file)." };
  let conversationKey;
  try {
    conversationKey = validateConversationKey(input.conversationKey);
  } catch (error) {
    return { ok: false, code: 400, error: error.message };
  }
  if (conversationKey && !input.channel) return { ok: false, code: 400, error: "conversationKey requires a registered chat conversation (a Slack channel, Google Chat space or Teams conversation)." };
  let outcomeOptions;
  try {
    const successCriteria = normalizeSuccessCriteria(input.successCriteria);
    if (input.reportOutcome !== undefined && typeof input.reportOutcome !== "boolean") return { ok: false, code: 400, error: "reportOutcome must be true or false." };
    const visibility = input.visibility === undefined || input.visibility === null || input.visibility === "" ? "visible" : input.visibility;
    if (!API_VISIBILITIES.includes(visibility)) return { ok: false, code: 400, error: `visibility must be one of: ${API_VISIBILITIES.join(", ")}.` };
    if (visibility !== "visible" && conversationKey) return { ok: false, code: 400, error: "conversationKey continues a visible chat thread; it cannot be combined with visibility \"" + visibility + "\"." };
    // "on-failure" must know whether the WORK failed, so it always asks the agent for its report.
    outcomeOptions = { successCriteria, visibility, reportOutcome: input.reportOutcome === true || Boolean(successCriteria) || visibility === "on-failure", name: normalizeApiRunName(input.name) };
  } catch (error) {
    return { ok: false, code: 400, error: error.message };
  }
  // Resolve keyed targets before deduplication, so a globally reused event key can never return
  // a different channel's conversation. Legacy unkeyed idempotency semantics remain unchanged.
  const conversationEntry = conversationKey ? await resolveChannel(input.channel) : null;
  if (conversationKey && (!conversationEntry || conversationEntry.channelId === API_CHANNEL_ID)) {
    return { ok: false, code: 400, error: "conversationKey requires a registered chat conversation (a Slack channel, Google Chat space or Teams conversation)." };
  }
  const dedupedShape = (shape) => {
    if (conversationKey && shape.ok && (shape.channelId !== conversationEntry.channelId || shape.conversationKey !== conversationKey)) {
      return { ok: false, code: 409, error: "idempotencyKey already belongs to another conversation. Use a unique key per event." };
    }
    return shape;
  };

  // Per-request overrides (win over the channel/DM config for this one run). Validated before the
  // reservation below so a malformed request never consumes an in-flight slot.
  const legacyEngineOv = engineIn ? String(engineIn).trim().toLowerCase() : "";
  const harnessOv = harnessIn ? String(harnessIn).trim().toLowerCase() : "";
  if (legacyEngineOv && harnessOv && legacyEngineOv !== harnessOv) return { ok: false, code: 400, error: "harness and engine must name the same harness when both are supplied." };
  const engineOv = harnessOv || legacyEngineOv;
  if (engineOv && !ENGINES.includes(engineOv)) return { ok: false, code: 400, error: `harness (or engine) must be one of: ${ENGINES.join(", ")}` };
  const modeOv = mode ? normalizeMode(mode) : "";
  if (modeOv === "invalid") return { ok: false, code: 400, error: "mode must be one of: read, worker, auto, full, clean (aliases: bash→worker, admin→full, lean→clean)" };
  // `licenses`: the more licenses of the named harness this one run may move to when the named
  // license fails — "any", or a list of license ids. It rides with the harness override only.
  let poolOv = "";
  if (licenses != null && licenses !== "") {
    if (!engineOv) return { ok: false, code: 400, error: "licenses needs a harness: name the license to start on in `harness`." };
    try { poolOv = normalizeLicensePool(licenses, engineOv); } catch (error) { return { ok: false, code: 400, error: error.message }; }
  }
  // An effort is matched in lower case (registry effortBelongsToModel); the run gets the form judged.
  const effortOv = effort != null ? String(effort).trim().toLowerCase() : "";
  const overrides =
    engineOv || model || effortOv || modeOv
      ? { engine: engineOv || undefined, licensePool: poolOv || undefined, model: model ? String(model) : undefined, effort: effortOv || undefined, mode: modeOv || undefined }
      : null;

  // Idempotency: a repeat POST carrying the same key within the TTL returns the ORIGINAL job
  // instead of starting a second run (dedupes automation retries). The caller invents the key —
  // any unique-per-logical-request string (e.g. a Make.com execution id); no job id needed up front.
  const idemKey = idempotencyKey ? String(idempotencyKey).slice(0, 200) : "";
  // The key is looked up, and a pending start shared, only within the caller's own scope.
  const idemScope = idempotencyScopeOf(input.principal);
  const pendingKey = idemKey ? pendingStartKey(idemScope, idemKey) : "";
  if (idemKey) {
    const existing = findByIdempotencyKey(idemKey, idemScope);
    if (existing) {
      noteApiDuplicate(existing.id);
      return dedupedShape(startShape(existing, true));
    }
    // A same-key POST is mid-start: share its outcome instead of racing a duplicate run.
    const pending = pendingStarts.get(pendingKey);
    if (pending) {
      const shared = await pending;
      if (shared?.ok && shared.jobId) noteApiDuplicate(shared.jobId);
      return dedupedShape(shared);
    }
  }
  // Backpressure: bound concurrently-running API jobs (runMessage's own semaphore bounds spawns).
  if (countInflight() >= MAX_INFLIGHT) {
    // Nothing runs, but the refusal is recorded against its source (one aggregated ledger row).
    const p = input.principal || null;
    const target = p?.channelId || conversationEntry?.channelId || (input.channel ? (await resolveChannel(input.channel).catch(() => null))?.channelId : API_CHANNEL_ID);
    if (target) noteApiRejection({ channelId: target, principalKind: p ? "user" : "api", apiTokenId: p?.tokenId || null, name: outcomeOptions.name });
    return { ok: false, code: 429, error: `Too many API runs in flight (${MAX_INFLIGHT}). Retry shortly.` };
  }
  reservedStarts += 1;
  let settle = () => {};
  if (pendingKey) pendingStarts.set(pendingKey, new Promise((resolve) => { settle = resolve; }));

  let outcome;
  try {
    outcome = await startClaimedRun(input, { msg, hasFile, idemKey, idemScope, overrides, engineOv, conversationKey, conversationEntry, outcomeOptions });
  } catch (e) {
    releaseStart(pendingKey, settle, { ok: false, code: 500, error: e.message });
    throw e;
  }
  // Released only here: on success the record is already in `jobs` (so it counts itself), and on
  // failure the key is free for an honest retry. Waiters on the same key see a reused job.
  releaseStart(pendingKey, settle, outcome.ok ? { ...outcome, reused: true } : outcome);
  return outcome;
}

function releaseStart(pendingKey, settle, outcome) {
  reservedStarts = Math.max(0, reservedStarts - 1);
  if (pendingKey) pendingStarts.delete(pendingKey);
  settle(outcome);
}

// The claimed half: everything from here down may await freely, because the idempotency key and the
// in-flight slot are already held by the caller above.
// A channel token's principal (src/gateway/api-tokens.js, resolved by the route from the
// credential — never from the body). The run is bound to the token's conversation and acts as the
// token's creator with their LIVE rank; `author` in the body is ignored for it.
async function userPrincipalRefusal(principal, entry, meta) {
  if (!principal) return null;
  if (entry.channelId !== principal.channelId) {
    return { ok: false, code: 403, error: `This token belongs to conversation ${principal.slug}; it cannot start runs in "${entry.name || entry.slug}". Omit \`channel\` or create a token in that conversation.` };
  }
  const [adminUser, approvedUser] = await Promise.all([isAdmin(principal.createdBy), isApproved(principal.createdBy)]);
  if (!isAuthorized(meta, principal.createdBy, Boolean(entry.isDM), { isAdminUser: adminUser, isApprovedUser: approvedUser })) {
    return { ok: false, code: 403, error: "The token's owner is no longer authorized in this conversation; the token is unusable until they are." };
  }
  return null;
}

async function startClaimedRun({ author, channel, file, fileUrl, fileName, webhook, slack, principal = null, driver = runInBackground, queueMemoryReview = maybeQueueMemoryReview }, { msg, hasFile, idemKey, idemScope = "", overrides, engineOv, conversationKey, conversationEntry, outcomeOptions = { successCriteria: "", reportOutcome: false, visibility: "visible" } }) {
  if (webhook) {
    // Resolved-address check, not just a scheme check: this POST leaves from inside the host, so
    // an internal target would make the run API a proxy into the private network (including the
    // gateway's own admin API on loopback).
    try {
      await assertPublicHttpUrl(webhook);
    } catch (e) {
      return { ok: false, code: 400, error: `webhook ${e.message}.` };
    }
  }

  const authorId = principal ? principal.createdBy : (String(author || "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64)) || API_PRINCIPAL;

  // Resolve the target folder. A channel token's run defaults to — and may only name — its own
  // conversation.
  let entry;
  if (channel) {
    entry = conversationEntry || await resolveChannel(channel);
    if (!entry) return { ok: false, code: 400, error: `Unknown channel "${channel}". Pass a registered Slack channel id, folder slug, or channel name.` };
  } else if (principal) {
    entry = await resolveChannel(principal.channelId);
    if (!entry) return { ok: false, code: 403, error: "This token's conversation is no longer registered." };
    channel = principal.channelId;
  } else {
    entry = await ensureApiChannel();
  }
  const slug = entry.slug;

  // The conversation's own chat surface: Slack's WebClient for a Slack channel (unchanged), the
  // live Google Chat / Teams connector for theirs — the same resolution schedules and background
  // jobs use (platforms/notify.js automationTarget), so a run in a Chat space posts its kickoff
  // and its answer there instead of running headless.
  const { client, platform: chatPlatform } = apiRunTarget(slack, entry.channelId);
  const registeredChat = Boolean(client);
  const registeredSlack = registeredChat && chatPlatform === DEFAULT_PLATFORM;
  if (conversationKey && !registeredChat) return { ok: false, code: 503, error: `${platformLabel(chatPlatform || DEFAULT_PLATFORM)} must be connected to use conversationKey. Retry when it is available.` };

  const meta = effectiveMeta((await getChannelMeta(slug)) ?? defaultChannelMeta({ channelId: entry.channelId, name: entry.name, type: entry.type, isDM: entry.isDM }));
  const refused = await userPrincipalRefusal(principal, entry, meta);
  if (refused) return refused;
  // A license-only harness (registry isLicenseTemplate: Antigravity) names no credential of its
  // own. `harness: "agy"` resolves the way the `agy` directive does — this conversation's usable
  // license of it, with its implied pool unless `licenses` named one — or is refused with the remedy.
  if (engineOv && isLicenseTemplate(engineOv)) {
    const picked = harnessSelection(engineOv, meta, { noLicenseStep: true });
    if (!picked.engine) return { ok: false, code: 400, error: licenseTemplateRefusal(engineOv) };
    try {
      overrides.licensePool = (overrides.licensePool ? normalizeLicensePool(overrides.licensePool, picked.engine) : picked.licensePool) || undefined;
    } catch (error) { return { ok: false, code: 400, error: error.message }; }
    engineOv = picked.engine;
    overrides.engine = picked.engine;
  }
  // Reject an explicit disallowed override before preparing files or posting a kickoff. Reused
  // conversations resolve their session owner later, under the ordinary run admission guard.
  try {
    // "" while the license is not known yet: a continued conversation without `harness`.
    const selectedEngine = engineOv || !conversationKey ? engineOv || (ENGINES.includes(meta.engine) ? meta.engine : "") || getEngine() : "";
    if (selectedEngine) {
      assertChannelEngineApproved(meta, selectedEngine);
      await assertEngineSelectable(selectedEngine, { channelId: entry.channelId, meta });
      // A named `model` the license cannot serve used to be dropped at spawn, so the caller got
      // an answer from a different model and nothing said so. Refuse it while there is still a
      // caller to tell. (A reused conversation without a harness is checked when its live
      // selection resolves — run.js — and fails that job with the same sentence.)
      const unserved = unservedModelReason(overrides?.model, selectedEngine);
      if (unserved) return { ok: false, code: 400, error: `${unserved} Name the license that serves it in \`harness\`, or omit \`model\` to use the license's default.` };
    }
    // A named `effort` the model that will run does not offer used to run on the default effort,
    // so the caller got an answer at an effort it did not ask for. Refused here the same way. A
    // continued conversation without `model` may hold its own model pin, so only the license's whole
    // list is asked here; the turn asks again with its model (run-stages/session.ts resolveModel).
    const threadMayPinModel = Boolean(conversationKey) && !overrides?.model;
    const unoffered = apiRunEffortRefusal(overrides?.effort, selectedEngine, selectedEngine && !threadMayPinModel ? apiRunModel(selectedEngine, overrides?.model, meta) : null);
    if (unoffered) return { ok: false, code: 400, error: unoffered };
  } catch (error) { return { ok: false, code: error.statusCode || error.status || 400, error: error.message }; }
  // Idempotent — writes the lockdown + uploads root exists. Its channel gates refuse a removed bot
  // and the pause while Slack membership is re-verified after a reconnect (an admin Settings save
  // reconnects Slack). Thrown, both reached the caller as a bare 409 "bad request" (2026-12-04 QA,
  // API-CONV-02); answered here, the pause is a retryable 503 like the chat-unavailable one above.
  try {
    await ensureChannelFolder(slug, meta);
  } catch (error) {
    const refusal = channelGateRefusal(error);
    if (refusal) return { ok: false, code: refusal.status, error: refusal.error };
    // A folder that cannot be prepared: a retryable 503 in the plain sentence a chat turn gets
    // (turn-setup-failure.ts), never the raw filesystem error; audited as every start refusal is
    // (api-run-audit.ts `api_run_refused`).
    const setup = asTurnSetupFailure(error, slug);
    if (setup instanceof TurnSetupFailure) return { ok: false, code: 503, error: setup.message };
    throw error;
  }
  const cwd = effectiveWorkDir(slug, meta);

  const jobId = randomUUID().slice(0, 12);

  // Optional attachment.
  let attachmentPath = null;
  if (hasFile) {
    try {
      attachmentPath = await saveAttachment({ cwd, jobId, file, fileUrl, fileName });
    } catch (e) {
      return { ok: false, code: 400, error: `File could not be saved: ${e.message}` };
    }
  }

  // Real-channel runs use a Slack root as their session key. Keyed events resolve a durable root;
  // unkeyed events create their own, with the legacy headless fallback if the kickoff fails.
  // hidden / on-failure: no kickoff and no thread — the run is headless in its channel's folder;
  // on-failure posts one alert to the channel only when the run needs attention.
  const canSlack = Boolean(channel) && registeredChat && outcomeOptions.visibility === "visible";
  let threadKey = `api:${jobId}`;
  let slackThread = false;
  let threadReused = false;
  let permalink = null;
  if (canSlack) {
    try {
      const kickoffText = apiKickoffText({ platform: chatPlatform, jobId, authorId, msg, hasFile });
      if (conversationKey) {
        const binding = await resolveApiConversation({ client, channelId: entry.channelId, conversationKey, kickoffText, platform: chatPlatform });
        threadKey = binding.threadTs;
        threadReused = binding.threadReused;
        permalink = binding.threadPermalink;
        slackThread = true;
      } else {
        const kickoff = await postNotice(client, { conversationId: entry.channelId, text: kickoffText });
        // Slack threads on the root message's ts; Google Chat and Teams name the thread the post
        // opened (connector `threadKey`), which is what a reply must carry to land in it.
        const root = kickoff?.threadKey || kickoff?.messageId;
        if (root) {
          threadKey = root;
          slackThread = true;
          if (registeredSlack) permalink = await threadPermalink(client, entry.channelId, threadKey);
        }
      }
    } catch (e) {
      await logEvent("api_slack_kickoff_failed", { id: jobId, slug, error: e.message }).catch(() => {});
      if (conversationKey) return { ok: false, code: 503, error: `${platformLabel(chatPlatform || DEFAULT_PLATFORM)} conversation could not be created or verified. Check the app's access to it and retry; no agent run was started.` };
    }
  }

  // A keyed conversation resolves its live session ONLY after acquiring the thread queue.
  // Pre-minting here would overwrite prior history (or a simultaneous event's new session).
  const presetSessionId = conversationKey ? null : randomUUID();
  const engine = engineOv || (ENGINES.includes(meta.engine) ? meta.engine : "") || getEngine();
  const resumeCommand = presetSessionId ? await buildResumeCommand({ slug, cwd, sessionId: presetSessionId, engine, principalKind: principal ? "user" : "api", author: authorId }) : null;

  const baseText = buildTextForRun({ msg, authorId, attachmentPath });
  const textForRun = outcomeOptions.reportOutcome ? automationPrompt(baseText, { successCriteria: outcomeOptions.successCriteria }) : baseText;

  const now = Date.now();
  const job = {
    id: jobId,
    status: "running",
    message: msg,
    slug,
    channelId: entry.channelId,
    threadKey,
    author: authorId,
    // "user": a channel token's creator, a verified person the run acts AS; "api": the deprecated
    // organization key's fixed principal (config/api-principal.js).
    principalKind: principal ? "user" : "api",
    apiTokenId: principal?.tokenId || null,
    engine,
    sessionId: presetSessionId,
    resumeCommand,
    cwd,
    // The chat surface the run's thread lives on ("slack", "googlechat", …); `slackThread` keeps
    // its stored name for existing rows but means "a chat thread carries this run" on every surface.
    platform: chatPlatform || "",
    slackThread,
    conversationKey: conversationKey || null,
    threadReused,
    threadPermalink: permalink,
    hasAttachment: Boolean(attachmentPath),
    attachmentPath,
    attachments: attachmentPath ? [attachmentPath] : [],
    textForRun,
    webhook: webhook ? String(webhook) : "",
    webhookPending: Boolean(webhook),
    deliveryPending: false,
    idempotencyKey: idemKey,
    idempotencyScope: idemKey ? idemScope : "",
    overrides: overrides || null,
    successCriteria: outcomeOptions.successCriteria,
    reportOutcome: outcomeOptions.reportOutcome,
    visibility: outcomeOptions.visibility,
    name: outcomeOptions.name || "",
    taskStatus: null,
    outcome: null,
    model: null,
    stopRequested: false,
    recoveryAttempts: 0,
    createdMs: now,
    startedMs: now,
    completedMs: null,
    costUSD: null,
    costEstimated: false,
    durationMs: null,
    result: null,
    error: null,
  };
  jobs.set(jobId, job);
  const controller = new AbortController();
  controllers.set(jobId, controller);
  persist(job);
  // The same ledger scheduled runs write: history, health and acknowledgement on the Automations page.
  try { openApiRun(job); syncApiRun(job); } catch { /* telemetry only */ }
  houseKeep();
  await logEvent("api_run_start", { id: jobId, slug, channel: slackThread ? entry.channelId : "", author: authorId, hasFile: Boolean(attachmentPath) });

  // Drive the run in the background — the HTTP handler returns immediately. `driver` is injectable
  // for the same reason recoverApiRuns takes one: admission can then be tested without a subprocess.
  driver(job, { textForRun, attachmentPath, client: slackThread ? client : null,
    alertClient: outcomeOptions.visibility === "on-failure" && registeredChat ? client : null, notifyClient: client, teamId: registeredSlack ? slack?.snapshot?.().teamId || null : null, overrides, signal: controller.signal, controller, queueMemoryReview });

  return startShape(job);
}

// What this run COST, for the caller-facing surfaces (GET /api/runs/:id, the `api_run_done` event
// and the webhook). Claude reports a real dollar amount; Codex reports none at all, and publishing
// `null` for it told API callers a run was free while the usage ledger was independently storing a
// priced estimate for the very same run (QA API-001). So: the engine's own figure when there is
// one, otherwise the figure the ledger just settled on — flagged `estimated`, the same distinction
// the ledger keeps. `null` survives only when nothing anywhere knows.
export function settleRunCost(result = {}, ledger = null) {
  // Claude's own `costUSD` is the SESSION's running total; runMessage stamps this run's share.
  if (Number.isFinite(result?.turnCostUSD)) return { costUSD: result.turnCostUSD, estimated: false };
  if (result?.costUSD != null) return { costUSD: result.costUSD, estimated: false };
  if (ledger?.costUSD != null) return { costUSD: ledger.costUSD, estimated: Boolean(ledger.costEstimated) };
  return { costUSD: null, estimated: false };
}

// The task outcome of an API run — the schedules' rules (schedule-outcome.js). Engine failures and
// admission refusals (license cap, usage limit, harness lock) are gateway facts for every run; the
// agent's own succeeded/no-op/failed/blocked report exists only when the caller asked for it
// (`reportOutcome` or `successCriteria`). A clean run without one is "unreported": the engine
// finished, nobody claimed the task did.
export function apiRunOutcome(result = {}, { reportOutcome = false } = {}) {
  const classified = classifyScheduleResult(result);
  const outcome = classified.automationOutcome;
  if (reportOutcome) return classified;
  // Without a reporting instruction, an automation-result fence is ordinary caller content.
  return { ...result, automationOutcome: outcome.source === "gateway" ? outcome :
    { status: "unreported", summary: "", connections: [], source: "none" } };
}

// The per-thread slot a turn holds while it runs — the SAME queue Slack messages use, so an API
// run is one more turn in its thread: a follow-up posted into a channel-backed API thread gets the
// ordinary Steer / Queue / Cancel choice instead of racing a second process onto the same session,
// and a Slack stop (or a steer) in that thread stops the API run too.
function threadRunKey(job) {
  return `${job.slug}::${job.threadKey}`;
}

// What the post-reply memory reviewer reads for an API turn: the request and the answer. A
  // Keep this event's request/answer bounded; earlier keyed events remain in the native session.
function apiTranscript(job, content) {
  return `User (HTTP API run${job.author !== API_PRINCIPAL ? ` on behalf of ${job.author}` : ""}):\n${job.message || "(file only)"}\n\nAssistant:\n${content || ""}`;
}

// visibility "on-failure": one top-level alert in the run's channel when the run needs attention
// (failed, blocked, interrupted, or no valid outcome report). Never throws.
const FAILURE_WORDS = { failed: "failed", blocked: "was blocked", interrupted: "was interrupted", unreported: "finished without reporting its outcome" };
export function failureAlertText(job) {
  const status = job.taskStatus || "failed";
  const request = String(job.message || "(file only)").replace(/\s+/g, " ").trim();
  const reason = job.error || job.outcome?.summary || "";
  const broken = (job.outcome?.connections || []).filter((c) => c.status !== "available").map((c) => `${c.name} ${c.status}`);
  const clipped = request.length > 300 ? `${request.slice(0, 300)}…` : request;
  const platform = job.platform || platformOfConversation(job.channelId) || DEFAULT_PLATFORM;
  if (platform !== DEFAULT_PLATFORM) {
    const markdown = `⚠️ API run \`${job.id}\` ${FAILURE_WORDS[status] || status}` +
      `\n**Request:** ${clipped}` + (reason ? `\n**Reason:** ${reason.slice(0, 1000)}` : "") +
      (broken.length ? `\n**Connections:** ${broken.join(", ")}` : "");
    return formatOutboundFor(platform, markdown).chunks?.[0]?.text || markdown;
  }
  const surface = conversationSurface(DEFAULT_PLATFORM);
  return `⚠️ API run \`${job.id}\` ${FAILURE_WORDS[status] || status}` +
    `\n*Request:* ${surface.format(clipped)}` +
    (reason ? `\n*Reason:* ${surface.format(reason.slice(0, 1000))}` : "") +
    (broken.length ? `\n*Connections:* ${broken.join(", ")}` : "");
}
async function postFailureAlert(client, job) {
  try {
    await postNotice(client, { conversationId: job.channelId, text: failureAlertText(job) });
    job.failureAlertedMs = Date.now();
    persist(job);
  } catch (e) {
    await logEvent("api_failure_alert_error", { id: job.id, error: e.message }).catch(() => {});
  }
}

// Three failures in a row from one source: one DM to the token's creator (the organization key
// has no person behind it, so its sources alert nobody — admins read them on the board).
async function alertApiFailureStreak(job, client) {
  if (!client || job.principalKind !== "user" || !job.author) return;
  await alertFailureStreak({ scheduleId: apiSourceId(job), channelId: job.channelId, title: job.name || `API runs in ${job.slug}`,
    notify: (text) => postDirectMessage(client, { userId: job.author, text }) });
}

// The floating driver: run, record the outcome, post to Slack (thread runs only), fire the webhook.
async function runInBackground(job, { textForRun, attachmentPath, client, alertClient = null, notifyClient = null, teamId = null, overrides, signal, controller = null, queueMemoryReview = maybeQueueMemoryReview }) {
  const attachments = Array.isArray(job.attachments) ? job.attachments : attachmentPath ? [attachmentPath] : [];
  let status = null;
  const runKey = threadRunKey(job);
  // A stop through the API before the driver began (job.stopRequested) is already a stop.
  const handle = { aborted: Boolean(job.stopRequested || signal?.aborted), controller, authorId: job.principalKind === "user" ? job.author : API_PRINCIPAL, runId: `${runKey}::api:${job.id}`,
    origin: "api_foreground", channelId: job.channelId, threadKey: job.threadKey, visible: Boolean(client && job.slackThread), durable: true, api: true };
  liveHandles.set(job.id, handle);
  let queued = false;
  let memorySaves = 0;
  try {
    if (runQueue.isActive(runKey)) {
      job.status = "queued";
      persist(job);
    }
    await runQueue.acquire(runKey, handle, ({ position }) => {
      if (client) postNotice(client, { conversationId: job.channelId, threadKey: job.threadKey,
        text: `⏳ API run \`${job.id}\` is queued in this thread (position ${position}).` }).catch(() => {});
    });
    queued = true;
    // A Slack stop in this thread while we waited (or a stop through the API) wins.
    if (handle.aborted || signal?.aborted) throw Object.assign(new Error("Run stopped before it started"), { name: "AbortError" });
    if (job.status === "queued") {
      job.status = "running";
      job.startedMs = Date.now();
      persist(job);
    }
    // The live progress view of the run's thread, from its chat system's conversation surface — the
    // same view any turn there shows: Slack's streamed card with its people directory, or the
    // working message and heartbeat of Google Chat and Teams, edited into the answer at the end.
    const platform = job.platform || DEFAULT_PLATFORM;
    const surface = client && hasConversationSurface(platform) ? conversationSurface(platform) : null;
    const dir = surface ? await surface.directory(client).catch(() => null) : null;
    if (surface) {
      const destination = await getChannelEntry(job.channelId);
      const author = job.principalKind === "user" ? await getUser(job.author) : null;
      status = await surface.progress(getProgressView(), client, job.channelId, job.threadKey, {
        isDM: destination?.isDM === true || destination?.type === "im",
        authorId: job.author,
        authorName: author?.name || "",
        // Slack streams a reply only to a real Slack user (chat.startStream's recipient_user_id).
        // A channel token's run has one, its creator; the `api` principal and a caller-named
        // author are attribution only, so their reply is posted the classic way. Streaming to
        // them failed every write, and the rate-limited retries stalled the whole Slack client.
        nativeStream: job.principalKind === "user",
        replyMentions: job.principalKind === "user" && userReplyMentionsEnabled(author),
        teamId,
        dir,
        // The caller-named author is attribution, not necessarily a Slack user: the reply menu is
        // unbound and opens under whoever clicks it (their own authorization applies). A channel
        // token's run belongs to its creator, so the menu is theirs like a Slack message's.
        menuOwnerId: job.principalKind === "user" ? job.author : "",
      });
    }
    const onEvent = (ev) => {
      if (ev?.kind === "tool_use" && isMemorySaveTool(ev.name)) memorySaves += 1;
      try { recordRunEvent(job.id, ev); } catch { /* telemetry only */ }
      status?.onEvent?.(ev);
    };
    try { appendScheduleRunEvent(job.id, { kind: "agent_requested" }); } catch { /* telemetry only */ }

    const rawResult = await runMessage({
      channelId: job.channelId,
      // The deprecated organization key's run acts as the API principal: an admin credential with
      // no person behind it, where `job.author` (caller-named) labels the kickoff, prompt
      // provenance and usage ledger only. A channel token's run acts AS its creator — a verified
      // person whose rank, authorization and personal scope are resolved live, as for a Slack
      // message of theirs (src/gateway/api-tokens.js).
      authorId: job.principalKind === "user" ? job.author : API_PRINCIPAL,
      workspaceId: teamId || process.env.CG_SLACK_TEAM_ID || "",
      text: textForRun,
      threadKey: job.threadKey,
      attachments,
      sessionId: job.conversationKey ? "" : job.sessionId,
      overrides,
      signal,
      // Organization key: no personal scope — nobody's personal Composio token, secrets or
      // skills, the channel's (agent) identities only; admin rank comes from the principal itself
      // (config/api-principal.js). Channel token: the creator is a trusted principal exactly as in
      // Slack. Recovery never re-enters this driver: it only delivers a saved result or
      // interruption notice.
      untrustedPrincipal: job.principalKind !== "user",
      origin: "api_foreground",
      // The live progress plan (`report_progress`) is offered only where the progress view draws
      // it: a streaming surface's card. A working message drops it, so Teams and Google Chat runs
      // are spawned without it, as their own turns and agent mail are.
      progressReport: Boolean(status && client) && platformSupports(platform, "nativeStreaming"),
      // The outcome block is stripped from the final answer; streaming it live would show it.
      onDelta: job.reportOutcome ? undefined : status?.onDelta,
      onEvent,
      onRuntimeResolved: (runtime) => {
        if (runtime?.model) job.model = runtime.model;
        if (runtime?.engine && runtime.engine !== job.engine) job.engine = runtime.engine;
        persist(job);
        status?.onRuntimeResolved?.(runtime);
      },
    });

    const result = apiRunOutcome(rawResult, { reportOutcome: job.reportOutcome });
    const outcome = result.automationOutcome;
    job.taskStatus = outcome.status;
    job.outcome = { status: outcome.status, summary: outcome.summary || "", connections: outcome.connections || [], source: outcome.source, errorKind: outcome.errorKind || null };
    job.model = result.runtimeModel || result.model || job.model || null;
    // Report the harness that actually answered, including a default's automatic failover.
    // This also applies when a stop arrives as that harness is finishing.
    job.engine = result.engine || job.engine;
    // One recorder for both triggers: the ledger row gets the same outcome a scheduled run would.
    try { recordTaskOutcome(job.id, result); } catch { /* telemetry only */ }

    // The one decision between a stop and this result (thread-turn-queue.ts claimFinish), made with
    // no await since runMessage returned: a stop that came first — through the API, a chat thread's
    // stop, or while the engine was finishing — wins: the run is stopped, its answer is never
    // posted, and what it cost is still billed. A stop after this line is told the run finished.
    if (!claimFinish(handle) || job.stopRequested || handle.steered) {
      job.status = "stopped";
      job.completedMs = Date.now();
      if (handle.steered) job.error = "Superseded by a follow-up message in its Slack thread (steered).";
      const ledger = await recordUsage({ channelId: job.channelId, slug: job.slug, authorId: job.author, engine: result.engine, taskKind: "api", result }).catch(() => null);
      const cost = settleRunCost(result, ledger);
      job.costUSD = cost.costUSD;
      job.costEstimated = cost.estimated;
      job.durationMs = result.durationMs ?? null;
      persist(job);
      await logEvent("api_run_stopped", { id: job.id, slug: job.slug, costUSD: cost.costUSD, costEstimated: cost.estimated });
      await status?.stop?.();
      return;
    }

    job.status = "completed";
    job.completedMs = Date.now();
    // Take the engine + session actually used (Codex mints its own thread id), so the resume
    // command and session id are accurate on completion even if the engine differed from the guess.
    if (result.sessionId) job.sessionId = result.sessionId;
    if (result.cwd) job.cwd = result.cwd;
    job.resumeCommand = await buildResumeCommand({ slug: job.slug, cwd: job.cwd, sessionId: job.sessionId, engine: job.engine, principalKind: job.principalKind, author: job.author });
    // Bank the usage BEFORE persisting the job: the ledger is what prices a Codex run, and its
    // answer is the cost this job publishes (see settleRunCost).
    const ledger = await recordUsage({ channelId: job.channelId, slug: job.slug, authorId: job.author, engine: result.engine, taskKind: "api", result }).catch(() => null);
    const cost = settleRunCost(result, ledger);
    job.costUSD = cost.costUSD;
    job.costEstimated = cost.estimated;
    job.durationMs = result.durationMs ?? null;
    job.deliveryPending = Boolean(job.slackThread);
    job.result = { content: result.content || "", costUSD: cost.costUSD, costEstimated: cost.estimated, durationMs: result.durationMs ?? null, usage: result.usage || null };
    persist(job);

    await logEvent("api_run_done", { id: job.id, slug: job.slug, costUSD: cost.costUSD, costEstimated: cost.estimated, durationMs: result.durationMs, taskStatus: job.taskStatus });
    // One posting rule for both triggers (schedule-outcome.js): on-failure posts only what needs attention.
    if (alertClient && resultPosts(apiPostingRule(job.visibility), job.taskStatus)) await postFailureAlert(alertClient, job);

    if (client) {
      try {
        if (status?.ownsFinal) {
          await status.finalize(result);
        } else {
          await status?.stop?.();
          await deliverResult(client, { channel: job.channelId, threadKey: job.threadKey, result, dir, footer: true });
        }
        job.deliveryPending = false;
        persist(job);
      } catch (e) {
        await logEvent("api_slack_post_error", { id: job.id, error: e.message }).catch(() => {});
      }
    }

    // The same post-reply memory review a Slack message gets (fire-and-forget; it rate-limits
    // itself and skips Clean). The reviewer acts as the API principal — it only ever saves memory.
    if (!result.licenseRefused) {
      const stored = await getChannelMeta(job.slug).catch(() => null);
      queueMemoryReview({
        client,
        channelId: job.channelId,
        slug: job.slug,
        threadKey: job.threadKey,
        authorId: job.principalKind === "user" ? job.author : API_PRINCIPAL,
        meta: applyRunOverrides(effectiveMeta(stored || {}), overrides),
        userText: job.message || "",
        savedInTurn: memorySaves > 0,
        fetchTranscript: () => apiTranscript(job, result.content),
      });
    }
  } catch (err) {
    // A user stop aborts the run's signal, which surfaces here as an AbortError — record it as
    // stopped, not failed.
    if (job.stopRequested || handle.aborted || handle.steered || err.name === "AbortError") {
      job.status = "stopped";
      job.completedMs = Date.now();
      if (handle.steered) job.error = "Superseded by a follow-up message in its Slack thread (steered).";
      persist(job);
      await status?.stop?.();
      await logEvent("api_run_stopped", { id: job.id, slug: job.slug }).catch(() => {});
    } else {
      job.status = "failed";
      job.taskStatus = "failed";
      job.completedMs = Date.now();
      job.error = err.message;
      // The category the Automations page files this under (login expired, usage limit, …).
      job.errorKind = err.details?.providerKind || "execution";
      job.ledgerError = plainFailureText(err.message) || "The run failed.";
      persist(job);
      await logEvent("api_run_error", { id: job.id, slug: job.slug, error: err.message }).catch(() => {});
      if (client) {
        await status?.stop?.();
        postNoticeWithMenu(client, { channel: job.channelId, threadKey: job.threadKey, text: `⚠️ API run \`${job.id}\` failed: ${err.message}` }).catch(() => {});
      }
      if (alertClient) await postFailureAlert(alertClient, job);
    }
  } finally {
    if (queued) runQueue.release(runKey, handle);
    controllers.delete(job.id);
    liveHandles.delete(job.id);
    await fireWebhook(job);
    await alertApiFailureStreak(job, notifyClient);
  }
}
