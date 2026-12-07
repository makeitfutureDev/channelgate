// Generated from ui/admin-pages/subscriptions.ts by npm run build:ui.
import { mountSubscriptions, readSubscriptionList } from "../views/subscriptions.js";
export const LIST = "/api/subscriptions";
export const makeDefaultPath = (engine) => `/api/engine-licenses/${encodeURIComponent(engine)}/make-default`;
export const defaultPreviewPath = (engine) => `/api/engine-licenses/${encodeURIComponent(engine)}/default-preview`;
// A conversation's chat system as the answer declares it ("" when it does not).
const declaredLabel = (item) => (typeof item.platformLabel === "string" ? item.platformLabel.trim() : "");
export function mountAdmin(root, surface, host = {}) {
    // display:none (a left view) leaves an element no boxes.
    const hidden = () => !root.isConnected || root.getClientRects().length === 0;
    let last = undefined;
    const get = async (path, options) => {
        if (path === LIST && last !== undefined && hidden())
            return last;
        const answer = await surface.api.get(path, options);
        if (path === LIST) {
            last = answer;
            // An answer the view cannot read is the view's error to show.
            try {
                host.listed?.(readSubscriptionList(answer).subscriptions);
            }
            catch { /* shown by the view */ }
        }
        return answer;
    };
    const api = { ...surface.api, get };
    // The view asks for sign-in controls only once it has a list, so `view` is set by then.
    let view = null;
    const page = { refresh: () => view?.refresh() ?? Promise.resolve() };
    const signIn = host.signInPanel;
    view = mountSubscriptions(root, {
        api,
        endpoints: { list: LIST, makeDefault: makeDefaultPath, preview: defaultPreviewPath },
        isAdmin: true,
        allLicenses: true,
        platformLabel: host.platformLabel ?? declaredLabel,
        ...(signIn ? { signInPanel: (engine) => signIn(engine, page) } : {}),
    });
    return { refresh: page.refresh, shown: page.refresh, unmount: () => view?.unmount() };
}
