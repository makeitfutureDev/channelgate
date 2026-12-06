// Activity → Calls: the person's own completed voice calls, newest first, 30 at a time, with the
// estimated voice cost. A call opens (a native <details>) to its summary, why it ended and the
// threads it visited; the summary is read once, when the call is first opened, and a failed read
// offers a retry. "Load older calls" pages back with the server's cursor; Refresh starts over.
//
// - The list and each call come from GET /api/calls and /api/calls/<id> (ui/contracts/calls.ts).
//   Every value is shown as text, never markup.
// - A visited thread is a link only when the server says the person may open it now; its link is
//   the server's own redirect (/calls/<id>/thread/<index>), which decides again on the click and
//   opens the thread on whichever chat system it lives. Any other thread is shown, without a link,
//   as no longer accessible.
// - When the session ends (an API call answers 401) the page stops, shows nothing of the person's
//   calls and says how to sign in again. A refused read (403) does not end it: the server also
//   answers so while the session's own chat system is briefly disconnected, so the page says the
//   history is unavailable for now and Refresh (or Retry summary) tries again.
import type { CallDetail, CallList, CallListEntry, CallThread } from "../../contracts/calls.ts";
import { ApiError, type Api } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { activitySurface, definePage, mountPage, type PageContext, type Surface } from "../../kit/page.ts";
import { mountChrome, SESSION_ENDED } from "../chrome.ts";

const surface = activitySurface();
const boot = surface.boot!;
const app = document.getElementById("cg-app");
if (!app) throw new Error("The page has no #cg-app");
const chrome = mountChrome(app, surface, { connection: false });

// The session's API, watched: a 401 (the session is gone) ends the page. A 403 does not: the
// server answers it both when access ended and while the session's chat system is disconnected.
const ended = (error: unknown) => error instanceof ApiError && error.status === 401;
const request: Api["request"] = async (method, path, body, options) => {
  try {
    return await surface.api.request(method, path, body, options);
  } catch (error) {
    if (ended(error)) chrome.end();
    throw error;
  }
};
const api: Api = {
  ...surface.api,
  request,
  get: (path, options) => request("GET", path, undefined, options),
  post: (path, body, options) => request("POST", path, body ?? {}, options),
  put: (path, body, options) => request("PUT", path, body ?? {}, options),
  patch: (path, body, options) => request("PATCH", path, body ?? {}, options),
  del: (path, body, options) => request("DELETE", path, body, options),
};
const watched: Surface = { kind: surface.kind, release: surface.release, boot: surface.boot, api, listen: surface.listen };

const LOAD_FAILED = "Couldn’t load call history. Please try again.";
const UNAVAILABLE = "Call history is unavailable right now: your chat system may be briefly disconnected, or your access may have changed. Please try again in a moment.";
const EMPTY = "No calls recorded yet. Calls completed after this update will appear here.";

type Detail =
  | { status: "loading" }
  | { status: "ready"; data: CallDetail }
  | { status: "error"; message: string };

interface CallsState {
  calls: readonly CallListEntry[];
  nextCursor: string | null;
  loading: boolean;
  // The line above the list: loading, empty, or why a read failed.
  notice: string;
  // Bumped by Refresh: the cards start over (closed, unread), as fresh ones.
  generation: number;
  // Each opened call's summary, by call id.
  details: Readonly<Record<string, Detail>>;
  ended: boolean;
}

type Ctx = PageContext<CallsState, Record<string, never>>;

// ---------------------------------------------------------------------------------------------
// Values.

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "");
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

function readList(value: unknown): CallList {
  if (!isRecord(value) || !Array.isArray(value.calls)) throw new TypeError("The calls are not a list");
  return {
    calls: value.calls.filter(isRecord).filter(call => typeof call.id === "string" && call.id).map(call => ({
      id: call.id as string, startedMs: count(call.startedMs), durationMs: count(call.durationMs),
      costUSD: typeof call.costUSD === "number" && Number.isFinite(call.costUSD) ? call.costUSD : null, threadCount: count(call.threadCount),
    })),
    nextCursor: typeof value.nextCursor === "string" && value.nextCursor ? value.nextCursor : null,
  };
}

