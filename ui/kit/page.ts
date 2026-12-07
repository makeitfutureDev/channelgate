// A dashboard page, declared once and mounted on either dashboard:
//
//   export default definePage({
//     id: "subscriptions",
//     data: { list: resource("/api/subscriptions", { validate: readList, live: "subscriptions" }) },
//     initial: { filter: "" },
//     view: ctx => h("section", null, …),
//     actions: { filter: (ctx, action) => ctx.set({ filter: action.value }) },
//   });
//
//   mountPage(document.getElementById("cg-app")!, page, activitySurface());
//
// The kit fetches every declared resource through the surface's API client, validates the answer
// (a resource without a validator does not exist), exposes it as `ctx.data.<key>` = { status,
// value, error }, re-renders through ./patch.ts once per batch of changes, and dispatches
// `data-action` events through ./actions.ts. A newer request of a resource supersedes an older one
// (generation counter and abort), polling pauses while the tab is hidden and resumes with a fetch
// when it is shown again, a `live` resource refetches when its named event arrives on the
// surface's stream, and leaving the page aborts everything. The surface's stream also carries the
// `release` and `reload-required` events to ./release.ts.
import type { ActivityShellBoot, AdminUiRelease } from "../contracts/boot.ts";
import { createApi, type Api } from "./api.ts";
import { type ActionEvent, delegate } from "./actions.ts";
import { readActivityBoot, readAdminRelease } from "./boot.ts";
import { type Child, h } from "./dom.ts";
import { patch } from "./patch.ts";
import { onReleaseEvent, reloadRequired, startRelease, type ReleaseFacts } from "./release.ts";
import { createStore } from "./store.ts";

// ---------------------------------------------------------------------------------------------
// Surfaces: where a page runs.

export interface Surface {
  readonly kind: "activity" | "admin";
  readonly api: Api;
  readonly release: ReleaseFacts;
  // The Activity boot facts; null on the admin dashboard.
  readonly boot: ActivityShellBoot | null;
  // Listen to a named event of the surface's live stream, opened on first use and closed when the
  // last listener goes. Returns the function that stops listening.
  listen(event: string, handler: (data: string) => void): () => void;
}

function liveStream(url: string) {
  let source: EventSource | null = null;
  const handlers = new Map<string, Set<(data: string) => void>>();
  const dispatch = (event: Event) => {
    const data = String((event as MessageEvent).data ?? "");
    for (const handler of [...(handlers.get(event.type) ?? [])]) {
      try { handler(data); } catch (error) { console.error(error); }
    }
  };
  const open = () => {
    source = new EventSource(url);
    source.addEventListener("release", event => onReleaseEvent(String((event as MessageEvent).data ?? "")));
    source.addEventListener("reload-required", () => { close(); reloadRequired(); });
    for (const name of handlers.keys()) source.addEventListener(name, dispatch);
  };
  const close = () => { source?.close(); source = null; };
  return (event: string, handler: (data: string) => void) => {
    let set = handlers.get(event);
    if (!set) {
      set = new Set();
      handlers.set(event, set);
      source?.addEventListener(event, dispatch);
    }
    set.add(handler);
    if (!source) open();
    return () => {
      set.delete(handler);
      if (!set.size) { handlers.delete(event); source?.removeEventListener(event, dispatch); }
      if (!handlers.size) close();
    };
  };
}

