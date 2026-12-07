// The Activity page's door to the settings layer (src/gateway/settings/), for ONE thread of the
// signed-in person: what it runs on (harness, license, model, effort), and what the conversation
// the thread is in runs on by default. Mounted by activity.js at
//
//   GET  /:id/api/conversations/:channelId/settings?thread=<thread>           what the page may show
//   GET  /:id/api/conversations/:channelId/settings/options?thread=<thread>   one setting's choices
//   GET  /:id/api/conversations/:channelId/settings/shown?thread=<thread>     the stored values a form was filled from
//   POST /:id/api/conversations/:channelId/settings?thread=<thread>           change
//
// Every route is reached through a thread the person takes part in, the conversation's default
// included (`scope=channel`): who may change either is the layer's one rule, and the thread is
// where the line about a changed default is posted and whose own choices such a change resets.
//
// The first, second and fourth are the settings service's own JSON routes (./settings-api.ts);
// this file is the page's whole contribution to them and decides nothing about a setting:
//   - who is acting: the account the signed-in person holds on the conversation's chat system
//     (their own, or the one an administrator linked), as the page's conversation check returns
//     it. Nothing in a request names an account;
//   - the page's admission: the signed-in session, that account's own access to the
//     conversation and the person's part in the thread, proved before the service is asked and
//     again, from nothing, when the service asks directly before it writes;
//   - its surface: private (only the signed-in person sees the page), with one line posted in the
//     thread after a change, because the people in the thread do not see this page.
// A change is accepted while the thread works: the running request finishes on what it started
// with (the door hands the service no lane, so nothing is refused as busy).
//
// `shown` is the one read of this file: the thread's four stored rows or, with `scope=channel`,
// the conversation's own four stored fields, which the page sends back as `expected` so a form
// filled before somebody else changed them is refused as stale instead of overwriting that
// change. The service's views do not carry the stored values.
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { ChannelSettings } from "../config/channel-settings.ts";
import { getChannelMeta } from "../config/store.js";
import { conversationRuntimeStored } from "../gateway/settings/runtime.ts";
import type { DoorContext, SettingTarget } from "../gateway/settings/types.ts";
import { threadRuntimeRows } from "../gateway/thread-engine.js";
import { settingsRoutes, type SettingsApiService } from "./settings-api.ts";

type Session = object;
/** What the Activity router hands over: its own session, conversation and thread checks. */
export interface ActivitySettingsPage {
  /** The signed-in session of this request and the default chat system's client; throws `{ status }`. */
  context(req: Request): Promise<{ session: Session; client: unknown }>;
  /** A write names the page's origin and the session's own token. */
  csrfOk(req: Request, session: Session): boolean;
  /** The conversation, opened as the account the person holds on its chat system; throws `{ status: 403 }`. */
  conversation(session: Session, client: unknown, channelId: string): Promise<{ entry: { slug: string }; userId: string }>;
  /** Passes only while the person takes part in the thread and the session is still valid; throws `{ status }`. */
  thread(req: Request, client: unknown, session: Session, channelId: string, threadKey: string): Promise<unknown>;
  unavailable(res: Response, status?: number): unknown;
}

const NO_ACCESS = "You no longer have access to this thread.";
const ROUTE = /^\/settings(?:\/(options|shown))?\/?$/;
const statusOf = (error: unknown): number => {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 401 || status === 403 ? status : 503;
};

export function activityThreadSettings(page: ActivitySettingsPage, service?: SettingsApiService): RequestHandler {
  const resolved = new WeakMap<Request, { target: SettingTarget; door: DoorContext }>();
  // A thread and its conversation's default only: a person's own settings have their own page
  // (GET and POST /:id/api/settings), and a change made here is said in the thread.
  const routes = settingsRoutes(async (req) => {
    const held = resolved.get(req);
    if (!held) throw Object.assign(new Error("Thread denied"), { status: 403 });
    return held;
  }, service, { scopes: ["thread", "channel"] });

  return async (req: Request, res: Response, next: NextFunction) => {
    const route = ROUTE.exec(req.path);
    if (!route || (req.method !== "GET" && req.method !== "POST") || (req.method === "POST" && route[1])) return next();
    const channelId = String(req.params.channelId || ""), threadKey = req.query.thread;
    if (typeof threadKey !== "string" || !threadKey || threadKey.length > 200) return void page.unavailable(res, 400);
    // The service's routes run in a router of their own, which hides this mount's parameters: the
    // page's checks read the session id from this view of the request, now and at the write.
    const outer = Object.create(req, { params: { value: Object.freeze({ ...req.params }) } }) as Request;
    try {
      const { session, client } = await page.context(outer);
      if (req.method === "POST" && !page.csrfOk(req, session)) return void page.unavailable(res, 403);
      const opened = await page.conversation(session, client, channelId);
      await page.thread(outer, client, session, channelId, threadKey);
      const target: SettingTarget = { channelId, slug: opened.entry.slug, sessionKey: threadKey };
      if (route[1] === "shown") {
        if (req.query.scope !== "channel") return void res.json({ expected: threadRuntimeRows(opened.entry.slug, threadKey) });
        return void res.json({ expected: conversationRuntimeStored(await getChannelMeta(opened.entry.slug) as ChannelSettings | null) });
      }

      // The checks above are this request's own proof; every later one starts from nothing.
      let proved = true;
      const admission = async (): Promise<void> => {
        if (proved) { proved = false; return; }
        try {
          const now = await page.context(outer);
          if (now.session !== session) throw new Error("Activity session changed");
          const again = await page.conversation(now.session, now.client, channelId);
          if (again.userId !== opened.userId || again.entry.slug !== opened.entry.slug) throw new Error("Conversation changed");
          await page.thread(outer, now.client, now.session, channelId, threadKey);
        } catch { throw new Error(NO_ACCESS); }
      };
      resolved.set(req, {
        target,
        door: { door: "activity", source: "activity", surface: "private", announce: true, actor: { accountId: opened.userId, principal: "person", trusted: true }, admission },
      });
    } catch (error) {
      return void page.unavailable(res, statusOf(error));
    }
    routes(req, res, (error?: unknown) => (error ? void page.unavailable(res, statusOf(error)) : next()));
  };
}
