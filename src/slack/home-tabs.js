// In-Home navigation: publish only the selected section and load its data on demand.
// Selection is view state, never a gateway/user setting or an authorization credential.
import { createHash } from "node:crypto";
import { slackActorId } from "./actor.js";
import { registerComposioHomeActions } from "./home-composio.js";
import { registerNudgeHomeActions } from "./home-nudges.js";
import { registerReplyMentionsHomeActions } from "./home-reply-mentions.js";
import { registerVoiceAutoStartHomeActions } from "./home-voice-auto-start.js";
import { HOME_FORCED_REFRESH_MIN_MS, registerHomeThreadActions } from "./home-threads.js";
export const HOME_TAB_ACTION = /^cg_home_tab_(activity|connections|skills|channels|help)$/;
export const HOME_TABS = Object.freeze({ activity: "Activity", connections: "Connections", skills: "Skills", channels: "Channels", help: "Help & settings" });

export const normalizeHomeTab = (tab) => Object.hasOwn(HOME_TABS, tab) ? tab : "activity";

export const HOME_REFRESH_MS = 15_000;

// A press of Refresh or Load older threads: a render that re-checks threads with Slack.
const forcedRefresh = (state) => state?.forceThreads === true;
// The same press inside HOME_FORCED_REFRESH_MIN_MS of the last check: rendered from what is
// known, with no forced re-check. Load older keeps its history batch, which reads only threads
// not yet indexed and stops at the first failure.
const servedFromLastCheck = ({ forceThreads: _force, discoverThreads: _discover, ...state }, at) =>
  ({ ...state, ...(state.loadOlder ? { discoverThreads: true } : {}), refreshedAt: at, refreshServed: true });
// What a press adds for its own render only; never kept for the automatic refresh.
const withoutPressNotes = ({ refreshedAt: _at, refreshServed: _served, loadOlder: _older, ...state }) => state;

// What a person was last shown, kept as a digest on their viewer entry (bounded with it, dropped
// on pause, eviction and stop; a restart forgets it and the next press publishes again).
const viewDigest = (view) => createHash("sha256").update(JSON.stringify(view ?? null)).digest("hex");

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

export function createHomePublisher(render, {
  refreshKey = null, refreshMs = HOME_REFRESH_MS, maxViewers = 200,
  refreshState = (state) => state,
  setTimer = setTimeout, clearTimer = clearTimeout,
  isForced = forcedRefresh, servedState = servedFromLastCheck,
  forcedMinMs = HOME_FORCED_REFRESH_MIN_MS, now = Date.now,
} = {}) {
  const viewers = new Map();
  const writes = new Map(); // In-flight writes survive observer eviction/pause for ordering.
  // One forced refresh per person at a time. A press while it runs (or another is queued) adds
  // no Slack read: it becomes the ONE follow-up, run when the current refresh ends, carrying
  // the latest press's view. A refresh's reads cannot be cancelled, so an unmerged press used
  // to start a whole new set of them behind the ones still queued.
  const refreshes = new Map(); // userId -> { queued: deferred & { client, state, revision } | null }
  const lastChecks = new Map(); // userId -> { at, done }: the person's last forced re-check
  const retryKey = Symbol("incomplete Activity snapshot");
  let stopped = false;
  const cancel = (viewer) => {
    if (viewer.timer) clearTimer(viewer.timer);
    viewer.timer = null;
  };
  const schedule = (client, userId, viewer) => {
    if (stopped || !refreshKey || normalizeHomeTab(viewer.state.tab) !== "activity") return;
    viewer.timer = setTimer(async () => {
      viewer.timer = null;
      const revision = viewer.revision;
      try {
        const key = await refreshKey(userId);
        if (stopped || viewers.get(userId) !== viewer || viewer.revision !== revision) return;
        if (key !== viewer.key) {
          await renderAndPublish(client, userId, viewer.state);
          return;
        }
      } catch (error) {
        console.error("[slack] Home auto-refresh error:", error.message);
      }
      if (!stopped && viewers.get(userId) === viewer && viewer.revision === revision) schedule(client, userId, viewer);
    }, refreshMs);
    viewer.timer.unref?.();
  };
  const renderAndPublish = async (client, userId, state = {}) => {
    if (stopped) return false;
    let viewer = viewers.get(userId);
    if (!viewer) {
      if (viewers.size >= maxViewers) {
        const oldest = viewers.keys().next().value;
        const evicted = viewers.get(oldest);
        cancel(evicted); evicted.revision++;
        viewers.delete(oldest);
      }
      viewer = { revision: 0, timer: null };
    }
    viewers.delete(userId); viewers.set(userId, viewer);
    cancel(viewer);
    viewer.state = { ...refreshState(withoutPressNotes(state)) };
    const revision = ++viewer.revision;
    try {
      // Capture before rendering, so a change during a slow Slack inspection is checked again.
      const key = refreshKey && normalizeHomeTab(state.tab) === "activity" ? await refreshKey(userId) : null;
      if (stopped || revision !== viewer.revision) return false;
      const view = await render(client, userId, state);
      if (stopped || revision !== viewer.revision) return false;
      // Discard obsolete renders and serialize writes even across pauses and API failures.
      const digest = viewDigest(view);
      const publication = (writes.get(userId) || Promise.resolve()).catch(() => {}).then(async () => {
        if (stopped || revision !== viewer.revision) return false;
        // A press served from the last check whose view is the one this person already has
        // publishes nothing: republishing an identical Home only replaces its buttons under the
        // person's next click. Any other render publishes as before.
        if (state.refreshServed === true && viewer.shown === digest) return true;
        viewer.shown = null; // a publish that fails is never what the person has
        await client.views.publish({ user_id: userId, view });
        viewer.shown = digest;
        return true;
      });
      writes.set(userId, publication);
      let published;
      try { published = await publication; }
      finally { if (writes.get(userId) === publication) writes.delete(userId); }
      if (published && revision === viewer.revision) {
        let retryActivity = false;
        try { retryActivity = JSON.parse(view.private_metadata || "{}").retryActivity === true; }
        catch { /* views without navigation metadata can still be published */ }
        viewer.key = retryActivity ? retryKey : key;
      }
      return published;
    } finally {
      if (!stopped && revision === viewer.revision) {
        schedule(client, userId, viewer);
      }
    }
  };
  const startRefresh = (client, userId, state) => {
    const last = lastChecks.get(userId);
    const served = last !== undefined && now() - last.done < forcedMinMs;
    const run = served ? servedState(state, last.at) : { ...state, refreshedAt: now() };
    const entry = { queued: null };
    refreshes.set(userId, entry);
    return renderAndPublish(client, userId, run).finally(() => {
      if (!served) {
        lastChecks.delete(userId); lastChecks.set(userId, { at: run.refreshedAt, done: now() });
        while (lastChecks.size > maxViewers) lastChecks.delete(lastChecks.keys().next().value);
      }
      if (refreshes.get(userId) === entry) refreshes.delete(userId);
      const next = entry.queued;
      if (!next) return;
      // A later navigation, pause or eviction replaced the view the press was made on.
      if (stopped || viewers.get(userId)?.revision !== next.revision) next.resolve(false);
      else next.resolve(publish(next.client, userId, next.state));
    });
  };
  const publish = (client, userId, state = {}) => {
    if (stopped) return Promise.resolve(false);
    if (!isForced(state)) return renderAndPublish(client, userId, state);
    const running = refreshes.get(userId);
    if (!running) return startRefresh(client, userId, state);
    running.queued ||= deferred();
    Object.assign(running.queued, { client, state, revision: viewers.get(userId)?.revision });
    return running.queued.promise;
  };
  publish.pause = (userId) => {
    const viewer = viewers.get(userId);
    if (!viewer) return;
    cancel(viewer); viewer.revision++;
    viewers.delete(userId);
  };
  publish.stop = () => {
    stopped = true;
    for (const viewer of viewers.values()) { cancel(viewer); viewer.revision++; }
    viewers.clear();
    for (const entry of refreshes.values()) entry.queued?.resolve(false);
    return Promise.allSettled([...writes.values()]);
  };
  return publish;
}