function readDetail(value: unknown): CallDetail {
  if (!isRecord(value)) throw new TypeError("The call is not an object");
  return {
    summary: text(value.summary), reason: text(value.reason),
    threads: (Array.isArray(value.threads) ? value.threads : []).filter(isRecord).map(thread => ({
      channelName: text(thread.channelName), title: text(thread.title), threadTs: text(thread.threadTs),
      durationMs: count(thread.durationMs), accessible: thread.accessible === true,
    })),
  };
}

// "1m 5s", "1h 0m 12s": the server-rendered Calls page's clock.
function duration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${seconds >= 3600 ? `${Math.floor(seconds / 3600)}h ` : ""}${Math.floor(seconds % 3600 / 60)}m ${seconds % 60}s`;
}

const cost = (value: number | null) => (value === null ? "Cost outside your plan’s history window" : `~$${value.toFixed(4)} voice`);

// Why a read failed, in words for the person (an ended session says so on its own).
const refusal = (error: unknown) => (error instanceof ApiError && error.status === 403 ? UNAVAILABLE : LOAD_FAILED);
const aborted = (error: unknown) => (error as Error)?.name === "AbortError";

// ---------------------------------------------------------------------------------------------
// Requests.

async function loadCalls(ctx: Ctx, reset: boolean): Promise<void> {
  if (ctx.state.loading || ctx.state.ended) return;
  const cursor = reset ? null : ctx.state.nextCursor;
  ctx.set({ loading: true, notice: "Loading calls…" });
  try {
    const data = readList(await api.get(`/api/calls${cursor ? `?before=${encodeURIComponent(cursor)}` : ""}`, { signal: ctx.signal }));
    if (ctx.state.ended) return;
    ctx.set(state => {
      const calls = reset ? data.calls : [...state.calls, ...data.calls];
      return {
        calls, nextCursor: data.nextCursor, loading: false, notice: calls.length ? "" : EMPTY,
        ...(reset ? { generation: state.generation + 1, details: {} } : {}),
      };
    });
  } catch (error) {
    if (ctx.state.ended || aborted(error)) return;
    ctx.set({ loading: false, notice: refusal(error) });
  }
}

// A call's summary, read once: an opened call that is loading or loaded is not read again.
async function loadDetail(ctx: Ctx, id: string): Promise<void> {
  const current = ctx.state.details[id];
  if (ctx.state.ended || current?.status === "loading" || current?.status === "ready") return;
  const generation = ctx.state.generation;
  const put = (detail: Detail) => ctx.set(state => (state.generation === generation ? { details: { ...state.details, [id]: detail } } : {}));
  put({ status: "loading" });
  try {
    const data = readDetail(await api.get(`/api/calls/${encodeURIComponent(id)}`, { signal: ctx.signal }));
    if (!ctx.state.ended) put({ status: "ready", data });
  } catch (error) {
    if (ctx.state.ended || aborted(error)) return;
    put({ status: "error", message: refusal(error) });
  }
}

// ---------------------------------------------------------------------------------------------
// Views.

function threadItem(call: CallListEntry, thread: CallThread, index: number): HTMLElement {
  const label = `${thread.channelName}${thread.title ? ` — ${thread.title}` : ""} · ${thread.threadTs}`;
  const here = h("span", null, ` · ${duration(thread.durationMs)} here`);
  if (thread.accessible === true) {
    const href = `${boot.base}/calls/${encodeURIComponent(call.id)}/thread/${index}`;
    return h("li", null, h("a", { attrs: { href, target: "_blank", rel: "noopener noreferrer" } }, label), here);
  }
  // Lost access (or unknown): show what the call visited, never a link to it.
  return h("li", null, h("span", { class: "call-history-thread-unavailable" }, label), h("span", null, " · no longer accessible"), here);
}

function detailView(call: CallListEntry, detail: Detail | undefined): Child[] {
  if (!detail) return [];
  if (detail.status === "loading") return ["Loading summary…"];
  if (detail.status === "error") {
    return [h("p", null, detail.message),
      h("button", { attrs: { type: "button" }, dataset: { action: "call-retry", call: call.id } }, "Retry summary")];
  }
  const { data } = detail;
  return [
    h("h2", null, "Call summary"),
    h("p", { class: "call-history-summary" }, data.summary),
    data.reason ? h("p", null, `Ended: ${data.reason}`) : null,
    h("h2", null, "Threads visited"),
    data.threads.length ? h("ul", null, data.threads.map((thread, index) => threadItem(call, thread, index))) : h("p", null, "This call did not enter a thread."),
  ];
}

function card(state: CallsState, call: CallListEntry): HTMLElement {
  const started = new Date(call.startedMs);
  return h("details", { class: "call-history-card", dataset: { key: `${state.generation}:${call.id}`, call: call.id } },
    h("summary", null,
      h("time", { attrs: { datetime: started.toISOString() } }, started.toLocaleString()),
      h("span", null, duration(call.durationMs)),
      h("span", null, cost(call.costUSD)),
      h("span", null, `${call.threadCount} thread${call.threadCount === 1 ? "" : "s"}`)),
    h("div", { class: "call-history-detail" }, detailView(call, state.details[call.id])));
}

function view(state: CallsState): Child {
  // A new Refresh button once the session has ended: the one that ended it may still be busy, and
  // the kit re-enables a busy button when its action settles.
  const refresh = h("button", { class: "order-button", attrs: { id: "calls-refresh", type: "button", disabled: state.loading || state.ended }, dataset: { action: "calls-refresh", key: state.ended ? "refresh-ended" : "refresh" } }, "Refresh");
  return h("section", { class: "calls-page", aria: { label: "Call history" } },
    h("div", { class: "calls-head" }, h("h1", null, "Calls"), refresh),
    h("p", { class: "calls-copy" }, "Your completed calls · estimated voice cost in USD. Agent tasks dispatched during a call are billed separately. Expand a call for its summary and thread posts."),
    h("p", { class: "calls-copy" }, "History starts with calls completed after this update."),
    h("p", { attrs: { id: "calls-status", role: "status" }, aria: { live: "polite" } },
      state.ended ? [SESSION_ENDED, " ", h("a", { class: "calls-signin", attrs: { href: "/activity/login" } }, "Sign in")] : state.notice),
    h("div", { attrs: { id: "call-history" } }, state.ended ? [] : state.calls.map(call => card(state, call))),
    h("button", { class: "order-button", attrs: { id: "calls-more", type: "button", hidden: state.ended || state.nextCursor === null, disabled: state.loading }, dataset: { action: "calls-more" } }, "Load older calls"));
}

// ---------------------------------------------------------------------------------------------
// The page.

// A call is read when it is opened. `toggle` does not bubble, so the page listens while capturing.
let onToggle: ((event: Event) => void) | null = null;
const page = definePage<CallsState, Record<string, never>>({
  id: "calls",
  data: {},
  initial: { calls: [], nextCursor: null, loading: false, notice: "Loading calls…", generation: 0, details: {}, ended: false },
  view: ctx => view(ctx.state),
  actions: {
    "calls-refresh": ctx => loadCalls(ctx, true),
    "calls-more": ctx => loadCalls(ctx, false),
    "call-retry": (ctx, action) => loadDetail(ctx, action.data.call ?? ""),
  },
  enter(ctx) {
    onToggle = event => {
      const details = event.target as HTMLDetailsElement | null;
      if (details?.localName !== "details" || !details.classList.contains("call-history-card") || !details.open) return;
      const id = details.dataset.call;
      if (id) void loadDetail(ctx, id);
    };
    ctx.root.addEventListener("toggle", onToggle, true);
    return loadCalls(ctx, true);
  },
  leave(ctx) {
    if (onToggle) ctx.root.removeEventListener("toggle", onToggle, true);
  },
});

const mounted = mountPage(chrome.main, page, watched);
// Nothing of the person's calls stays on screen once the session has ended.
chrome.onEnd(() => mounted.ctx.set({ ended: true, calls: [], nextCursor: null, details: {}, loading: false, notice: "" }));
