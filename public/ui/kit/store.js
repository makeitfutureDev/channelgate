// Generated from ui/kit/store.ts by npm run build:ui.
// A page's state: one store per mounted page. Changes are applied at once and announced once per
// microtask, so several updates in one handler render once.
export function createStore(initial) {
    let state = initial;
    let queued = false;
    const listeners = new Set();
    const announce = () => {
        queued = false;
        for (const listener of [...listeners]) {
            try {
                listener(state);
            }
            catch (error) {
                queueMicrotask(() => { throw error; });
            }
        }
    };
    const changed = () => {
        if (queued)
            return;
        queued = true;
        queueMicrotask(announce);
    };
    return {
        get: () => state,
        set(next) {
            state = typeof next === "function" ? next(state) : next;
            changed();
        },
        update(fields) {
            const patch = typeof fields === "function" ? fields(state) : fields;
            state = { ...state, ...patch };
            changed();
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
    };
}
