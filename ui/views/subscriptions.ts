// The Subscriptions view both dashboards show: one card per license with its usage windows, reset
// credits and expiry, grouped by harness; for an organization administrator also the default
// license and where each license is hard-coded, with Make default. A DOM port of
// public/subscription-ui.js (which the legacy pages keep using until they retire): every value is
// a text node or an attribute, never markup.
//
// Its signature is fixed from this release on; a later page may only add optional fields:
//
//   mountSubscriptions(root, { api, endpoints: { list, makeDefault, preview? }, isAdmin, signInPanel? })
//
// - `endpoints.list` is the API path of the list (ui/contracts/subscriptions.ts), and
//   `endpoints.makeDefault(engine)` the path Make default posts to. `endpoints.preview(engine)`
//   counts the threads it would move, so the question says how many. The caller's API client
//   decides the surface (session, CSRF, admin marker); this view never names one.
// - `isAdmin` shows Make default and the hard-coded lists, when the answer carries them (the
//   server decides who gets them, live, and refuses a write from anyone else).
// - `signInPanel(engine)` (the admin dashboard) builds a license's sign-in controls once; the view
//   keeps that node in its card across re-renders.
// - `allLicenses` lists every license, with a note for those that have no subscription quota (the
//   admin dashboard); without it only subscription accounts are shown (Activity).
// - `platformLabel(conversation)` names a hard-coded conversation's chat system ("" names none).
//
// The list refreshes every 10 minutes while the tab is visible, and on Refresh.
import type { DefaultLicensePreview, HardcodedConversation, MakeDefaultAnswer, SubscriptionDefaults, SubscriptionList, SubscriptionRow, SubscriptionWindow } from "../contracts/subscriptions.ts";
import { delegate } from "../kit/actions.ts";
import { type Api, ApiError } from "../kit/api.ts";
import { type Child, h, svg } from "../kit/dom.ts";
import { plural } from "../kit/format.ts";
import { patch } from "../kit/patch.ts";
import { createStore } from "../kit/store.ts";

export interface SubscriptionsOptions {
  api: Api;
  endpoints: { list: string; makeDefault: (engine: string) => string; preview?: (engine: string) => string };
  isAdmin: boolean;
  signInPanel?: (engine: string) => Node | null;
  allLicenses?: boolean;
  platformLabel?: (conversation: HardcodedConversation) => string;
}

export interface MountedSubscriptions {
  refresh(): Promise<void>;
  // Stop for good and show `message` (the caller's words: the session ended, access was removed).
  end(message: string): void;
  unmount(): void;
}

export const REFRESH_MS = 600_000;
// What the page says when its own read finds the sign-in gone and no host has ended it first.
export const SIGNED_OUT = "Your sign-in has ended. Sign in again to see subscriptions.";
const signedOut = (error: unknown) => error instanceof ApiError && error.status === 401;
// Refused for who is asking (no longer an administrator, or the session is gone).
const refused = (error: unknown) => error instanceof ApiError && (error.status === 401 || error.status === 403);

// ---------------------------------------------------------------------------------------------
// Facts of one row (pure; exported for the feed's header strip and the tests).

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const parsed = (value: unknown) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null);

