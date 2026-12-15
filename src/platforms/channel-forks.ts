import { handoffAfterClear } from "../gateway/session-handoff.ts";
import { checkForkReplay } from "../gateway/fork-replay.ts";
import { randomUUID } from "node:crypto";
import { getChannelEntry, getUser } from "../config/store.js";
import { parseModelShortcut } from "../config/model-shortcuts.js";
import { threadForkTarget } from "../gateway/thread-fork-approvals.js";
import { transitionApprovalRequest } from "../gateway/approval-requests.js";
import { setThreadRuntimeOverrides } from "../gateway/thread-engine.js";
import { recordPlatformThreadMessage } from "../gateway/platform-threads.js";
import { abortPooled } from "../engines/session-pool.js";
import { assertEngineSelectable } from "../engines/selection.js";
import { engineLabel } from "../engines/registry.js";
import { channelEngineRefusal } from "../gateway/channel-engines.js";
import { isForceStopping } from "../gateway/shutdown.js";
import { ForkBatch, type ForkRequest } from "../gateway/fork-batch.ts";
import { resolveForkSettings, resolveForkShortcut } from "../gateway/fork-settings.ts";
import { formatThreadExcerpt, HYDRATION_MAX_MESSAGES } from "./thread-hydration.js";
import { parseConversationId } from "./ids.js";
import { platformSupports } from "./registry.js";

interface Source { channelId: string; slug: string; authorId: string; threadKey: string }
interface SourceSnapshot extends Source { sourceSessionId?: string; sourceEngine?: string; sourceScope?: string; workDir?: string }
interface Shortcut { name: string; effort?: string }
// `shortcut` is a typed `/fork :name …`; `requestId` the typed message, the cut in the source history.
interface Job { source: Source; forks: ForkRequest[]; approvalId?: string; shortcut?: Shortcut; requestId?: string }
// `replay` is set for a fork onto another license or harness: the framed, bounded source history
// its FRESH session starts from (sourceSessionId is then ""). Saved with the durable request, so a
// queued child never reads the source again.
export interface ForkDescriptor { id: string; sourceSessionId: string; sourceThreadKey: string; cutoff: string; clean: boolean; sourceAfterMs?: number; source?: SourceSnapshot; replay?: string }
interface Root { messageId: string; threadKey: string; raw?: object }
export interface ForkTurn {
  conversationId: string; conversationName: string; threadKey: string; messageId: string;
  authorId: string; authorName: string; author: Record<string, unknown>; text: string; fork: ForkDescriptor;
}
interface Message { threadKey: string; conversationId: string; userId: string; text: string; trigger: string; messageId?: string }
interface Command { message: Message; sessionKey: string; entry: {slug: string}; meta?: Record<string, unknown>; reply: (text: string) => Promise<unknown> }
interface HistoryRow { id?: string; name?: string; createTime?: string; fromApp?: boolean }
interface Connector {
  holdSession?: (key: { conversationId: string; sessionKey: string }) => () => void;
  readHistory?: (key: { conversationId: string; threadKey: string; limit: number }) => Promise<unknown[]>;
}
interface Surface {
  platform: string; name: string; place: string; connector: Connector;
  conversation: { execute: (options: {message: {conversationId: string; userId: string}; sessionKey: string; queued: () => Promise<void>;
    work: (signal: AbortSignal) => Promise<unknown>}) => Promise<unknown> };
  post: (id: string, thread: string, text: string) => Promise<{messageId: string; threadKey?: string}>;
  root: (id: string, posted: {messageId: string; threadKey?: string}) => Root | null;
  validMessage: (id: string, messageId: string) => boolean;
  link: (id: string, threadKey: string) => string;
  ready: () => boolean;
  enqueue: (turn: ForkTurn) => void;
  log?: Pick<Console,"error"|"warn">;
  now?: () => number;
}

