import { handoffAfterClear } from "../../gateway/session-handoff.ts";
// Code channels on Google Chat ("code spaces"): the `codeChannels: "space"` implementation.
//
// Google Chat has no code-channel product, so the closest primitive the app can perform on its own
// is used: a NEW named space created with APP authentication (`spaces.create`), the requester added
// to it (`spaces.members.create`), registered as a CHILD conversation of the space it was opened
// from (src/gateway/code-channels.js — the origin's folder, policy, secrets and skills, re-projected
// on every read), and the task's first turn started there as the requester. The whole space is one
// session (src/platforms/ingest.js); replies stay mention-gated because Chat delivers an app only
// the messages that mention it.
//
// Both write calls need app-authentication scopes a Google Workspace administrator must approve
// once (developers.google.com/workspace/chat/authenticate-authorize-chat-app). They are minted on a
// SEPARATE token, so an unapproved scope can never break messaging, and the feature stays OFF until
// the operator declares the approval (Settings → Google Chat → Code spaces): off, a request is
// refused with the remedy before any approval card is posted. Archiving never deletes the space
// (that would need `chat.app.delete` and destroys history): it posts the wrap-up, marks the space,
// and the gateway stops working there.
import { createHash, randomUUID } from "node:crypto";
import { getUser, upsertChannelEntry, getChannelMeta, saveChannelMeta, patchChannelMeta } from "../../config/store.js";
import { ensureChannelFolder } from "../../gateway/folders.js";
import {
  computeCodeChannelDiff, decideCodeChannelMode, inheritedCodeChannelMeta, isCodeChannelMeta,
  prepareCodeChannelWorktree, sanitizeTask, codeChannelKickoffPrompt,
} from "../../gateway/code-channels.js";
import { logEvent } from "../../util/logger.js";
import { qualifyConversationId } from "../ids.js";
import { googleChatAdapter } from "../googlechat.js";
import { formatThreadExcerpt } from "../thread-hydration.js";
import { isSpaceName, isThreadName, isMessageName, isUserName } from "./api.js";
import { toSpaceName } from "./connector.js";
import { googleChatThreadUrl } from "./thread-forks.js";

const BASE = "https://chat.googleapis.com/v1";
// spaces.create (either scope) plus spaces.patch for the title/archive mark (chat.app.spaces only),
// and adding the requester (chat.app.memberships). Least privilege for the feature as built: no
// delete scope, no message-read scope.
export const CODE_SPACE_SCOPES = Object.freeze([
  "https://www.googleapis.com/auth/chat.app.spaces",
  "https://www.googleapis.com/auth/chat.app.memberships",
]);
const SCOPE_LIST = CODE_SPACE_SCOPES.join(" and ");
const DOCS = "docs/PLATFORMS.md → Google Chat → Code spaces";
export const CODE_SPACES_DISABLED = "Google Chat code spaces are off on this gateway. Opening one creates a new Google Chat space "
  + `with app authentication, which needs a Google Workspace administrator to approve the Chat app's scopes ${SCOPE_LIST}; `
  + `once they are approved, a gateway admin switches on Settings → Chat connections → Google Chat → Code spaces (${DOCS}).`;
export const CODE_SPACES_NOT_CONNECTED = "Google Chat is not connected, so no code space can be opened right now.";
export const scopeRemedy = (detail: string) => `Google refused the app-authentication call (${detail}). Creating a code space needs a Google `
  + `Workspace administrator to approve the Chat app's scopes ${SCOPE_LIST} (${DOCS}). Ask a gateway admin to check the approval.`;
const DISPLAY_NAME_MAX = 128; // Space.displayName
const DESCRIPTION_MAX = 150; // Space.spaceDetails.description
const MESSAGE_MAX = 3_900;
const ORIGIN_CONTEXT_TIMEOUT_MS = 5_000;
const PR_URL = /^https:\/\/\S+\/pull\/\d+|^https:\/\/\S+\/merge_requests\/\d+|^https:\/\/\S+\/pull-requests\/\d+/i;

