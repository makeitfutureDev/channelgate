// Generated from ui/kit/page.ts by npm run build:ui.
import { createApi } from "./api.js";
import { delegate } from "./actions.js";
import { readActivityBoot, readAdminRelease } from "./boot.js";
import { h } from "./dom.js";
import { patch } from "./patch.js";
import { onReleaseEvent, reloadRequired, startRelease } from "./release.js";
import { createStore } from "./store.js";
function liveStream(url) {
    let source = null;
    const handlers = new Map();
    const dispatch = (event) => {
        const data = String(event.data ?? "");
        for (const handler of [...(handlers.get(event.type) ?? [])]) {
            try {
                handler(data);
            }
            catch (error) {
                console.error(error);
            }
        }
    };
    const open = () => {
        source = new EventSource(url);
        source.addEventListener("release", event => onReleaseEvent(String(event.data ?? "")));
        source.addEventListener("reload-required", () => { close(); reloadRequired(); });
        for (const name of handlers.keys())
            source.addEventListener(name, dispatch);
    };
    const close = () => { source?.close(); source = null; };
    return (event, handler) => {
        let set = handlers.get(event);
        if (!set) {
            set = new Set();
            handlers.set(event, set);
            source?.addEventListener(event, dispatch);
        }
        set.add(handler);
        if (!source)
            open();
        return () => {
            set.delete(handler);
            if (!set.size) {
                handlers.delete(event);
                source?.removeEventListener(event, dispatch);
            }
            if (!handlers.size)
                close();
        };
    };
}
// The Activity dashboard: the shell's boot facts, the session's API and its stream.
export function activitySurface(boot = readActivityBoot()) {
    const release = { ui: boot.ui, api: boot.api, epoch: boot.epoch };
    startRelease(release);
    return {
        kind: "activity", release, boot,
        api: createApi({ kind: "activity", base: boot.base, csrf: boot.csrf, ui: boot.ui }),
        listen: liveStream(`${boot.base}/stream?ui=${encodeURIComponent(boot.ui)}`),
    };
}
// The admin dashboard: the shell's release block (with the page API version the admin answers
// carry in X-CG-API), the admin API and the active-runs stream.
export function adminSurface(block = readAdminRelease()) {
    const release = { ui: block.rev ?? "", api: block.api, epoch: block.epoch };
    startRelease(release);
    return {
        kind: "admin", release, boot: null,
        api: createApi({ kind: "admin", ui: release.ui }),
        listen: liveStream(`/api/active-runs/stream?ui=${encodeURIComponent(release.ui)}`),
    };
}
export function resource(path, options) {
    if (typeof options?.validate !== "function")
        throw new TypeError("A resource needs a validator");
    return { path, ...options };
}
export function definePage(page) {
    return page;
}
const ERROR_TEXT = "This page could not be shown. Reload the page to try again.";
export function mountPage(root, page, surface) {
    const keys = Object.keys(page.data);
    const left = new AbortController();
    const empty = { status: "idle", value: undefined, error: undefined };
    const store = createStore({ state: page.initial, data: Object.fromEntries(keys.map(key => [key, empty])) });
    const generation = new Map();
    const inflight = new Map();
    const timers = new Map();
    const pendingPoll = new Set();
    const cleanups = [];
    const ctx = {
        get state() { return store.get().state; },
        get data() { return store.get().data; },
        set(fields) {
            store.update(current => ({ state: { ...current.state, ...(typeof fields === "function" ? fields(current.state) : fields) } }));
        },
        refresh: key => (key === undefined ? Promise.all(keys.map(load)).then(() => undefined) : load(key)),
        api: surface.api, surface, root, signal: left.signal,
    };
    const setData = (key, next) => store.update(current => ({ data: { ...current.data, [key]: next } }));
    function schedule(key) {
        const poll = page.data[key].poll;
        if (!poll || left.signal.aborted)
            return;
        clearTimeout(timers.get(key));
        timers.set(key, setTimeout(() => {
            if (document.hidden)
                pendingPoll.add(key);
            else
                void load(key);
        }, poll));
    }
    async function load(key) {
        if (left.signal.aborted)
            return;
        const spec = page.data[key];
        const gen = (generation.get(key) ?? 0) + 1;
        generation.set(key, gen);
        clearTimeout(timers.get(key));
        pendingPoll.delete(key);
        inflight.get(key)?.abort();
        const current = store.get().data[key];
        const path = typeof spec.path === "function" ? spec.path(store.get().state) : spec.path;
        if (path === null) {
            setData(key, { status: "idle", value: undefined, error: undefined });
            return;
        }
        const controller = new AbortController();
        inflight.set(key, controller);
        if (current.value === undefined)
            setData(key, { status: "loading", value: undefined, error: undefined });
        const fresh = () => generation.get(key) === gen && !left.signal.aborted;
        try {
            const answer = await surface.api.get(path, { signal: AbortSignal.any([controller.signal, left.signal]) });
            if (!fresh())
                return;
            setData(key, { status: "ready", value: spec.validate(answer), error: undefined });
        }
        catch (error) {
            if (!fresh() || error?.name === "AbortError")
                return;
            setData(key, { status: "error", value: current.value, error: error instanceof Error ? error : new Error(String(error)) });
        }
        finally {
            if (inflight.get(key) === controller)
                inflight.delete(key);
            if (fresh())
                schedule(key);
        }
    }
    function render() {
        if (left.signal.aborted)
            return;
        try {
            patch(root, page.view(ctx));
        }
        catch (error) {
            console.error(error);
            patch(root, h("p", { class: "cg-page-error", attrs: { role: "alert" } }, ERROR_TEXT));
        }
    }
    cleanups.push(store.subscribe(render));
    cleanups.push(delegate(root, (name, action) => {
        const handler = page.actions?.[name];
        if (!handler) {
            console.warn(`The ${page.id} page has no action ${JSON.stringify(name)}`);
            return undefined;
        }
        return handler(ctx, action);
    }));
    const visibility = () => {
        if (document.hidden)
            return;
        for (const key of [...pendingPoll])
            void load(key);
    };
    document.addEventListener("visibilitychange", visibility);
    cleanups.push(() => document.removeEventListener("visibilitychange", visibility));
    for (const key of keys) {
        const live = page.data[key].live;
        if (live)
            cleanups.push(surface.listen(live, () => { void load(key); }));
    }
    render();
    for (const key of keys)
        void load(key);
    try {
        const entered = page.enter?.(ctx);
        if (entered instanceof Promise)
            entered.catch(error => console.error(error));
    }
    catch (error) {
        console.error(error);
    }
    return {
        ctx,
        refresh: ctx.refresh,
        unmount() {
            if (left.signal.aborted)
                return;
            try {
                page.leave?.(ctx);
            }
            catch (error) {
                console.error(error);
            }
            left.abort();
            for (const timer of timers.values())
                clearTimeout(timer);
            for (const cleanup of cleanups.splice(0))
                cleanup();
            root.replaceChildren();
        },
    };
}