export async function buildHomeTabView({ tab, userId, role, sections, footer = [], activityActions = [], needsActivityRetry = () => false }) {
  tab = normalizeHomeTab(tab);
  const content = await sections[tab]();
  return {
    type: "home",
    private_metadata: JSON.stringify({ tab, ...(tab === "activity" && needsActivityRetry() ? { retryActivity: true } : {}) }),
    blocks: [
      { type: "header", text: { type: "plain_text", text: "ChannelGate", emoji: true } },
      { type: "section", text: { type: "mrkdwn", text: `Hi <@${userId}> — you're ${role} on this gateway.` } },
      { type: "actions", elements: [...Object.entries(HOME_TABS).map(([value, label]) => ({
        type: "button", action_id: `cg_home_tab_${value}`, value,
        text: { type: "plain_text", text: label }, ...(value === tab ? { style: "primary" } : {}),
      })), ...(tab === "activity" ? activityActions : [])] },
      ...content,
      ...(tab === "help" && footer.length ? [{ type: "context", elements: [{ type: "mrkdwn", text: footer.join("  ·  ") }] }] : []),
    ],
  };
}

export function registerHomeTabActions(app, { publishHome } = {}) {
  app.action(HOME_TAB_ACTION, async ({ ack, body, action, client }) => {
    await ack();
    const userId = slackActorId(body);
    const tab = action?.value;
    // Slack sends the tab value as a string. Anything else is a malformed callback: refuse it
    // before a string coercion turns ["activity"] into a valid tab id.
    if (!userId || typeof tab !== "string" || !Object.hasOwn(HOME_TABS, tab)
      || action.action_id !== `cg_home_tab_${tab}`) return;
    try { await publishHome(client, userId, { tab }); }
    catch (error) { console.error("[slack] Home tab navigation error:", error.message); }
  });
}

export function registerHomeActions(app, { publishHome }) {
  registerHomeTabActions(app, { publishHome });
  registerComposioHomeActions(app, { publishHome: (client, userId) => publishHome(client, userId, { tab: "connections" }) });
  registerNudgeHomeActions(app, { publishHome: (client, userId) => publishHome(client, userId, { tab: "help" }) });
  registerReplyMentionsHomeActions(app, { publishHome: (client, userId) => publishHome(client, userId, { tab: "help" }) });
  registerVoiceAutoStartHomeActions(app, { publishHome: (client, userId) => publishHome(client, userId, { tab: "help" }) });
  registerHomeThreadActions(app, { publishHome });
}