export const stamp = (value: unknown) => {
  const at = parsed(value);
  return at === null ? "Not yet checked" : new Date(at).toLocaleString();
};
const duration = (minutes: number) => minutes < 60 ? `${minutes}m`
  : minutes < 1440 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m`
  : `${Math.floor(minutes / 1440)}d ${Math.floor(minutes % 1440 / 60)}h`;

// "Resets in 3h 12m · <date>", or why there is no reset time.
export function resetText(value: unknown, now: number = Date.now()): string {
  const at = parsed(value);
  if (at === null) return "Reset time unavailable";
  const minutes = Math.ceil((at - now) / 60_000);
  return minutes <= 0 ? "Reset time passed · awaiting provider update" : `Resets in ${duration(minutes)} · ${stamp(value)}`;
}

function expiryText(value: unknown, now: number = Date.now()): string {
  const minutes = Math.ceil(((parsed(value) ?? 0) - now) / 60_000);
  return minutes > 0 ? `in ${duration(minutes)} · ${stamp(value)}` : `${stamp(value)} · expired`;
}

const validWindow = (window: unknown): window is SubscriptionWindow => isRecord(window)
  && typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100;
export const windowsOf = (row: SubscriptionRow): SubscriptionWindow[] => (Array.isArray(row.windows) ? row.windows : []).filter(validWindow);
const percent = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 1 });
export const severity = (value: number) => (value >= 90 ? "critical" : value >= 75 ? "warning" : "normal");

// Older answers predate `kind`; connected quota windows are still unambiguous subscription data.
export const isSubscription = (row: SubscriptionRow) => row.kind === "subscription" || (!row.kind && (row.status === "ok" || windowsOf(row).length > 0));
// A license that can never have an account-wide window (a per-channel account, a pay-per-use key)
// gets one line under the cards instead of an empty card.
export const hasNoQuota = (row: SubscriptionRow) => row.status === "unsupported" || (row.status === "api-key" && windowsOf(row).length === 0);

const STATUS_LABELS: Readonly<Record<string, string>> = {
  ok: "Connected", expired: "Login expired", "not-connected": "Not connected", "api-key": "API billing", unavailable: "Usage unavailable", unsupported: "Not supported",
};
// A group is headed by the names its rows carry (the answer's harness list, readSubscriptionList).
// An answer from a gateway before 0.7.3 carries none: these were its two harnesses' names.
const OLDER_ANSWER_LABELS: Readonly<Record<string, string>> = { claude: "Claude Code", codex: "Codex" };
const OLDER_ANSWER_SHORT: Readonly<Record<string, string>> = { claude: "Claude", codex: "Codex" };
const harnessOf = (row: SubscriptionRow) => (typeof row.harness === "string" && row.harness ? row.harness : "other");
function harnessLabel(key: string, items: readonly SubscriptionRow[], short: boolean): string {
  const named = items.map(row => text(short ? row.harnessShortLabel : row.harnessLabel) || text(row.harnessLabel)).find(Boolean);
  return named || (short ? OLDER_ANSWER_SHORT : OLDER_ANSWER_LABELS)[key] || (key === "other" ? "Other" : key);
}

// Rows by harness, in first-seen order.
function byHarness(rows: readonly SubscriptionRow[]): [string, SubscriptionRow[]][] {
  const groups = new Map<string, SubscriptionRow[]>();
  for (const row of rows) {
    const key = harnessOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  return [...groups];
}

// The answer as this view reads it: rows without a name are dropped, never guessed.
// Each row carries its harness's names from the answer's harness list, so a group is headed by them.
export function readSubscriptionList(value: unknown): SubscriptionList {
  if (!isRecord(value) || !Array.isArray(value.subscriptions)) throw new TypeError("The subscription list has no subscriptions");
  const harnesses = (Array.isArray(value.harnesses) ? value.harnesses : []).filter(isRecord);
  const named = (row: SubscriptionRow): SubscriptionRow => {
    const entry = harnesses.find(item => item.id === row.harness);
    return entry ? { ...row, harnessLabel: text(entry.label) || undefined, harnessShortLabel: text(entry.shortLabel) || undefined } : row;
  };
  const subscriptions = value.subscriptions.filter((row): row is SubscriptionRow => isRecord(row) && typeof row.name === "string").map(named);
  return { ...value, subscriptions } as SubscriptionList;
}

// The question before Make default. With the preview's count it says how many existing threads
// move; without one (the preview failed, or an older gateway has none) it says what moves in general.
export function makeDefaultQuestion(name: string, count?: number | null): string {
  const moving = typeof count === "number" && Number.isFinite(count) && count >= 0 ? Math.floor(count) : null;
  const threads = moving === null
    ? "Every channel and thread without a license of its own moves to it. Existing threads that are not pinned start a fresh session on it with their next message, with the thread's history carried over."
    : moving === 0
      ? "Every channel without a license of its own follows it. No existing thread moves; new threads that follow the default start on it."
      : `Every channel and thread without a license of its own moves to it. ${plural(moving, "existing thread")} that ${moving === 1 ? "follows" : "follow"} the default ${moving === 1 ? "starts" : "start"} a fresh session on it with ${moving === 1 ? "its" : "their"} next message, with the thread's history carried over.`;
  return `Make "${name}" the default license?\n\n${threads} Hard-coded channels and pinned threads keep their license.`;
}
export function makeDefaultDone(name: string, moving: unknown): string {
  const count = Number(moving) || 0;
  return `${name} is now the default license.${count ? ` ${count} existing thread${count === 1 ? "" : "s"} move${count === 1 ? "s" : ""} to it on the next message.` : ""}`;
}

