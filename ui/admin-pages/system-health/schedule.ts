// When the System health page asks for what. The answers themselves are the page's kit resources
// (ui/kit/page.ts: fetched, validated, superseded and aborted by the kit); this decides only which
// of them to refresh and when, with no DOM, so it is tested in Node with fake timers
// (test/ui-system-health.test.ts).
//
// - Every 5 seconds the current sample; every minute (and on entering, a range change, a manual
//   refresh, or the tab becoming visible again) the full set: history, the gateway's health,
//   storage and hardware. A full set that did not all arrive is asked for again on the next tick.
// - A manual refresh also asks the server to scan the hardware again, and works while paused.
// - Nothing is asked while the page is not shown, the tab is hidden, or the person paused it.
//   The next request starts 5 seconds after the previous batch finished, never on a fixed beat,
//   and a newer batch makes an older one's completion irrelevant.

export const LIVE_KEYS = ["current"] as const;
export const FULL_KEYS = ["current", "history", "harnesses", "storage", "hardware"] as const;
export type HealthKey = typeof FULL_KEYS[number];

const TICK_MS = 5_000;
const FULL_EVERY_MS = 60_000;

export interface HealthScheduleDeps {
  // Refresh these answers (after scanning the hardware when `scan`); true when every one arrived.
  load(keys: readonly HealthKey[], scan: boolean): Promise<boolean>;
  // Told whenever `paused` or `loading` changes.
  onChange(state: { paused: boolean; loading: boolean }): void;
  // Whether the page is shown in a visible tab.
  visible(): boolean;
  schedule?(fn: () => void, ms: number): unknown;
  unschedule?(timer: unknown): void;
  now?(): number;
}

export interface HealthSchedule {
  enter(): void;
  leave(): void;
  visibilityChanged(): void;
  togglePause(): void;
  // A new period was chosen: the full set again, now.
  reload(): void;
  // The Refresh button: the full set and a hardware scan, even while paused.
  refresh(): void;
  readonly paused: boolean;
  readonly loading: boolean;
}

export function createHealthSchedule(deps: HealthScheduleDeps): HealthSchedule {
  const schedule = deps.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const unschedule = deps.unschedule ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const now = deps.now ?? Date.now;
  let active = false, paused = false, pending = false, scan = false, lastFull = 0;
  let timer: unknown = null;
  let flight: object | null = null;

  const publish = () => deps.onChange({ paused, loading: flight !== null });
  function invalidate(): void {
    if (timer !== null) unschedule(timer);
    timer = null;
    flight = null;
  }

  async function run(): Promise<void> {
    if (!active || !deps.visible() || (!pending && paused) || (flight && !pending)) return;
    pending = false;
    const scanNow = scan;
    scan = false;
    const full = scanNow || !lastFull || now() - lastFull >= FULL_EVERY_MS;
    const token = {};
    flight = token;
    publish();
    let complete = false;
    try { complete = await deps.load(full ? FULL_KEYS : LIVE_KEYS, scanNow); } catch { complete = false; }
    // A newer batch, a pause or leaving the page took over meanwhile.
    if (flight !== token) return;
    flight = null;
    if (full && complete) lastFull = now();
    publish();
    if (active && deps.visible() && !paused) timer = schedule(() => { timer = null; void run(); }, TICK_MS);
  }

  function reload({ hardware = false } = {}): void {
    invalidate();
    lastFull = 0;
    pending = true;
    scan ||= hardware;
    void run();
  }

  return {
    enter() { active = true; reload(); },
    leave() { active = false; pending = false; scan = false; invalidate(); publish(); },
    visibilityChanged() {
      invalidate();
      if (active && deps.visible() && !paused) { pending = true; lastFull = 0; void run(); } else publish();
    },
    togglePause() {
      paused = !paused;
      pending = false;
      scan = false;
      invalidate();
      publish();
      if (!paused) reload();
    },
    reload: () => reload(),
    refresh: () => reload({ hardware: true }),
    get paused() { return paused; },
    get loading() { return flight !== null; },
  };
}