type Json = Record<string, any>;
export interface GoogleAuthLike { token(): Promise<string>; reset?(): void }
export interface CodeSpaceApi {
  createSpace(space: Json, requestId: string): Promise<Json>;
  addMember(space: string, member: string, opts?: { manager?: boolean }): Promise<Json>;
  patchSpace(space: string, fields: Json, updateMask: string): Promise<Json>;
}
export interface CodeSpaceConnector {
  post(args: Json): Promise<Json>;
  readHistory?(args: Json): Promise<Json[]>;
  startForkTurn?(args: Json): unknown;
}
export interface OpenRequest {
  originChannelId: string; originSlug: string; originMeta: Json; originDir: string; originThread: string;
  requesterId: string; name?: string; task: string; mode?: string;
}
export interface OpenResult {
  channelId: string; slug: string; name: string; url: string; meta: Json; mode: string; branch: string;
  worktree: string; worktreeError: string; note: string; started: boolean; startError: string; manager: boolean;
}

export class CodeSpaceError extends Error {
  code: string;
  constructor(message: string, code: string) { super(message); this.code = code; }
}

const oneLine = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
const failure = (error: unknown) => error instanceof Error ? error.message : String(error);

// The app-authenticated REST calls code spaces need, and nothing else. Resource names are
// validated before they reach a URL path, exactly as in api.js.
export function createCodeSpaceApi({ auth, fetchImpl = fetch }: { auth: GoogleAuthLike; fetchImpl?: typeof fetch }): CodeSpaceApi {
  async function call(resource: string, { method = "GET", query = {}, body = null }: { method?: string; query?: Record<string, string>; body?: Json | null } = {}): Promise<Json> {
    const url = new URL(`${BASE}/${resource}`);
    for (const [k, v] of Object.entries(query)) if (v) url.searchParams.set(k, v);
    let last: Error | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      let token: string;
      try { token = await auth.token(); }
      catch (error) {
        // An unapproved or revoked app scope fails at minting (unauthorized_client / invalid_scope).
        throw new CodeSpaceError(scopeRemedy(failure(error).slice(0, 200)), "scope_not_approved");
      }
      const res = await fetchImpl(url, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) return await res.json().catch(() => ({}));
      const text = await res.text().catch(() => "");
      let status = "";
      let message = text.slice(0, 300);
      try { const parsed = JSON.parse(text); status = String(parsed?.error?.status || ""); message = String(parsed?.error?.message || message); } catch { /* raw */ }
      const error = Object.assign(new Error(`Google Chat ${method} ${resource} failed (${res.status}${status ? ` ${status}` : ""}): ${message}`), { status: res.status, reason: status });
      if (res.status === 401) auth.reset?.();
      if (res.status === 401 && attempt === 1) { last = error; continue; }
      if ([429, 500, 502, 503, 504].includes(res.status) && attempt === 1) { last = error; await new Promise(r => setTimeout(r, 500)); continue; }
      // A missing or unapproved scope; any other 403 (an external user, a policy) keeps Google's words.
      if (res.status === 401 || (res.status === 403 && /scope|administrator approval|app authentication/i.test(text))) {
        throw Object.assign(new CodeSpaceError(scopeRemedy(`${res.status}${status ? ` ${status}` : ""}`), "scope_not_approved"), { status: res.status });
      }
      throw error;
    }
    throw last || new Error("Google Chat request failed");
  }
  const spaceName = (space: string) => {
    if (!isSpaceName(space)) throw new Error("Google Chat space is not a valid resource name");
    return space;
  };
  return {
    // `customer` is required with app authentication; `customers/my_customer` is the app's own
    // organization. `requestId` makes a retried create return the same space.
    createSpace: (space, requestId) => call("spaces", { method: "POST", query: { requestId }, body: space }),
    async addMember(space, member, { manager = false } = {}) {
      return call(`${spaceName(space)}/members`, { method: "POST", body: { member: { name: member, type: "HUMAN" }, ...(manager ? { role: "ROLE_MANAGER" } : {}) } });
    },
    patchSpace: (space, fields, updateMask) => call(spaceName(space), { method: "PATCH", query: { updateMask }, body: fields }),
  };
}