const oneLine = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
const errorText = (error: unknown) => oneLine(error instanceof Error ? error.message : error);
const label = (value: string) => oneLine(value).replaceAll("[", "(").replaceAll("]", ")");
const link = (text: string, url?: string) => url ? `[${label(text)}](${url})` : label(text);
const laneKey = (id: string, thread: string) => JSON.stringify([id, thread]);
// A history read that never answers must not hold the source session forever.
export const FORK_REPLAY_TIMEOUT_MS = 15_000;
// Read a few more than the excerpt shows: the /fork request and anything after it are dropped.
const REPLAY_FETCH_LIMIT = HYDRATION_MAX_MESSAGES + 10;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// `shortcuts` is the surface's `forkShortcuts` capability: without it a `/fork :name …` is refused
// with the way to change the new thread's runtime instead.
export function parseChannelFork(text: string, name: string, place: string, { shortcuts = false }: { shortcuts?: boolean } = {}) {
  const match = /^\/fork(?:\s+([\s\S]*))?$/i.exec(String(text || "").trim());
  if (!match) return null;
  let task = (match[1] || "").trim();
  const usage = shortcuts ? "`/fork [:model-shortcut] <new message>`" : "`/fork <new message>`";
  if (!task) return { error: `Use ${usage} in a thread of ${place} that already has a Claude or Codex answer. The new thread starts from a copy of this thread’s session.` };
  const parsed = parseModelShortcut(task);
  if (parsed && !shortcuts) return { error: `Model shortcuts are not available for \`/fork\` in ${name} yet. Send \`/fork <new message>\`, then change the new thread’s runtime there with \`/model\`.` };
  let shortcut: Shortcut | undefined;
  if (parsed) {
    task = parsed.task;
    shortcut = parsed.effort === undefined ? { name: parsed.name } : { name: parsed.name, effort: parsed.effort };
    if (!task) return { error: `Use ${usage} in a thread of ${place} that already has a Claude or Codex answer.` };
  }
  if (task.length > 2000) return { error: "Keep a `/fork` message under 2000 characters; the new thread can continue from there." };
  return shortcut ? { task, shortcut } : { task };
}

