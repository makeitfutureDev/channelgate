// The Activity feed, composed: the table (./table.ts) with every part of it (completion, pins,
// comments, paging, the live stream and the row's Call and Settings tools), the subscription
// meters in the header (./quick-meters.ts), the voice-call panel and its Call button when voice
// calls are on (../call-overlay.ts), and a thread's Settings dialog (../../views/thread-settings.ts).
// The Activity page entry mounts it inside the Activity chrome:
//
//   const chrome = mountChrome(app, surface);
//   const feed = mountFeed(chrome, surface);
//   if (surface.boot.voice?.callTarget) void feed.call?.open(surface.boot.voice.callTarget);
//
// - The chrome's connection badge follows the stream (./stream.ts), "Updates delayed" included.
// - A session that ends (the stream's `access-ended`, or an API call refused as unauthorized) ends
//   the chrome, and through it the feed, the stream and the meters, in words that fit every chat
//   system (SESSION_ENDED).
// - A row's Call opens the panel bound to that thread (a call starts only when Start is pressed);
//   it is offered only where the server marked the row as one a call can be bound to (`call`). A
//   row's Settings opens the thread's Settings dialog; a refusal there (the thread is no longer the
//   person's) is the dialog's to say and never ends the page.
// Nothing here names a chat system: what a row offers is what its facts say.
import type { FeedRow } from "../../contracts/feed.ts";
import { ApiError, type Api } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import type { Surface } from "../../kit/page.ts";
import { ensureStyles } from "../../kit/styles.ts";
import { openThreadSettings, type ThreadSettingsHandle } from "../../views/thread-settings.ts";
import { type CallOverlay, mountCallOverlay } from "../call-overlay.ts";
import { type Chrome, SESSION_ENDED } from "../chrome.ts";
import { commentsPart } from "./comments.ts";
import { completionPart, rowChanges } from "./completion.ts";
import { pagingPart } from "./paging.ts";
import { pinsPart } from "./pins.ts";
import { mountQuickMeters, type QuickMeters } from "./quick-meters.ts";
import { rowKey } from "./rows.ts";
import { type FeedStream, feedStream, LIVE_CLASS, LIVE_TEXT, type LiveStatus } from "./stream.ts";
import { type FeedController, type FeedPart, type FeedTable, mountFeedTable } from "./table.ts";

// The stylesheet of this module's own controls (the Settings icon, the Actions column's width,
// the meters' tooltip position). It is this module's sibling, so the release lists it for every
// page that imports this module and the shell links it up front; the call below only adds it for
// a page that loads this module later.
export const LIVE_STYLES = "activity/feed/compose.css";

export interface RowToolsOptions {
  // The voice-call panel, when voice calls are on.
  call: Pick<CallOverlay, "open"> | null;
  // Open a thread's Settings dialog.
  settings: (target: { channelId: string; threadTs: string; title: string }) => void;
}

// A row's Call and Settings, with the row's other links (the table's `links` slot). Actions:
// `call-open`, `thread-settings` (data-row: the row's key).
export function rowToolsPart(options: RowToolsOptions): FeedPart {
  let feed: FeedController | null = null;
  const rowOf = (key: string) => feed?.state().rows.find(row => rowKey(row) === key) ?? null;

  function links(row: FeedRow): Child {
    if (!feed || feed.state().ended) return null;
    const key = rowKey(row), title = row.title || "Untitled conversation";
    return [
      options.call && row.call === true ? h("button", {
        class: "call-link", attrs: { type: "button", title: "Call the agent about this conversation" }, aria: { label: `Call the agent: ${title}` },
        dataset: { key: "call", action: "call-open", row: key },
      }, "Call the agent") : null,
      row.channelId && row.threadTs ? h("button", {
        class: "toggle", attrs: { type: "button", title: "Thread settings: harness, model and effort" }, aria: { label: `Settings: ${title}`, haspopup: "dialog" },
        dataset: { key: "settings", action: "thread-settings", row: key, operation: "settings", state: "settings" },
      }, "Settings") : null,
    ];
  }

  return {
    slots: { links },
    // Not awaited: neither keeps the button busy.
    actions: {
      "call-open": (_current, action) => {
        const row = rowOf(action.data.row ?? "");
        if (row && options.call) void options.call.open({ channelId: row.channelId, threadTs: row.threadTs, channelName: row.channelName, title: row.title || "Untitled conversation" });
      },
      "thread-settings": (_current, action) => {
        const row = rowOf(action.data.row ?? "");
        if (row) options.settings({ channelId: row.channelId, threadTs: row.threadTs, title: row.title || "Untitled conversation" });
      },
    },
    attach(current) {
      feed = current;
      return () => { feed = null; };
    },
  };
}

