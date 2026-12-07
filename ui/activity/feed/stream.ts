// The Activity feed's live updates: the session's stream (`<base>/stream`, opened by the kit's
// surface, ../../kit/page.ts) feeds the table, as a part of it (FeedPart).
//
//   const stream = feedStream(surface, { onStatus, onEnded });
//   mountFeedTable(root, { …, parts: [stream, …] });
//
// - `threads`: a full snapshot of the person's feed, accepted like an answer of GET /api/threads
//   (a snapshot that is not one is ignored; the next one replaces it). A row change in flight
//   stays shown over it (the parts' adjustRow).
// - `threads-unavailable`: the server could not build a snapshot; the feed says it will try again
//   and keeps what it shows.
// - `access-ended`: the session is over. The feed ends (or `onEnded` decides) and the stream stops.
// - `release` and `reload-required` are the kit's (../../kit/release.ts): a newer release shows the
//   Reload notice, a revoked one reloads an idle tab. They reach it while this stream is open.
//
// Reconnecting is the browser's own (EventSource, with the server's `retry`), exactly as on the
// server-rendered page: a dropped stream says "Reconnecting…" and reloads the feed at once (which is
// also how an expired session is found: EventSource does not expose the HTTP status), a stream that
// opens or delivers a snapshot is live again, the feed is reloaded every minute whatever the
// stream does, and updates older than 90 seconds say "Updates delayed" (whatever the stream does
// meanwhile: a reconnect attempt, or a stream that reopens before a snapshot arrives, does not hide
// it). Leaving the page stops the stream; a page restored from the back-forward cache reloads.
//
// The status is told on EVERY stream event, every minute's tick and after every reload, not only
// when it changes: the chrome's badge (../chrome.ts) listens to the same stream first and paints
// its own guess, so the stream's word must come last each time to stay on screen.
//
// Not a kit `live` resource (../../kit/page.ts): a live resource reads its path again on the event,
// while the stream's `threads` event IS the snapshot, so a resource would read the feed twice per
// update. The stream is a part of the table instead, on surface.listen.
import type { Surface } from "../../kit/page.ts";
import type { FeedController, FeedPart } from "./table.ts";

export type LiveStatus = "connecting" | "live" | "reconnecting" | "delayed" | "ended";

// What each status says, as the connection badge shows it.
export const LIVE_TEXT: Readonly<Record<LiveStatus, string>> = {
  connecting: "Connecting…", live: "Live updates", reconnecting: "Reconnecting…", delayed: "Updates delayed", ended: "Session ended",
};
// The badge's class for each status (the shared layout's .connection.live / .reconnecting / .offline).
export const LIVE_CLASS: Readonly<Record<LiveStatus, string>> = {
  connecting: "reconnecting", live: "live", reconnecting: "reconnecting", delayed: "reconnecting", ended: "offline",
};

const REFRESH_FAILED = "Activity couldn’t refresh. We’ll try again automatically.";

export interface FeedStreamOptions {
  // Told the status on every stream event, tick and reload (see above), changed or not.
  onStatus?: (status: LiveStatus) => void;
  // The stream said the session is over; by default the feed ends itself.
  onEnded?: () => void;
  // How often the feed is reloaded whatever the stream does, and when updates count as delayed.
  refreshMs?: number;
  staleMs?: number;
}

export interface FeedStream extends FeedPart {
  status(): LiveStatus;
  // Stop listening for good (the session ended, or the page is left).
  stop(): void;
}

export function feedStream(surface: Pick<Surface, "listen">, options: FeedStreamOptions = {}): FeedStream {
  const refreshMs = options.refreshMs ?? 60_000, staleMs = options.staleMs ?? 90_000;
  let feed: FeedController | null = null;
  let connected = false, dropped = false, stopped = false, current: LiveStatus = "connecting";
  let timer: ReturnType<typeof setInterval> | undefined;
  const stops: (() => void)[] = [];

  const ended = () => stopped || !feed || Boolean(feed.state().ended);
  function paint(): void {
    const updated = feed?.state().lastUpdated ?? 0;
    const next: LiveStatus = ended() ? "ended" : updated && Date.now() - updated > staleMs ? "delayed" : connected ? "live" : dropped ? "reconnecting" : "connecting";
    // Repainted even when unchanged: another writer of the same badge may have painted over it.
    current = next;
    try { options.onStatus?.(next); } catch (error) { console.error(error); }
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    connected = false;
    clearInterval(timer);
    // The kit closes the stream once nobody listens to it any more.
    for (const off of stops.splice(0)) off();
    paint();
  }

  function threads(data: string): void {
    if (ended()) return;
    let snapshot: unknown;
    try { snapshot = JSON.parse(data); } catch { return; /* Wait for the next full snapshot. */ }
    if (feed!.accept(snapshot)) connected = true;
    paint();
  }

  function accessEnded(): void {
    if (stopped) return;
    const attached = feed;
    stop();
    if (options.onEnded) options.onEnded(); else attached?.end();
  }

  // Read the feed again, and say what that changed (fresh rows are no longer delayed).
  const reload = (attached: FeedController) => attached.refresh().then(() => { if (!stopped) paint(); }, () => { if (!stopped) paint(); });

  const pageHide = () => stop();
  const pageShow = (event: PageTransitionEvent) => { if (event.persisted) location.reload(); };

  return {
    status: () => current,
    stop,
    attach(attached) {
      feed = attached;
      if (stopped) return () => {};
      stops.push(surface.listen("open", () => { if (!ended()) { connected = true; paint(); } }));
      stops.push(surface.listen("threads", threads));
      stops.push(surface.listen("threads-unavailable", () => { if (!ended()) attached.update({ message: REFRESH_FAILED }); }));
      stops.push(surface.listen("access-ended", accessEnded));
      stops.push(surface.listen("error", () => {
        if (ended()) return;
        connected = false;
        dropped = true;
        paint();
        void reload(attached);
      }));
      timer = setInterval(() => {
        paint();
        if (!ended()) void reload(attached);
      }, refreshMs);
      globalThis.addEventListener("pagehide", pageHide);
      globalThis.addEventListener("pageshow", pageShow);
      return () => {
        stop();
        globalThis.removeEventListener("pagehide", pageHide);
        globalThis.removeEventListener("pageshow", pageShow);
        feed = null;
      };
    },
  };
}