// Channel surfaces share the source reservation, session snapshot, durable admission and child
// ownership. Their adapters supply wire identifiers, formatting, remote addressing and queue input.
export function channelForks(surface: Surface) {
  const { connector, now = Date.now, log = console } = surface;
  const copying = new Map<string, () => void>();
  const starting = new Set<string>();
  const logFailure = (what: string, error: unknown) => log.warn?.(`[${surface.platform}] ${what}: ${errorText(error)}`);
  const shortcutsAllowed = () => platformSupports(surface.platform, "forkShortcuts") === true;

  // A shortcut's runtime, checked against the conversation as it is now: the shortcut itself, the
  // approved harnesses and license limits, then the license's own readiness. Throws the reason.
  async function shortcutTarget(shortcut: Shortcut, channelId: string, meta: Record<string, unknown>) {
    const target = resolveForkShortcut(shortcut);
    const refusal = channelEngineRefusal(meta, target.engine);
    if (refusal) throw new Error(refusal);
    // selection.js types `meta` from its `null` default.
    await assertEngineSelectable(target.engine, { channelId, meta: meta as never });
    return target;
  }

  // The source thread as the fresh session's opening context: the people's messages before the
  // /fork request and the app's answers completed before the copy (a queued /fork waits for the
  // answer it follows), bounded and framed as untrusted quotes like thread hydration. A missing
  // history scope, a failed or slow read, or nothing readable refuses the fork — a fork onto
  // another runtime never silently becomes a same-license copy or a blind start.
  async function sourceReplay({ channelId, threadKey, requestId = "", cutoff, childEngine, sourceUrl, afterMs }:
    { channelId: string; threadKey: string; requestId?: string; cutoff: string; childEngine: string; sourceUrl: string; afterMs: number }) {
    if (typeof connector.readHistory !== "function") throw new Error(`${surface.name} cannot read this thread's history, so it cannot be continued on another runtime.`);
    const rows = await withTimeout(connector.readHistory({ conversationId: channelId, threadKey, limit: REPLAY_FETCH_LIMIT }),
      FORK_REPLAY_TIMEOUT_MS, `${surface.name} did not return this thread's history within ${FORK_REPLAY_TIMEOUT_MS / 1000} seconds. Try the fork again in a moment.`) as HistoryRow[];
    const list = Array.isArray(rows) ? rows : [];
    const named = (row: HistoryRow) => Boolean(requestId) && (row?.id === requestId || row?.name === requestId);
    const at = list.findIndex(named), until = Date.parse(cutoff);
    const prior = list.filter((row, index) => !named(row) && (at < 0 || index < at || (row?.fromApp === true && Date.parse(String(row?.createTime)) < until)));
    const excerpt = formatThreadExcerpt(prior, { label: surface.name, triggerTime: cutoff, source: "fork", afterMs });
    if (!excerpt) throw new Error(`No earlier messages of this thread could be read, so it cannot be continued on another runtime. Try again once ${surface.name} shows its history.`);
    return `You are continuing a conversation in a new ${surface.name} thread using ${engineLabel(childEngine)}. Source thread: ${sourceUrl || "the thread this fork was started from"}. ` +
      "The quoted history below comes from that source thread; continue with the person's new request after it.\n\n" + excerpt;
  }

  async function createAll({ source, forks, approvalId, shortcut, requestId }: Job, signal: AbortSignal) {
    const { channelId, slug, threadKey: sourceKey, authorId } = source;
    const id = parseConversationId(channelId).id;
    const persist = (rows: ForkBatch["rows"]) => {
      if (!approvalId) return;
      for (const state of ["consumed", "executing"]) {
        try { if (transitionApprovalRequest(approvalId, state, state, { forks: rows })) return; }
        catch (error) { logFailure("fork journal failed", error); return; }
      }
    };
    const batch = new ForkBatch(forks, persist);
    const stopped = () => signal.aborted || isForceStopping();
    let failed = "";
    try {
      if (stopped()) throw new Error("The forks were stopped before creation.");
      const target = await threadForkTarget(source);
      const meta = target.meta as Record<string, unknown>;
      // A shortcut onto the source's own license keeps the native copy with the new model; any
      // other license or harness starts a fresh session from the replayed source thread.
      const picked = shortcut ? await shortcutTarget(shortcut, channelId, meta) : null;
      const childEngine = picked ? picked.engine : target.sourceEngine;
      const native = childEngine === target.sourceEngine;
      if (!picked) await assertEngineSelectable(target.sourceEngine, { channelId, meta: target.meta });
      if (native) abortPooled(`${slug}::${sourceKey}`);
      const settings = await resolveForkSettings({ slug, threadKey: sourceKey, engine: childEngine, meta },
        picked ? { model: picked.model, effort: picked.effort } : undefined);
      const cutoff = new Date(now()).toISOString(), sourceUrl = surface.link(id, sourceKey);
      // Read before any thread exists: a refused replay must not leave an empty fork behind.
      const sourceAfterMs = handoffAfterClear(slug, sourceKey);
      const replay = native ? undefined : settings.clean ? ""
        : await sourceReplay({ channelId, threadKey: sourceKey, requestId, cutoff, childEngine, sourceUrl, afterMs: sourceAfterMs });
      const handoff = native ? "" : ` · continuing with ${engineLabel(childEngine)}${settings.clean ? " (clean session; no history replay)" : ` from ${surface.name} history`}`;
      const user = await getUser(authorId);
      const authorName = oneLine(user?.name) || authorId;
      const conversationName = oneLine(target.entry?.name || target.meta?.name) || id;
      await batch.start({
        stopped, authorize: () => threadForkTarget(source),
        create: async (fork, { created, startTurn }) => {
          const title = `↪️ ${label(authorName)} Fork: ${label(fork.title)}`;
          const posted = await surface.post(id, "", title);
          const root = surface.root(id, posted);
          if (!root || root.threadKey === sourceKey) throw new Error(`${surface.name} did not return a new thread for the fork; creation is uncertain. Do not retry automatically.`);
          const thread = root.threadKey;
          created(thread, surface.link(id, thread));
          const key = laneKey(channelId, thread);
          starting.add(key);
          try {
            try {
              recordPlatformThreadMessage({ slug, threadKey: thread, message: {
                platform: surface.platform, conversationId: channelId, rawConversationId: id, kind: "channel", isDM: false,
                userId: authorId, messageId: root.messageId, threadKey: thread, text: oneLine(`↪️ ${authorName} Fork: ${fork.title}`).slice(0, 160),
                raw: root.raw,
              } });
            } catch (error) { logFailure("fork Activity index failed", error); }
            setThreadRuntimeOverrides(slug, thread, settings);
            const request = await surface.post(id, thread, `↪️ Fork of ${link("this thread", sourceUrl)}${handoff} — opening request from ${label(authorName)}:\n\n${fork.prompt}`);
            if (!surface.validMessage(id, request?.messageId)) throw new Error(`${surface.name} did not return the fork request message; its first response was not started.`);
            // A replayed child needs the source's access, not its session: it never reads that.
            const snapshot: SourceSnapshot = native ? { channelId, threadKey: sourceKey, slug, authorId, sourceEngine: target.sourceEngine,
              sourceScope: target.sourceScope, sourceSessionId: target.sourceSessionId, workDir: target.workDir } : { channelId, threadKey: sourceKey, slug, authorId };
            const descriptor: ForkDescriptor = { id: randomUUID(), source: snapshot, sourceSessionId: native ? String(target.sourceSessionId) : "",
              sourceThreadKey: sourceKey, cutoff, sourceAfterMs, clean: settings.clean, ...(native ? {} : { replay }) };
            startTurn(copied => {
              copying.set(descriptor.id, copied);
              try {
                surface.enqueue({ conversationId: id, conversationName, threadKey: thread, messageId: request.messageId, authorId,
                  authorName, author: user || {}, text: fork.prompt, fork: descriptor });
              } catch (error) { copying.delete(descriptor.id); throw error; }
              // The replay was captured above; the source may continue at once.
              if (!native) settle(descriptor.id);
            });
          } finally { starting.delete(key); }
        },
      });
    } catch (error) {
      failed = errorText(error);
      // The initial admission failed before any remote child was attempted.
      for (const row of batch.rows) if (row.status === "pending") { row.status = "failed"; row.error = failed.slice(0, 200); }
      persist(batch.rows);
    } finally {
      try {
        const rows = batch.rows, first = rows[0];
        let summary;
        if (failed) summary = `${approvalId ? "The approved forks" : "The fork"} could not be created: ${failed} Nothing was created.`;
        else if (approvalId) summary = `Created ${rows.filter(row => row.threadKey).length}/${rows.length} forks:\n` +
          rows.map((row, i) => `${i + 1}. ${link(row.title, row.url)} — ${row.error || (row.status === "starting" ? "first response requested" : row.status)}`).join("\n");
        else if (first.threadKey && !first.error) summary = `↪️ Fork started in ${link("a new thread", first.url)}.`;
        else summary = `The fork could not be completed: ${first.error || first.status}.${first.url ? ` Its thread: ${link("fork", first.url)}.` : ""}`;
        await surface.post(id, sourceKey, summary).catch(error => logFailure("fork index not posted", error));
      } finally { await batch.waitForCopies(); }
    }
  }

  function start(job: Job, announcement?: Promise<unknown>) {
    const { channelId, threadKey, authorId } = job.source;
    const release = connector.holdSession?.({ conversationId: channelId, sessionKey: threadKey });
    let entered = false;
    void surface.conversation.execute({
      message: { conversationId: channelId, userId: authorId }, sessionKey: threadKey, queued: async () => {},
      work: async signal => { entered = true; await announcement; return createAll(job, signal); },
    }).then(async () => {
      if (!entered) await surface.post(parseConversationId(channelId).id, threadKey, `${job.approvalId ? "The approved forks were" : "The fork was"} stopped before creation. Nothing was created.`);
    }).catch(error => logFailure("fork run failed", error)).finally(release);
  }

  async function runApproved(record: { id: string; action: Source & { forks: ForkRequest[] } }) {
    if (!surface.ready()) throw new Error(`${surface.name} is not connected.`);
    const { action } = record;
    const announcement = surface.post(parseConversationId(action.channelId).id, action.threadKey, `⏳ Approved ${action.forks.length} fork${action.forks.length === 1 ? "" : "s"}. Waiting for the source turn to finish before copying its context.`).catch(() => {});
    // Reserve before awaiting the remote notice; a later message must not pass an approved fork.
    start({ source: action, approvalId: record.id, forks: action.forks }, announcement);
    await announcement;
    return { ok: true, completed: true, label: "thread forks", message: "The forks start once the source turn finishes; the index of new threads is posted in this thread." };
  }

  async function command({ message, sessionKey, entry, reply }: Command) {
    if (message.trigger === "reaction") return false;
    const parsed = parseChannelFork(message.text, surface.name, surface.place, { shortcuts: shortcutsAllowed() });
    if (!parsed) return false;
    if (!parsed.task) { await reply(parsed.error || "A fork needs an opening request."); return true; }
    const source = { channelId: message.conversationId, slug: entry.slug, authorId: message.userId, threadKey: sessionKey };
    try {
      const target = await threadForkTarget(source);
      // Said now, before the fork waits for the source turn; checked again when it is created.
      if (parsed.shortcut) await shortcutTarget(parsed.shortcut, message.conversationId, target.meta as Record<string, unknown>);
    } catch (error) { await reply(`Can't fork this thread: ${errorText(error)}`); return true; }
    if (!surface.ready()) { await reply(`${surface.name} is not connected, so the fork was not created.`); return true; }
    const line = oneLine(parsed.task);
    start({ source, forks: [{ prompt: parsed.task, title: line.length > 100 ? `${line.slice(0, 99)}…` : line }],
      ...(parsed.shortcut ? { shortcut: parsed.shortcut, requestId: String(message.messageId || "") } : {}) });
    return true;
  }

  async function guard({ message, sessionKey, reply }: Command) {
    if (!starting.has(laneKey(message.conversationId, sessionKey))) return false;
    await reply("This fork is still starting. Please send your next message after its first reply.");
    return true;
  }

  function settle(id: string) {
    copying.get(id)?.();
    copying.delete(id);
  }

  async function runChild<M extends Message, R>(ingest: (message: M, options: object) => Promise<R>, message: M,
    options: { fork: ForkDescriptor }) {
    const { fork } = options;
    try {
      // Queued children can survive a restart or an access change. Recheck the source snapshot
      // before reading its native session (a replayed child's snapshot names no session, so only
      // the requester's access is rechecked). Older saved Google Chat requests predate this field.
      if (fork.source) {
        try { await threadForkTarget(fork.source); }
        catch (error) {
          await surface.post(parseConversationId(message.conversationId).id, message.threadKey,
            `The fork's first response could not start: ${errorText(error)}`);
          return;
        }
      }
      // A fork onto another license or harness: a fresh session that starts from the replay.
      const sourceSlug = fork.source?.slug || (await getChannelEntry(message.conversationId))?.slug;
      if (sourceSlug) checkForkReplay(sourceSlug, { threadKey: fork.sourceThreadKey, afterMs: fork.sourceAfterMs ?? 0 });
      if (typeof fork.replay === "string") {
        return await ingest(message, { ...options, fork: { sourceSessionId: "", replayContext: fork.replay, onSourceForked: () => settle(fork.id) } });
      }
      return await ingest(message, { ...options, fork: {
        sourceSessionId: fork.sourceSessionId, onSourceForked: () => settle(fork.id),
        fallbackContext: fork.clean ? null : async () => {
          if (!connector.readHistory) return "";
          const rows = await connector.readHistory({ conversationId: message.conversationId, threadKey: fork.sourceThreadKey, limit: 30 });
          return formatThreadExcerpt(rows, { label: surface.name, triggerTime: fork.cutoff,
            afterMs: sourceSlug ? handoffAfterClear(sourceSlug, fork.sourceThreadKey) : 0 });
        },
      } });
    } finally { settle(fork.id); }
  }

  return { runApproved, command, guard, runChild, settle };
}
