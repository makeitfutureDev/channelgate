// Admin → Subscriptions: the shared Subscriptions view (ui/views/subscriptions.ts) on the admin
// surface's API, with every license listed, Make default and where each license is hard-coded.
//
// The admin shell (public/app.js) mounts it with mountAdmin(root, surface, host) instead of a
// definePage page, because what only the admin dashboard has comes from the shell's own modules,
// which a release module never imports:
//   - `host.signInPanel(engine, page)` builds a license's Renew / Sign in controls once (the typed
//     module public/admin-ui-subscription-signin.js); `page.refresh()` reads the list again after a
//     sign-in;
//   - `host.listed(rows)` receives every list this page reads, before the view renders it, so those
//     controls follow each license's current state;
//   - `host.platformLabel(conversation)` names a hard-coded conversation's chat system.
//
// The list is read only while the page is shown (the admin dashboard keeps a left page mounted): a
// timed refresh of a hidden page answers with the last list, and showing the page again (shown())
// reads it afresh, as the legacy page did on every visit.
import type { HardcodedConversation, SubscriptionRow } from "../contracts/subscriptions.ts";
import type { Api, RequestOptions } from "../kit/api.ts";
import type { Surface } from "../kit/page.ts";
import { mountSubscriptions, readSubscriptionList } from "../views/subscriptions.ts";

export interface AdminSubscriptionsHost {
  signInPanel?: (engine: string, page: { refresh(): Promise<void> }) => Node | null;
  listed?: (rows: readonly SubscriptionRow[]) => void;
  platformLabel?: (conversation: HardcodedConversation) => string;
}

export interface MountedAdminSubscriptions {
  refresh(): Promise<void>;
  // The page is shown again: read the list afresh.
  shown(): Promise<void>;
  unmount(): void;
}

export const LIST = "/api/subscriptions";
export const makeDefaultPath = (engine: string) => `/api/engine-licenses/${encodeURIComponent(engine)}/make-default`;
export const defaultPreviewPath = (engine: string) => `/api/engine-licenses/${encodeURIComponent(engine)}/default-preview`;

// A conversation's chat system as the answer declares it ("" when it does not).
const declaredLabel = (item: HardcodedConversation) => (typeof item.platformLabel === "string" ? item.platformLabel.trim() : "");

export function mountAdmin(root: Element, surface: Surface, host: AdminSubscriptionsHost = {}): MountedAdminSubscriptions {
  // display:none (a left view) leaves an element no boxes.
  const hidden = () => !root.isConnected || root.getClientRects().length === 0;
  let last: unknown = undefined;
  const get = async <T>(path: string, options?: RequestOptions): Promise<T> => {
    if (path === LIST && last !== undefined && hidden()) return last as T;
    const answer = await surface.api.get<T>(path, options);
    if (path === LIST) {
      last = answer;
      // An answer the view cannot read is the view's error to show.
      try { host.listed?.(readSubscriptionList(answer).subscriptions); } catch { /* shown by the view */ }
    }
    return answer;
  };
  const api: Api = { ...surface.api, get };

  // The view asks for sign-in controls only once it has a list, so `view` is set by then.
  let view: ReturnType<typeof mountSubscriptions> | null = null;
  const page = { refresh: () => view?.refresh() ?? Promise.resolve() };
  const signIn = host.signInPanel;
  view = mountSubscriptions(root, {
    api,
    endpoints: { list: LIST, makeDefault: makeDefaultPath, preview: defaultPreviewPath },
    isAdmin: true,
    allLicenses: true,
    platformLabel: host.platformLabel ?? declaredLabel,
    ...(signIn ? { signInPanel: (engine: string) => signIn(engine, page) } : {}),
  });
  return { refresh: page.refresh, shown: page.refresh, unmount: () => view?.unmount() };
}