export interface Feed {
  readonly table: FeedTable;
  readonly stream: FeedStream;
  readonly meters: QuickMeters;
  // The voice-call panel; null when voice calls are off.
  readonly call: CallOverlay | null;
  unmount(): void;
}

// The session's API, watched: `ends(method, status)` decides which refusals end the session.
function watched(api: Api, ends: (method: string, status: number) => boolean, end: () => void): Api {
  const request: Api["request"] = async (method, path, body, options) => {
    try {
      return await api.request(method, path, body, options);
    } catch (error) {
      if (error instanceof ApiError && ends(method, error.status)) end();
      throw error;
    }
  };
  return {
    ...api,
    request,
    get: (path, options) => request("GET", path, undefined, options),
    post: (path, body, options) => request("POST", path, body ?? {}, options),
    put: (path, body, options) => request("PUT", path, body ?? {}, options),
    patch: (path, body, options) => request("PATCH", path, body ?? {}, options),
    del: (path, body, options) => request("DELETE", path, body, options),
  };
}

export function mountFeed(chrome: Chrome, surface: Surface): Feed {
  const boot = surface.boot;
  if (!boot) throw new TypeError("The Activity feed needs the Activity boot facts");
  void ensureStyles([LIVE_STYLES]).catch(error => console.error(error));
  const end = () => chrome.end();

  // The header: the meters after the agent's name, the Call button before the menu button.
  const meters = mountQuickMeters({ api: watched(surface.api, (method, status) => status === 401 || (method === "GET" && status === 403), end), list: "/api/subscriptions" });
  const menu = chrome.header.querySelector("#page-menu");
  chrome.header.insertBefore(meters.list, menu);
  chrome.header.insertBefore(meters.notice, menu);
  const call = boot.voice ? mountCallOverlay(document.body, surface) : null;
  if (call) chrome.header.insertBefore(call.button, chrome.header.querySelector("#nav-toggle"));

  // The connection badge, as the stream sees it.
  const badge = chrome.header.querySelector<HTMLElement>("#connection");
  const badgeText = chrome.header.querySelector<HTMLElement>("#connection-text");
  const paintBadge = (status: LiveStatus) => {
    if (!badge || !badgeText) return;
    badge.className = `connection ${LIVE_CLASS[status]}`;
    badgeText.textContent = LIVE_TEXT[status];
  };

  // A thread's Settings: only an unauthorized answer ends the session; a thread that is no longer
  // the person's is the dialog's to say.
  const settingsApi = watched(surface.api, (_method, status) => status === 401, end);
  let settings: ThreadSettingsHandle | null = null;

  const root = h("div", { attrs: { id: "activity-view" } });
  chrome.main.append(root);
  const changes = rowChanges();
  const stream = feedStream(surface, { onStatus: paintBadge, onEnded: end });
  const table = mountFeedTable(root, {
    api: surface.api, feed: boot.feed, onEnded: end,
    parts: [
      completionPart(changes, { platforms: boot.platforms }),
      pinsPart(changes),
      commentsPart({ max: boot.feed.columns.commentMax }),
      pagingPart(),
      rowToolsPart({ call, settings: target => { settings = openThreadSettings(settingsApi, target); } }),
      stream,
    ],
  });
  chrome.onEnd(() => {
    stream.stop();
    table.end(SESSION_ENDED);
    meters.end();
    settings?.close();
    paintBadge("ended");
  });

  return {
    table, stream, meters, call,
    unmount() {
      table.unmount();
      meters.unmount();
      call?.unmount();
      settings?.close();
      root.remove();
    },
  };
}
