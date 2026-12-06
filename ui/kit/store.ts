// A page's state: one store per mounted page. Changes are applied at once and announced once per
// microtask, so several updates in one handler render once.

export interface Store<S> {
  get(): S;
  // Replace the state, or derive the next one from the current.
  set(next: S | ((current: S) => S)): void;
  // Merge fields into an object state.
  update(fields: Partial<S> | ((current: S) => Partial<S>)): void;
  // Told after each batch of changes; returns the unsubscribe function.
  subscribe(listener: (state: S) => void): () => void;
}

export function createStore<S>(initial: S): Store<S> {
  let state = initial;
  let queued = false;
  const listeners = new Set<(state: S) => void>();
  const announce = () => {
    queued = false;
    for (const listener of [...listeners]) {
      try { listener(state); } catch (error) { queueMicrotask(() => { throw error; }); }
    }
  };
  const changed = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(announce);
  };
  return {
    get: () => state,
    set(next) {
      state = typeof next === "function" ? (next as (current: S) => S)(state) : next;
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