// ---------------------------------------------------------------------------------------------
// Rendering.

function meter(window: SubscriptionWindow): Child[] {
  return [
    h("progress", { attrs: { max: 100, value: window.usedPercent }, aria: { label: `${text(window.label)} usage` } }, `${percent(window.usedPercent)}%`),
    h("strong", null, `${percent(window.usedPercent)}%`),
  ];
}

// The header strip: one compact meter per subscription, grouped by harness. Where the header has
// no room the page sets data-fit="compact" on the list and each group shows one ring per
// subscription; the details are in data-tip (the page's own tooltip) and the aria-label.
export function subscriptionSummary(rows: readonly SubscriptionRow[]): HTMLElement[] {
  return byHarness(rows.filter(isSubscription)).map(([key, items]) => h("div", { class: "subscription-quick-group", dataset: { harness: key, key } },
    h("span", { class: "subscription-quick-harness", aria: { hidden: true } }, harnessLabel(key, items, true)),
    items.map(row => {
      const all = windowsOf(row).sort((a, b) => b.usedPercent - a.usedPercent);
      const strongest = all[0];
      const lines = [row.name, ...(row.stale ? ["Stale data"] : []),
        ...(all.length ? all.map(window => `${text(window.label)} ${percent(window.usedPercent)}% · ${resetText(window.resetsAt)}`) : ["Usage unavailable"])];
      const ring = svg("svg", { class: "subscription-ring", attrs: { viewBox: "0 0 20 20" }, aria: { hidden: true } },
        svg("circle", { class: "ring-track", attrs: { cx: 10, cy: 10, r: 7.5, pathLength: 100 } }),
        strongest ? svg("circle", { class: "ring-value", attrs: { cx: 10, cy: 10, r: 7.5, pathLength: 100, "stroke-dasharray": `${Math.max(0, Math.min(100, strongest.usedPercent))} 100` } }) : null);
      return h("div", {
        class: ["subscription-quick", strongest ? severity(strongest.usedPercent) : "unavailable", row.stale && "stale"],
        attrs: { tabindex: 0, role: "img" }, aria: { label: lines.join(" · ") }, dataset: { tip: lines.join("\n"), key: text(row.provider) || row.name },
      },
      h("span", { class: "subscription-quick-name" }, row.name),
      strongest ? h("progress", { attrs: { max: 100, value: strongest.usedPercent }, aria: { hidden: true } }, `${percent(strongest.usedPercent)}%`) : null,
      ring,
      h("strong", null, strongest ? `${percent(strongest.usedPercent)}%` : "—"));
    })));
}

interface CardOptions {
  isAdmin: boolean;
  signIn: boolean;
  platformLabel: (conversation: HardcodedConversation) => string;
}

// Administrators only: the default-license badge or button, and where the license is hard-coded
// (a channel's own license, a pinned thread), listed under a disclosure.
function defaultsOf(row: SubscriptionRow, options: CardOptions): HTMLElement | null {
  const facts = row.defaults as SubscriptionDefaults | null | undefined;
  if (!options.isAdmin || !isRecord(facts) || typeof row.provider !== "string" || !row.provider) return null;
  const listed = (value: unknown) => (Array.isArray(value) ? value : []).filter((item): item is HardcodedConversation => isRecord(item));
  const channels = listed(facts.channels), threadChannels = listed(facts.threadChannels);
  const threads = Number.isSafeInteger(facts.threads) && facts.threads > 0 ? facts.threads : 0;
  const label = (item: HardcodedConversation) => {
    const chat = typeof item.platform === "string" && item.platform ? options.platformLabel(item) : "";
    return [`${item.isDM ? "" : "#"}${text(item.name) || text(item.channelId)}`, chat ? [" ", h("span", { class: "subscription-hardcoded-platform" }, chat)] : null];
  };
  const action = facts.isDefault ? h("span", { class: "subscription-default-badge" }, "Default license")
    : facts.canBeDefault ? h("button", {
      class: "ghost subscription-make-default", attrs: { type: "button" },
      dataset: { action: "make-default", engine: row.provider, licenseName: row.name || row.provider },
    }, "Make default")
    : text(facts.why) ? h("span", { class: "subscription-default-why" }, text(facts.why)) : null;
  const summary = channels.length || threads ? `Hard-coded in ${plural(channels.length, "channel")}${threads ? ` · ${plural(threads, "pinned thread")}` : ""}` : "";
  const hardcoded = summary
    ? h("details", { class: "subscription-hardcoded", dataset: { hardcoded: row.provider } },
      h("summary", null, summary),
      h("p", null, "These keep this license when the default changes."),
      h("ul", null,
        channels.map(item => h("li", null, label(item))),
        threadChannels.map(item => h("li", null, label(item), ` — ${plural(Number(item.threads) || 0, "pinned thread")}`))))
    : h("p", { class: "subscription-hardcoded-none" }, "Not hard-coded to any channel or thread");
  return h("div", { class: "subscription-defaults" }, action ? h("div", { class: "subscription-default-row" }, action) : null, hardcoded);
}