// The Activity dashboard: the shell's boot facts, the session's API and its stream.
export function activitySurface(boot: ActivityShellBoot = readActivityBoot()): Surface {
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
export function adminSurface(block: AdminUiRelease = readAdminRelease()): Surface {
  const release = { ui: block.rev ?? "", api: block.api, epoch: block.epoch };
  startRelease(release);
  return {
    kind: "admin", release, boot: null,
    api: createApi({ kind: "admin", ui: release.ui }),
    listen: liveStream(`/api/active-runs/stream?ui=${encodeURIComponent(release.ui)}`),
  };
}

// ---------------------------------------------------------------------------------------------
// Pages.

export interface Resource<T, S = any> {
  // The API path, or a function of the page state (null: nothing to fetch now).
  path: string | ((state: S) => string | null);
  // Refetch every `poll` milliseconds while the tab is visible.
  poll?: number;
  // Refetch when this event arrives on the surface's stream.
  live?: string;
  // Turn the answer into the value, or throw.
  validate: (value: unknown) => T;
}

export function resource<T, S = any>(path: Resource<T, S>["path"], options: Omit<Resource<T, S>, "path">): Resource<T, S> {
  if (typeof options?.validate !== "function") throw new TypeError("A resource needs a validator");
  return { path, ...options };
}

export interface DataState<T> {
  status: "idle" | "loading" | "ready" | "error";
  value: T | undefined;
  error: Error | undefined;
}

type ValueOf<R> = R extends Resource<infer T, any> ? T : never;
export type DataOf<R> = { readonly [K in keyof R]: DataState<ValueOf<R[K]>> };

export interface PageContext<S, R> {
  readonly state: S;
  readonly data: DataOf<R>;
  set(fields: Partial<S> | ((state: S) => Partial<S>)): void;
  // Refetch one resource, or all of them.
  refresh(key?: keyof R & string): Promise<void>;
  readonly api: Api;
  readonly surface: Surface;
  readonly root: Element;
  // Aborted when the page is left.
  readonly signal: AbortSignal;
}

export interface PageDefinition<S, R extends Record<string, Resource<any, S>>> {
  id: string;
  data: R;
  initial: S;
  view(ctx: PageContext<S, R>): Child;
  actions?: Record<string, (ctx: PageContext<S, R>, action: ActionEvent) => unknown>;
  enter?(ctx: PageContext<S, R>): unknown;
  leave?(ctx: PageContext<S, R>): void;
}

export function definePage<S, R extends Record<string, Resource<any, S>>>(page: PageDefinition<S, R>): PageDefinition<S, R> {
  return page;
}

export interface MountedPage<S, R> {
  readonly ctx: PageContext<S, R>;
  refresh(key?: keyof R & string): Promise<void>;
  unmount(): void;
}

const ERROR_TEXT = "This page could not be shown. Reload the page to try again.";

export function mountPage<S, R extends Record<string, Resource<any, S>>>(root: Element, page: PageDefinition<S, R>, surface: Surface): MountedPage<S, R> {
  const keys = Object.keys(page.data) as (keyof R & string)[];
  const left = new AbortController();
  const empty: DataState<unknown> = { status: "idle", value: undefined, error: undefined };
  const store = createStore({ state: page.initial, data: Object.fromEntries(keys.map(key => [key, empty])) as Record<string, DataState<unknown>> });
  const generation = new Map<string, number>();
  const inflight = new Map<string, AbortController>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingPoll = new Set<string>();
  const cleanups: (() => void)[] = [];

  const ctx: PageContext<S, R> = {
    get state() { return store.get().state; },
    get data() { return store.get().data as DataOf<R>; },
    set(fields) {
      store.update(current => ({ state: { ...current.state, ...(typeof fields === "function" ? fields(current.state) : fields) } }));
    },
    refresh: key => (key === undefined ? Promise.all(keys.map(load)).then(() => undefined) : load(key)),
    api: surface.api, surface, root, signal: left.signal,
  };

  const setData = (key: string, next: DataState<unknown>) => store.update(current => ({ data: { ...current.data, [key]: next } }));

  function schedule(key: string): void {
    const poll = page.data[key].poll;
    if (!poll || left.signal.aborted) return;
    clearTimeout(timers.get(key));
    timers.set(key, setTimeout(() => {
      if (document.hidden) pendingPoll.add(key);
      else void load(key);
    }, poll));
  }

  async function load(key: string): Promise<void> {
    if (left.signal.aborted) return;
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
    if (current.value === undefined) setData(key, { status: "loading", value: undefined, error: undefined });
    const fresh = () => generation.get(key) === gen && !left.signal.aborted;
    try {
      const answer = await surface.api.get(path, { signal: AbortSignal.any([controller.signal, left.signal]) });
      if (!fresh()) return;
      setData(key, { status: "ready", value: spec.validate(answer), error: undefined });
    } catch (error) {
      if (!fresh() || (error as Error)?.name === "AbortError") return;
      setData(key, { status: "error", value: current.value, error: error instanceof Error ? error : new Error(String(error)) });
    } finally {
      if (inflight.get(key) === controller) inflight.delete(key);
      if (fresh()) schedule(key);
    }
  }

  function render(): void {
    if (left.signal.aborted) return;
    try {
      patch(root, page.view(ctx));
    } catch (error) {
      console.error(error);
      patch(root, h("p", { class: "cg-page-error", attrs: { role: "alert" } }, ERROR_TEXT));
    }
  }

  cleanups.push(store.subscribe(render));
  cleanups.push(delegate(root, (name, action) => {
    const handler = page.actions?.[name];
    if (!handler) { console.warn(`The ${page.id} page has no action ${JSON.stringify(name)}`); return undefined; }
    return handler(ctx, action);
  }));
  const visibility = () => {
    if (document.hidden) return;
    for (const key of [...pendingPoll]) void load(key);
  };
  document.addEventListener("visibilitychange", visibility);
  cleanups.push(() => document.removeEventListener("visibilitychange", visibility));
  for (const key of keys) {
    const live = page.data[key].live;
    if (live) cleanups.push(surface.listen(live, () => { void load(key); }));
  }

  render();
  for (const key of keys) void load(key);
  try {
    const entered = page.enter?.(ctx);
    if (entered instanceof Promise) entered.catch(error => console.error(error));
  } catch (error) { console.error(error); }

  return {
    ctx,
    refresh: ctx.refresh,
    unmount() {
      if (left.signal.aborted) return;
      try { page.leave?.(ctx); } catch (error) { console.error(error); }
      left.abort();
      for (const timer of timers.values()) clearTimeout(timer);
      for (const cleanup of cleanups.splice(0)) cleanup();
      root.replaceChildren();
    },
  };
}
