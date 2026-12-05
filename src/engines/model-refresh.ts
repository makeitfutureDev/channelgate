// A license's model list, refreshed for a surface that has a deadline of its own.
//
// Refreshing a list asks the provider: a spawned CLI with a ten-second limit, an HTTP request with
// a fifteen-second one (./registry.js refreshEngineModels; cached per process for six hours). A
// typed answer or a page's request can wait for that. A surface that must answer inside a window
// somebody else set cannot: Slack accepts a modal only within three seconds of the click that
// asked for it, and a Teams or Google Chat card is the answer to one webhook call. Such a surface
// starts the refresh, waits for it only as long as its budget allows and builds what it shows
// from the list the registry holds by then. A refresh that was not finished goes on behind the
// answer, and the list it brings is what the next open offers.
import { refreshEngineModels } from "./registry.js";

/** How long a surface with a deadline waits for all the lists it shows, in milliseconds. */
export const MODEL_REFRESH_BUDGET_MS = 300;

type Refresh = (engine: string) => unknown;

/**
 * One budget for everything a surface builds in one go: the returned function starts the refresh
 * of a license's list and resolves when it is done or when what is left of the budget is used up,
 * whichever comes first. It never rejects: a discovery that fails leaves the list it had.
 */
export function modelRefreshWithin(budgetMs: number = MODEL_REFRESH_BUDGET_MS, refresh: Refresh = refreshEngineModels as Refresh): (engine: string) => Promise<void> {
  const deadline = Date.now() + Math.max(0, budgetMs);
  return (engine) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
    timer.unref?.();
    const done = (): void => { clearTimeout(timer); resolve(); };
    void Promise.resolve().then(() => refresh(engine)).then(done, done);
  });
}