// One license's card. Its empty `data-signin` host receives the caller's sign-in controls once (see
// mountSubscriptions).
export function subscriptionCard(row: SubscriptionRow, options: CardOptions): HTMLElement {
  const status = Object.hasOwn(STATUS_LABELS, row.status) ? row.status : "unavailable";
  const provider = typeof row.provider === "string" ? row.provider : "";
  const plan = text(row.plan) || STATUS_LABELS[status];
  const email = text(row.account?.email), workspace = text(row.account?.workspace);
  const windows = windowsOf(row);
  const credits = isRecord(row.resetCredits) ? row.resetCredits : null;
  const creditRows = (Array.isArray(credits?.resets) ? credits.resets : []).filter(isRecord);
  const banked = creditRows.some(item => item.paused === true || item.usableNow === false);
  const available = credits && Number.isSafeInteger(credits.available) && credits.available >= 0 ? credits.available : null;
  return h("article", { class: ["subscription-card", row.stale && "stale"], dataset: { license: provider || undefined, key: provider || row.name } },
    h("div", { class: "subscription-card-head" },
      h("h3", null, row.name),
      h("span", { class: "subscription-plan", attrs: { title: plan } }, plan)),
    isSubscription(row) ? h("div", { class: "subscription-account" },
      h("span", null, email || "Account unavailable"),
      workspace ? h("span", { class: "subscription-workspace" }, workspace) : null) : null,
    row.stale || status !== "ok" ? h("p", { class: ["subscription-status", status] }, `${row.stale ? "Stale data · " : ""}${STATUS_LABELS[status]}`) : null,
    text(row.message) ? h("p", { class: "subscription-message" }, text(row.message)) : null,
    windows.length
      ? windows.map(window => h("div", { class: ["subscription-window", severity(window.usedPercent)] },
        h("div", { class: "subscription-window-head" }, h("span", null, text(window.label)), meter(window)),
        h("div", { class: "subscription-window-foot" }, resetText(window.resetsAt))))
      : h("p", { class: "subscription-message" }, "No subscription usage data available."),
    available !== null ? h("div", { class: "subscription-resets" },
      h("div", null, h("span", null, "Usage limit resets"), h("strong", null, `${available} ${banked ? "remaining" : "available"}`)),
      creditRows.map(item => {
        const count = Number.isSafeInteger(item.remaining) && (item.remaining as number) > 1 ? ` (${item.remaining} remaining)` : "";
        const state = item.paused === true ? " (paused)" : item.usableNow === false ? " (when limit reached)" : "";
        const expires = parsed(item.expiresAt) !== null ? `expires ${expiryText(item.expiresAt)}` : "· expiry unavailable";
        return h("p", null, `${text(item.label) || "Reset credit"}${count}${state} ${expires}`);
      }),
      available > 0 && creditRows.length === 0 ? h("p", null, "Reset expiry unavailable") : null) : null,
    parsed(row.expiresAt) !== null ? h("p", { class: "subscription-expiry" }, `Subscription expires ${expiryText(row.expiresAt)}`) : null,
    h("p", { class: "subscription-updated" }, `Updated ${stamp(row.updatedAt)}${row.stale ? ` · Last check ${stamp(row.checkedAt)}` : ""}`),
    defaultsOf(row, options),
    options.signIn && provider ? h("div", { class: "subscription-signin", dataset: { signin: provider } }) : null);
}

// Cards under one heading per harness (Claude Code, Codex, …), in first-seen order.
export function subscriptionGroups(rows: readonly SubscriptionRow[], options: CardOptions): HTMLElement[] {
  return byHarness(rows).map(([key, items]) => h("section", { class: "subscription-group", aria: { label: harnessLabel(key, items, false) }, dataset: { key } },
    h("h2", { class: "subscription-group-title" }, `${harnessLabel(key, items, false)} `, h("span", null, String(items.length))),
    h("div", { class: "subscription-grid" }, items.map(row => subscriptionCard(row, options)))));
}