// A deterministic request id per origin request: a create the executor retries after a crash
// returns the space it already made instead of a second one. UUID-shaped, as Google recommends.
export function codeSpaceRequestId(...parts: string[]): string {
  const h = createHash("sha256").update(parts.join("\u0000")).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

// The space's visible name: the requested one, else the task's first words.
export function codeSpaceDisplayName(name: string, task: string, attempt = 0): string {
  const base = oneLine(name) || `Code: ${oneLine(task)}`;
  const suffix = attempt ? ` (${attempt + 1})` : "";
  const room = DISPLAY_NAME_MAX - suffix.length;
  return `${base.length > room ? `${base.slice(0, room - 1)}…` : base}${suffix}`;
}

// `users/<email>` addresses any account by e-mail; else the recorded `users/NNN`.
export function requesterMemberName(requesterId: string, user: Json | null): string {
  const id = String(requesterId || "");
  if (/^[^\s/@]+@[^\s/@]+\.[^\s/@]+$/.test(id)) return `users/${id}`;
  if (isUserName(id)) return id;
  return isUserName(user?.googleChatUserName) ? String(user?.googleChatUserName) : "";
}

export function codeSpaceUrl(space: Json | string): string {
  const name = typeof space === "string" ? space : String(space?.name || "");
  const uri = typeof space === "string" ? "" : String(space?.spaceUri || "");
  if (/^https:\/\/\S+$/.test(uri)) return uri;
  const id = /^spaces\/([A-Za-z0-9_-]+)$/.exec(name)?.[1];
  return id ? `https://chat.google.com/room/${encodeURIComponent(id)}` : "";
}

// A compact per-file summary of a unified diff, for a surface without a diff view.
export function summarizeDiff(diff: string): { files: { path: string; added: number; removed: number }[]; added: number; removed: number } {
  const files: { path: string; added: number; removed: number }[] = [];
  let current: { path: string; added: number; removed: number } | null = null;
  for (const line of String(diff || "").split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = / b\/(.+)$/.exec(line);
      current = { path: m ? m[1] : line.slice(11), added: 0, removed: 0 };
      files.push(current);
    } else if (current && line.startsWith("+") && !line.startsWith("+++")) current.added++;
    else if (current && line.startsWith("-") && !line.startsWith("---")) current.removed++;
  }
  return { files, added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0) };
}

export function diffSummaryText(result: { diff: string; base: string; head: string }, max = 25): string {
  const s = summarizeDiff(result.diff);
  if (!s.files.length) return `No changes on \`${result.head}\` yet (compared with \`${result.base}\`).`;
  const lines = s.files.slice(0, max).map(f => `• \`${f.path.replace(/`/g, "'")}\` (+${f.added} −${f.removed})`);
  if (s.files.length > max) lines.push(`…and ${s.files.length - max} more file${s.files.length - max === 1 ? "" : "s"}.`);
  return `📝 Changes on \`${result.head}\` compared with \`${result.base}\`: ${s.files.length} file${s.files.length === 1 ? "" : "s"}, +${s.added} −${s.removed}\n${lines.join("\n")}`;
}

