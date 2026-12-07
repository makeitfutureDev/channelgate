// Generated from ui/activity/pages/activity.ts by npm run build:ui.
// Activity: the dashboard's home, the person's own conversations on every chat system they use.
// The feed (../feed/compose.ts: the table with its filters, groups, columns, pins, comments,
// completion, paging and live stream, the subscription meters and, when voice calls are on, the
// Call panel and its button) inside the Activity chrome. Nothing else lives here, so this page's
// entry is the one switch between this page and the server-rendered one: a release without it
// serves the server-rendered feed again.
//
// A launch link that names a conversation (`?call=<channel>[&thread=<ts>]`) opens the Call panel
// bound to it; the server decided that target (boot.voice.callTarget, only when voice calls are on
// and the session may call there), and a call still starts only when Start is pressed.
import { activitySurface } from "../../kit/page.js";
import { mountChrome } from "../chrome.js";
import { mountFeed } from "../feed/compose.js";
const surface = activitySurface();
const app = document.getElementById("cg-app");
if (!app)
    throw new Error("The page has no #cg-app");
const chrome = mountChrome(app, surface);
const feed = mountFeed(chrome, surface);
const target = surface.boot?.voice?.callTarget ?? null;
if (feed.call && target?.channelId)
    void feed.call.open({ channelId: target.channelId, threadTs: target.threadTs || "" });