export function subscriptionNotes(rows: readonly SubscriptionRow[]): HTMLElement | null {
  const items = rows.filter(hasNoQuota);
  if (!items.length) return null;
  return h("section", { class: "subscription-notes", aria: { label: "Licenses without a subscription quota" } },
    h("h3", null, "No subscription quota"),
    h("ul", null, items.map(row => h("li", null, h("strong", null, row.name), ` — ${text(row.message) || "No subscription quota."}`))));
}

// ---------------------------------------------------------------------------------------------
// The mounted view.

interface State {
  data: SubscriptionList | null;
  loading: boolean;
  // Why the last refresh failed ("" when it did not).
  error: string;
  // The last Make default's progress or outcome.
  notice: string;
  // Set once, for good, by end().
  ended: string;
}

export function mountSubscriptions(root: Element, options: SubscriptionsOptions): MountedSubscriptions {
  const { api, endpoints, isAdmin } = options;
  const cardOptions: CardOptions = { isAdmin: isAdmin === true, signIn: typeof options.signInPanel === "function", platformLabel: options.platformLabel ?? (() => "") };
  const store = createStore<State>({ data: null, loading: true, error: "", notice: "", ended: "" });
  const left = new AbortController();
  let generation = 0, timer: ReturnType<typeof setTimeout> | undefined, inflight: AbortController | null = null, hiddenWhileWaiting = false;

  function view(state: State): Child {
    const rows = state.data?.subscriptions ?? [];
    const shown = options.allLicenses ? rows.filter(row => !hasNoQuota(row)) : rows.filter(isSubscription);
    const status = state.ended || state.error
      || (state.loading && !state.data ? "Checking subscription usage…" : "")
      || (state.data && !shown.length && !(options.allLicenses && rows.length) ? "No subscription accounts connected." : "");
    return h("section", { class: "subscriptions-page", aria: { label: "Subscriptions" } },
      h("div", { class: "subscriptions-head" },
        h("h1", null, "Subscriptions"),
        h("button", { class: "order-button", attrs: { id: "subscriptions-refresh", type: "button", disabled: state.loading || state.ended !== "" }, dataset: { action: "refresh" } },
          state.loading && !state.ended ? "Refreshing…" : "Refresh")),
      h("p", { class: "subscriptions-copy" }, "Account-wide usage · refreshes every 10 minutes."),
      h("div", { class: ["subscriptions-status", state.ended && "ended"], attrs: { id: "subscriptions-notice", role: "status" }, aria: { live: "polite" } }, status),
      isAdmin ? h("p", { class: "subscriptions-copy subscriptions-default-notice", attrs: { role: "status" }, aria: { live: "polite" } }, state.ended ? "" : state.notice) : null,
      h("div", { class: "subscription-grid", attrs: { id: "subscriptions-cards" }, aria: { busy: state.loading } },
        state.ended ? null : subscriptionGroups(shown, cardOptions)),
      options.allLicenses && !state.ended ? subscriptionNotes(rows) : null);
  }

  // The caller's sign-in controls, built once per license and kept across re-renders (the kit's
  // patch never touches a node marked as the kit's own).
  function fillSignIn(): void {
    if (!options.signInPanel) return;
    for (const host of Array.from(root.querySelectorAll<HTMLElement>("[data-signin]"))) {
      if (host.firstElementChild) continue;
      const node = options.signInPanel(host.dataset.signin ?? "");
      if (!node) continue;
      if (node.nodeType === Node.ELEMENT_NODE) (node as Element).setAttribute("data-cg-kit", "");
      host.append(node);
    }
  }

  function render(): void {
    if (left.signal.aborted) return;
    patch(root, view(store.get()));
    fillSignIn();
  }

  // Stop for good: no further read, no cards, only `message`.
  function end(message: string): void {
    if (store.get().ended) return;
    generation++;
    inflight?.abort();
    clearTimeout(timer);
    store.update({ ended: String(message || "This page has stopped updating."), loading: false, data: null, error: "", notice: "" });
  }

  function schedule(): void {
    clearTimeout(timer);
    if (left.signal.aborted || store.get().ended) return;
    timer = setTimeout(() => {
      if (document.hidden) hiddenWhileWaiting = true;
      else void load();
    }, REFRESH_MS);
  }

  async function load(): Promise<void> {
    if (left.signal.aborted || store.get().ended) return;
    const turn = ++generation;
    clearTimeout(timer);
    hiddenWhileWaiting = false;
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;
    store.update({ loading: true });
    const fresh = () => turn === generation && !left.signal.aborted && !store.get().ended;
    try {
      const data = readSubscriptionList(await api.get(endpoints.list, { signal: AbortSignal.any([controller.signal, left.signal]) }));
      if (fresh()) store.update({ data, error: "", loading: false });
    } catch (error) {
      if (!fresh() || (error as Error)?.name === "AbortError") return;
      // The sign-in itself is gone (401): a page that kept its cards and Make default would offer
      // what every later request refuses. A host that ends the page itself has done so already.
      if (signedOut(error)) { end(SIGNED_OUT); return; }
      store.update(current => ({ loading: false,
        error: current.data ? "Couldn’t refresh. Showing previous usage; limits may have changed." : "Subscription usage is temporarily unavailable." }));
    } finally {
      if (inflight === controller) inflight = null;
      if (fresh()) schedule();
    }
  }

  // How many threads Make default would move, asked before the question; null when the page has no
  // preview or it failed (the question then reads as before). A refusal is the server's reason; a
  // 403 (no longer an administrator, or the session itself ended) is one too, and `forbidden`; so
  // is the admin console's 401 for a session that was revoked.
  async function preview(engine: string): Promise<{ count: number | null; refusal: string; forbidden?: boolean }> {
    if (!endpoints.preview) return { count: null, refusal: "" };
    try {
      const answer = await api.get<DefaultLicensePreview>(endpoints.preview(engine), { signal: left.signal });
      return { count: typeof answer?.threadsMoving === "number" ? answer.threadsMoving : null, refusal: text(answer?.refusal) };
    } catch (error) {
      if (refused(error)) return { count: null, refusal: (error as Error).message || "the request was refused", forbidden: true };
      return { count: null, refusal: "" };
    }
  }

  // One Make default at a time: a second click while its preview or question is open is ignored.
  let deciding = false;
  async function makeDefault(engine: string, name: string): Promise<void> {
    if (!engine || store.get().ended || deciding) return;
    deciding = true;
    let answer: Awaited<ReturnType<typeof preview>>;
    try {
      answer = await preview(engine);
      if (left.signal.aborted || store.get().ended) return;
      if (answer.refusal) {
        store.update({ notice: `${name} could not be made the default: ${answer.refusal}` });
        // A refused preview read means this person's access changed: read the list again, which
        // drops Make default (or ends the page when the session is gone).
        if (answer.forbidden) await load();
        return;
      }
      if (!globalThis.confirm(makeDefaultQuestion(name, answer.count))) return;
    } finally { deciding = false; }
    store.update({ notice: `Making ${name} the default…` });
    try {
      const answer = await api.post<MakeDefaultAnswer>(endpoints.makeDefault(engine), {});
      if (left.signal.aborted) return;
      store.update({ notice: makeDefaultDone(name, answer?.threadsMoving) });
      await load();
    } catch (error) {
      if (left.signal.aborted || store.get().ended) return;
      store.update({ notice: `${name} could not be made the default: ${(error as Error)?.message || "the request failed"}` });
      // Refused for who is asking: read the list again, as after a refused preview.
      if (refused(error)) await load();
    }
  }

  const cleanups: (() => void)[] = [];
  cleanups.push(store.subscribe(render));
  cleanups.push(delegate(root, (name, action) => {
    // Refresh's own state (disabled, "Refreshing…") is the view's `loading`, so an end that comes
    // while it runs leaves it disabled.
    if (name === "refresh") { void load(); return undefined; }
    if (name === "make-default") return makeDefault(action.data.engine ?? "", action.data.licenseName || action.data.engine || "");
    return undefined;
  }));
  const visibility = () => {
    if (document.hidden) return;
    if (hiddenWhileWaiting) void load();
  };
  document.addEventListener("visibilitychange", visibility);
  cleanups.push(() => document.removeEventListener("visibilitychange", visibility));

  render();
  void load();

  return {
    refresh: load,
    end,
    unmount() {
      if (left.signal.aborted) return;
      left.abort();
      clearTimeout(timer);
      for (const cleanup of cleanups.splice(0)) cleanup();
      root.replaceChildren();
    },
  };
}
