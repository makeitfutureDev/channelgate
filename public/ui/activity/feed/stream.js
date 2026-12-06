// Generated from ui/activity/feed/stream.ts by npm run build:ui.
// What each status says, as the connection badge shows it.
export const LIVE_TEXT = {
    connecting: "Connecting…", live: "Live updates", reconnecting: "Reconnecting…", delayed: "Updates delayed", ended: "Session ended",
};
// The badge's class for each status (the shared layout's .connection.live / .reconnecting / .offline).
export const LIVE_CLASS = {
    connecting: "reconnecting", live: "live", reconnecting: "reconnecting", delayed: "reconnecting", ended: "offline",
};
const REFRESH_FAILED = "Activity couldn’t refresh. We’ll try again automatically.";
export function feedStream(surface, options = {}) {
    const refreshMs = options.refreshMs ?? 60_000, staleMs = options.staleMs ?? 90_000;
    let feed = null;
    let connected = false, dropped = false, stopped = false, current = "connecting";
    let timer;
    const stops = [];
    const ended = () => stopped || !feed || Boolean(feed.state().ended);
    function paint() {
        const updated = feed?.state().lastUpdated ?? 0;
        const next = ended() ? "ended" : updated && Date.now() - updated > staleMs ? "delayed" : connected ? "live" : dropped ? "reconnecting" : "connecting";
        // Repainted even when unchanged: another writer of the same badge may have painted over it.
        current = next;
        try {
            options.onStatus?.(next);
        }
        catch (error) {
            console.error(error);
        }
    }
    function stop() {
        if (stopped)
            return;
        stopped = true;
        connected = false;
        clearInterval(timer);
        // The kit closes the stream once nobody listens to it any more.
        for (const off of stops.splice(0))
            off();
        paint();
    }
    function threads(data) {
        if (ended())
            return;
        let snapshot;
        try {
            snapshot = JSON.parse(data);
        }
        catch {
            return; /* Wait for the next full snapshot. */
        }
        if (feed.accept(snapshot))
            connected = true;
        paint();
    }
    function accessEnded() {
        if (stopped)
            return;
        const attached = feed;
        stop();
        if (options.onEnded)
            options.onEnded();
        else
            attached?.end();
    }
    // Read the feed again, and say what that changed (fresh rows are no longer delayed).
    const reload = (attached) => attached.refresh().then(() => { if (!stopped)
        paint(); }, () => { if (!stopped)
        paint(); });
    const pageHide = () => stop();
    const pageShow = (event) => { if (event.persisted)
        location.reload(); };
    return {
        status: () => current,
        stop,
        attach(attached) {
            feed = attached;
            if (stopped)
                return () => { };
            stops.push(surface.listen("open", () => { if (!ended()) {
                connected = true;
                paint();
            } }));
            stops.push(surface.listen("threads", threads));
            stops.push(surface.listen("threads-unavailable", () => { if (!ended())
                attached.update({ message: REFRESH_FAILED }); }));
            stops.push(surface.listen("access-ended", accessEnded));
            stops.push(surface.listen("error", () => {
                if (ended())
                    return;
                connected = false;
                dropped = true;
                paint();
                void reload(attached);
            }));
            timer = setInterval(() => {
                paint();
                if (!ended())
                    void reload(attached);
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