export function createGoogleChatCodeSpaces({ connector, appApi, enabled, log = console, now = Date.now }: {
  connector: CodeSpaceConnector;
  appApi: () => CodeSpaceApi;
  enabled: () => boolean;
  log?: Pick<Console, "warn" | "info">;
  now?: () => number;
}) {
  // Every app post carries model or requester text: the surface formatter defangs mentions and
  // broadcasts and writes the Markdown Chat renders, as for an answer.
  const safe = (text: string) => googleChatAdapter.formatOutbound(String(text)).chunks.map((c: Json) => c.text).join("\n").slice(0, MESSAGE_MAX) || String(text).slice(0, MESSAGE_MAX);
  const post = (space: string, threadKey: string, text: string) => connector.post({ conversationId: space, threadKey, text: safe(text) });
  const link = (label: string, url: string) => url ? `[${oneLine(label).replace(/[[\]]/g, "")}](${url})` : oneLine(label);

  // Why no code space can be opened right now ("" when one can).
  function problem(): string {
    if (!enabled()) return CODE_SPACES_DISABLED;
    if (typeof connector?.post !== "function" || typeof connector?.startForkTurn !== "function") return CODE_SPACES_NOT_CONNECTED;
    return "";
  }

  async function originContext(originSpace: string, originThread: string, slug: string): Promise<string> {
    if (typeof connector.readHistory !== "function") return "";
    try {
      const rows = await Promise.race([
        connector.readHistory({ conversationId: originSpace, threadKey: originThread, limit: 30 }),
        new Promise<Json[]>((_, reject) => setTimeout(() => reject(new Error("timeout")), ORIGIN_CONTEXT_TIMEOUT_MS).unref?.()),
      ]);
      return formatThreadExcerpt(rows, { label: "Google Chat origin-space", triggerTime: new Date(now()).toISOString(), afterMs: handoffAfterClear(slug, originThread) });
    } catch {
      return ""; // needs the history app scope; the task text alone still starts the work
    }
  }

  async function open(req: OpenRequest): Promise<OpenResult> {
    const blocked = problem();
    if (blocked) throw new CodeSpaceError(blocked, "code_spaces_unavailable");
    const originSpace = toSpaceName(req.originChannelId);
    if (!isSpaceName(originSpace) || !isThreadName(req.originThread) || !req.originThread.startsWith(`${originSpace}/threads/`)) {
      throw new CodeSpaceError("a code space starts from a thread of a named Google Chat space.", "invalid_origin");
    }
    const task = sanitizeTask(req.task);
    const user = await getUser(req.requesterId);
    const member = requesterMemberName(req.requesterId, user);
    if (!member) throw new CodeSpaceError("your Google Chat account is not known to the gateway yet; send the app a message first.", "unknown_requester");
    const api = appApi();
    // Create. A display name another space of the organization already uses answers
    // ALREADY_EXISTS; the next attempt gets a numeric suffix (and its own request id).
    let space: Json | null = null;
    let displayName = "";
    for (let attempt = 0; attempt < 3 && !space; attempt++) {
      displayName = codeSpaceDisplayName(req.name || "", task, attempt);
      try {
        space = await api.createSpace({
          spaceType: "SPACE",
          displayName,
          customer: "customers/my_customer",
          spaceDetails: { description: task.slice(0, DESCRIPTION_MAX) },
        }, codeSpaceRequestId(req.originChannelId, req.originThread, req.requesterId, task, String(attempt)));
      } catch (error: any) {
        if (error?.status === 409 || error?.reason === "ALREADY_EXISTS") continue;
        throw error;
      }
    }
    if (!space || !isSpaceName(space.name)) throw new CodeSpaceError("Google Chat did not return the new space (every name tried is in use, or the answer was malformed).", "create_failed");
    const url = codeSpaceUrl(space);
    // The app is a member but never a manager of a space it creates. Ask for the requester as a
    // manager (so a person can manage the space); a refusal of the role falls back to a member.
    let manager = true;
    try { await api.addMember(space.name, member, { manager: true }); }
    catch (first) {
      manager = false;
      try { await api.addMember(space.name, member); }
      catch (error) {
        void logEvent("code_channel_open_failed", { channel: req.originChannelId, author: req.requesterId, slug: req.originSlug, codeChannel: space.name, reason: failure(error).slice(0, 300) });
        throw new CodeSpaceError(`the space ${link(displayName, url)} was created, but you could not be added to it (${failure(error).slice(0, 200)}; first try: ${failure(first).slice(0, 120)}). A Google Workspace administrator can add you or remove the space.`, "member_failed");
      }
    }
    const conversationId = qualifyConversationId(googleChatAdapter.id, space.name);
    const entry = await upsertChannelEntry(conversationId, { name: displayName, type: "channel", isDM: false, platform: googleChatAdapter.id });
    const decision = decideCodeChannelMode(req.originDir, req.mode || "auto");
    let worktree: Json = { ok: false, error: "" };
    if (decision.mode === "worktree") worktree = await prepareCodeChannelWorktree({ root: req.originDir, slug: entry.slug });
    const cc = {
      originChannelId: req.originChannelId,
      originSlug: req.originSlug,
      originThread: req.originThread,
      createdBy: req.requesterId,
      createdAt: new Date(now()).toISOString(),
      task,
      mode: decision.mode,
      worktree: worktree.ok ? worktree.worktree : "",
      branch: worktree.ok ? worktree.branch : "",
      baseRef: worktree.ok ? worktree.baseRef : "",
      worktreeError: decision.mode === "worktree" && !worktree.ok ? String(worktree.error || "").slice(0, 300) : "",
      spaceUrl: url,
      requesterManager: manager,
      archivedAt: "",
    };
    const existing = await getChannelMeta(entry.slug);
    const meta = inheritedCodeChannelMeta(req.originMeta, {
      channelId: conversationId, name: entry.name, type: "channel", platform: googleChatAdapter.id,
      codeChannel: { ...(existing?.codeChannel || {}), ...cc },
    });
    await saveChannelMeta(entry.slug, meta);
    await ensureChannelFolder(entry.slug, meta);
    // The opening message starts the space's first thread; the first turn runs there as the
    // requester, through the transport's durable intake (deduplicated by this message's name).
    let started = false;
    let startError = "";
    try {
      const files = cc.mode === "worktree" && cc.branch ? `Branch \`${cc.branch}\` in a worktree of the channel folder.` : "The channel's own files.";
      const welcome = await post(space.name, "", `🧑‍💻 Code space for: ${task}\n${files}\nOpened from ${link("this thread", googleChatThreadUrl(originSpace, req.originThread))} by ${oneLine(user?.name) || req.requesterId}. This space is one session: mention the app in any thread to talk to it.`);
      const thread = String(welcome?.threadKey || "");
      const messageId = String(welcome?.messageId || "");
      if (!isThreadName(thread) || !thread.startsWith(`${space.name}/threads/`) || !isMessageName(messageId) || !messageId.startsWith(`${space.name}/messages/`)) {
        throw new Error("Google Chat did not return the opening message");
      }
      await patchChannelMeta(entry.slug, (current: Json | null) => current ? { codeChannel: { ...(current.codeChannel || {}), welcomeThread: thread, welcomeMessage: messageId } } : null);
      const context = await originContext(originSpace, req.originThread, req.originSlug);
      connector.startForkTurn!({
        space: space.name, spaceName: displayName, threadKey: thread, messageId,
        sender: { email: req.requesterId, name: isUserName(user?.googleChatUserName) ? user?.googleChatUserName : "", displayName: oneLine(user?.name) || req.requesterId },
        text: `${context}${codeChannelKickoffPrompt(cc)}`,
        // Not a fork: no source session is copied (sourceSessionId ""), and no history fallback.
        fork: { id: randomUUID(), sourceSessionId: "", clean: true },
      });
      started = true;
    } catch (error) {
      startError = failure(error).slice(0, 200);
      log.warn?.(`[googlechat] code space first turn not started: ${startError}`);
    }
    void logEvent("code_channel_opened", { channel: req.originChannelId, author: req.requesterId, slug: req.originSlug, codeChannel: conversationId, codeSlug: entry.slug, mode: cc.mode, branch: cc.branch, worktreeOk: Boolean(worktree.ok), platform: googleChatAdapter.id });
    return { channelId: conversationId, slug: entry.slug, name: entry.name, url, meta, mode: cc.mode, branch: cc.branch, worktree: cc.worktree,
      worktreeError: cc.worktreeError, note: decision.note || "", started, startError, manager };
  }

  // `title` renames the space; `pr_url` posts the pull request; `refresh_diff` posts a summary of
  // the task branch's changes. Each is independent and reports its own line.
  async function update(slug: string, meta: Json, { title, pr_url, refresh_diff }: { title?: string; pr_url?: string; refresh_diff?: boolean }): Promise<string[]> {
    const cc = meta.codeChannel;
    const space = toSpaceName(meta.channelId);
    const lines: string[] = [];
    if (title) {
      const name = codeSpaceDisplayName(title, "");
      try {
        await appApi().patchSpace(space, { displayName: name }, "displayName");
        await patchChannelMeta(slug, () => ({ name }));
        lines.push(`✔️ Space name: ${name}`);
      } catch (error: any) {
        lines.push(`❌ Space name: ${error?.status === 409 || error?.reason === "ALREADY_EXISTS" ? "another space already uses that name" : failure(error)}`);
      }
    }
    if (pr_url) {
      const url = String(pr_url).trim();
      if (!PR_URL.test(url) || url.length > 2048) lines.push("❌ Pull request: that is not a valid https pull-request URL.");
      else {
        try {
          await post(space, "", `🔀 Pull request: ${url}`);
          await patchChannelMeta(slug, (current: Json | null) => current ? { codeChannel: { ...(current.codeChannel || {}), prUrl: url } } : null);
          lines.push(`✔️ Pull request posted: ${url}`);
        } catch (error) { lines.push(`❌ Pull request: ${failure(error)}`); }
      }
    }
    if (refresh_diff) {
      if (cc.mode !== "worktree" || !cc.worktree) lines.push("❌ Changes: this code space works in the channel's own files, not on a task branch.");
      else {
        const result: Json = await computeCodeChannelDiff({ worktree: cc.worktree, baseRef: cc.baseRef || "HEAD", branch: cc.branch });
        if (!result.ok) lines.push(`❌ Changes: ${result.error || "not available"}`);
        else {
          try {
            await post(space, "", diffSummaryText({ diff: result.diff, base: result.base, head: result.head }));
            lines.push(`✔️ Changes posted (${result.files} file${result.files === 1 ? "" : "s"}).`);
          } catch (error) { lines.push(`❌ Changes: ${failure(error)}`); }
        }
      }
    }
    return lines;
  }

  // Post the wrap-up here and in the origin thread, mark the space, and stop working in it. The
  // space, its history and the task branch all stay.
  async function archive({ slug, meta, summary = "" }: { slug: string; meta: Json; summary?: string }): Promise<{ channelId: string; summaryShared: boolean; url: string }> {
    if (!isCodeChannelMeta(meta)) throw new CodeSpaceError("this is not a code space.", "not_code_space");
    const cc = meta.codeChannel;
    const space = toSpaceName(meta.channelId);
    const url = String(cc.spaceUrl || codeSpaceUrl(space));
    const wrap = oneLine(summary) ? String(summary).slice(0, 3_500) : "";
    if (wrap) await post(space, "", `✅ Wrap-up\n\n${wrap}\n\n_This code space is now archived; the gateway no longer works here._`);
    else await post(space, "", "✅ This code space is now archived; the gateway no longer works here.");
    let summaryShared = false;
    const originSpace = toSpaceName(cc.originChannelId);
    if (isSpaceName(originSpace) && isThreadName(cc.originThread) && String(cc.originThread).startsWith(`${originSpace}/threads/`)) {
      try {
        await post(originSpace, cc.originThread, `✅ Code space ${link(meta.name || "code space", url)} finished${wrap ? `:\n\n${wrap}` : "."}`);
        summaryShared = Boolean(wrap);
      } catch (error) { log.warn?.(`[googlechat] code space wrap-up not shared to the origin: ${failure(error)}`); }
    }
    await patchChannelMeta(slug, (current: Json | null) => current ? { codeChannel: { ...(current.codeChannel || {}), archivedAt: new Date(now()).toISOString() } } : null);
    // Best effort: the name tells people the space is finished.
    try {
      const name = codeSpaceDisplayName(`Archived: ${String(meta.name || "code space").replace(/^Archived: /, "")}`, "");
      await appApi().patchSpace(space, { displayName: name }, "displayName");
    } catch (error) { log.warn?.(`[googlechat] archived code space not renamed: ${failure(error)}`); }
    void logEvent("code_channel_archived", { channel: cc.originChannelId, codeChannel: meta.channelId, slug, summary: Boolean(wrap), platform: googleChatAdapter.id });
    return { channelId: meta.channelId, summaryShared, url };
  }

  return { problem, open, update, archive };
}

export type GoogleChatCodeSpaces = ReturnType<typeof createGoogleChatCodeSpaces>;
