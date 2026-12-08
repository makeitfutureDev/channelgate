// The Activity page's door to ONE conversation's setup (Activity → Channels): its variables, its
// connections, what it runs on by default and who may use and manage it. Mounted by activity.js at
//
//   GET  /:id/api/channels                                 the conversations the person may set up
//   GET  /:id/api/channels/:channelId                      what one of them is set up with (masked)
//   POST /:id/api/channels/:channelId                      one change { action, … } → { channel, notice }
//   GET  /:id/api/channels/:channelId/members              its current members, for the people lists
//   GET  /:id/api/channels/:channelId/apps                 the shared application accounts (read only)
//   GET  /:id/api/channels/:channelId/settings[/options]   the settings layer's views and choices
//   GET  /:id/api/channels/:channelId/settings/shown       the stored runtime fields a form was filled from
//   POST /:id/api/channels/:channelId/settings             a settings-layer change
//
// This file decides nothing about who may change what. It supplies the three facts a door
// supplies and nothing else:
//   - who is acting: the account the signed-in person holds on the conversation's chat system
//     (their own, or the one an administrator linked), as the page's conversation check returns
//     it. Nothing in a request names an account;
//   - the page's admission: the signed-in session and that account's own access to the
//     conversation, proved before anything is read and again, from nothing, right before a write;
//   - its surface: private, with no line posted in the conversation (like a chat system's own
//     private Settings window; the change is in the audit log).
// The rules are the ones every other door asks: the settings layer for what a conversation runs
// on, its mode and options, and who may use and manage it (src/gateway/settings/); the
// conversation settings engine's own writes for variables, the shared connections, the catalog's
// connections and mailboxes (src/platforms/conversation-settings/); `canManage` for the
// conversation's own servers. A conversation that shares another one's setup is never written
// here: its setup is changed in the conversation that owns it.
//
// Nothing that is read back is a secret's value, and a refusal never repeats what was typed.
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { assertValidEnvName, assertValidEnvValue, listChannelEnv, patchChannelEnv as patchChannelEnvJs } from "../config/channel-env.js";
import type { ChannelSettings } from "../config/channel-settings.ts";
import { getEmailAccountsEnabled } from "../config/settings.js";
import { getChannelMeta, getUsers } from "../config/store.js";
import { channelSetupView, isLiveMember, rolesOf, setupChannels, type OpenedConversation } from "../gateway/channels-view.ts";
import { loadComposioInventory } from "../gateway/composio-inventory.js";
import { oneConnectionList } from "../gateway/connection-selection.ts";
import { removeChannelCustomMcp, saveChannelCustomMcp as saveChannelCustomMcpJs } from "../gateway/custom-mcp-store.js";
import { canManage as canManageJs } from "../gateway/modes.js";
import { conversationRuntimeStored } from "../gateway/settings/runtime.ts";
import type { DoorContext, SettingTarget } from "../gateway/settings/types.ts";
import { handleCatalogAction } from "../platforms/conversation-settings/catalog.ts";
import { createSettingsContext } from "../platforms/conversation-settings/engine.ts";
import type { SettingsContext } from "../platforms/conversation-settings/types.ts";
import type { PersonAccess } from "../platforms/conversation-surface.ts";
import { platformOfConversation } from "../platforms/ids.js";
import { liveConnector } from "../platforms/live.js";
import { conversationMemberRoster } from "../platforms/member-roster.ts";
import { logEvent } from "../util/logger.js";
import { settingsRoutes, type SettingsApiService } from "./settings-api.ts";

type Session = { ownerId: string };
type Meta = ChannelSettings & Record<string, any>;
const patchChannelEnv = patchChannelEnvJs as (env: unknown, change: { set?: Record<string, unknown>; remove?: string; actor: string }) => Meta["env"];
const saveChannelCustomMcp = saveChannelCustomMcpJs as (slug: string, server: Record<string, unknown>, options: { actor: string; authorize: () => Promise<void> }) => Promise<unknown>;
const canManage = canManageJs as (meta: Meta, roles: { authorId: string; isAdminUser: boolean; isApprovedUser: boolean }) => boolean;

/** What the Activity router hands over: its own session and conversation checks. */
export interface ActivityChannelsPage {
  /** The signed-in session of this request and the default chat system's client; throws `{ status }`. */
  context(req: Request): Promise<{ session: Session; client: unknown }>;
  /** A write names the page's origin and the session's own token. */
  csrfOk(req: Request, session: Session): boolean;
  /** The person's Activity access on their own chat system. */
  access(session: Session, client: unknown): Promise<PersonAccess>;
  /** The conversation, opened as the account the person holds on its chat system; throws `{ status: 403 }`. */
  conversation(access: PersonAccess, ownerId: string, channelId: string): Promise<OpenedConversation>;
  unavailable(res: Response, status?: number): unknown;
}

export interface ActivityChannelsDeps {
  service?: SettingsApiService;
  /** The conversation's current members (src/platforms/member-roster.ts). */
  roster?: (channelId: string) => Promise<{ members: Record<string, any>[]; complete: boolean; notes: string[] }>;
  /** The shared application accounts of a conversation (src/gateway/composio-inventory.js). */
  inventory?: (input: { kind: "channel"; id: string; record: Record<string, unknown> }) => Promise<unknown>;
}

const NO_ACCESS = "You no longer have access to this conversation.";
const SHARED = (name: string) => `This conversation shares the setup of ${name}. Change it there.`;
const MANAGERS_ONLY = "Only this conversation's managers or an admin can change its own servers.";
const NOT_SAVED = "That change couldn't be saved. Check the fields and your permissions, then try again.";
const SETTINGS_ROUTE = /^\/settings(?:\/(options|shown))?\/?$/;
const statusOf = (error: unknown): number => {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 401 || status === 403 ? status : 503;
};

/** A refusal the person can act on: shown beside the form that caused it. */
class Refused extends Error {
  status: number;
  field: string;
  constructor(message: string, field = "", status = 400) { super(message); this.status = status; this.field = field; }
}
const refuse = (message: string, field = "", status = 400): never => { throw new Refused(message, field, status); };
const str = (value: unknown, max = 4096): string => (typeof value === "string" ? value.trim().slice(0, max) : "");

// The engine's and the stores' refusals name rules, never values. One that repeats a write-only
// value the person typed (a token, a key, a password) is replaced rather than reflected.
const WRITE_ONLY = ["value", "token", "composioToken", "makeToolboxKey", "imapPassword", "smtpPassword"];
function safeRefusal(error: unknown, body: Record<string, unknown>): string {
  const message = String((error as Error | null)?.message || "");
  const typed = WRITE_ONLY.map((key) => (typeof body[key] === "string" ? (body[key] as string).trim() : "")).filter((value) => value.length >= 3);
  const safe = message && message.length <= 300 && !/[\r\n]/.test(message) && !typed.some((value) => message.includes(value));
  return safe ? message : NOT_SAVED;
}

const ACTIONS = ["variable.save", "variable.remove", "mcp.save", "mcp.remove", "connections.save", "connections.remove", "catalog.toggle", "email.save", "email.remove"] as const;
type Action = typeof ACTIONS[number];
const EMAIL_FIELDS = ["name", "address", "displayName", "imapHost", "imapPort", "imapUser", "imapPassword", "smtpHost", "smtpPort", "smtpUser", "smtpPassword"] as const;

export function activityChannels(page: ActivityChannelsPage, deps: ActivityChannelsDeps = {}): RequestHandler {
  const router = Router({ mergeParams: true });
  const roster = deps.roster || ((channelId: string) => {
    const platform = platformOfConversation(channelId);
    return conversationMemberRoster(channelId, { platform, connector: liveConnector(platform) });
  });
  const inventory = deps.inventory || (loadComposioInventory as NonNullable<ActivityChannelsDeps["inventory"]>);

  // Only a stored conversation has a setup (the run API's own channel is not one), and only an
  // account in its live member list sees or changes it, whatever kind of conversation it is.
  const admitted = async (opened: OpenedConversation): Promise<OpenedConversation> => {
    if ((opened.entry as { synthetic?: unknown }).synthetic || !await isLiveMember(opened.access, opened.entry)) throw Object.assign(new Error("Conversation denied"), { status: 403 });
    return opened;
  };
  // The session, then the conversation as the account the person holds there. Every read starts
  // here; a write starts here and proves it again before it stores anything.
  const open = async (req: Request) => {
    const { session, client } = await page.context(req);
    const opened = await admitted(await page.conversation(await page.access(session, client), session.ownerId, String(req.params.channelId || "")));
    return { session, opened };
  };
  // The same session and the same account in the same conversation, asked again from nothing.
  const again = async (req: Request, session: Session, opened: OpenedConversation): Promise<OpenedConversation> => {
    try {
      const now = await page.context(req);
      if (now.session !== session) throw new Error("Activity session changed");
      const fresh = await admitted(await page.conversation(await page.access(now.session, now.client), now.session.ownerId, opened.entry.channelId));
      if (fresh.userId !== opened.userId || fresh.entry.slug !== opened.entry.slug) throw new Error("Conversation changed");
      return fresh;
    } catch { throw Object.assign(new Error(NO_ACCESS), { status: 403 }); }
  };
  const fail = (res: Response, error: unknown) => page.unavailable(res, statusOf(error));

  router.get("/", async (req: Request, res: Response) => {
    try {
      const { session, client } = await page.context(req);
      const channels = await setupChannels(await page.access(session, client), session.ownerId);
      await page.context(req);
      res.json({ channels });
    } catch (error) { fail(res, error); }
  });

  // ── The settings layer: what the conversation runs on, its mode and options, its access ──────
  const resolved = new WeakMap<Request, { target: SettingTarget; door: DoorContext }>();
  const layer = settingsRoutes(async (req) => {
    const held = resolved.get(req);
    if (!held) throw Object.assign(new Error("Conversation denied"), { status: 403 });
    return held;
  }, deps.service, { scopes: ["channel"] });
  router.use("/:channelId", async (req: Request, res: Response, next: NextFunction) => {
    const route = SETTINGS_ROUTE.exec(req.path);
    if (!route || (req.method !== "GET" && req.method !== "POST") || (req.method === "POST" && route[1])) return next();
    // The service's routes run in a router of their own, which hides this mount's parameters: the
    // page's checks read the session id from this view of the request, now and at the write.
    const outer = Object.create(req, { params: { value: Object.freeze({ ...req.params }) } }) as Request;
    try {
      const { session, opened } = await open(outer);
      if (req.method === "POST" && !page.csrfOk(req, session)) return void page.unavailable(res, 403);
      const slug = opened.entry.slug;
      if (route[1] === "shown") return void res.json({ expected: conversationRuntimeStored(await getChannelMeta(slug) as ChannelSettings | null) });
      // The checks above are this request's own proof; every later one starts from nothing.
      let proved = true;
      const admission = async (): Promise<void> => {
        if (proved) { proved = false; return; }
        await again(outer, session, opened);
      };
      resolved.set(req, {
        target: { channelId: opened.entry.channelId, slug },
        door: { door: "activity", source: "activity", surface: "private", actor: { accountId: opened.userId, principal: "person", trusted: true }, admission },
      });
    } catch (error) { return void fail(res, error); }
    layer(req, res, (error?: unknown) => (error ? void fail(res, error) : next()));
  });

  // ── What one conversation is set up with ─────────────────────────────────────────────────────
  router.get("/:channelId", async (req: Request, res: Response) => {
    try {
      const { opened } = await open(req);
      const channel = await channelSetupView(opened);
      await page.context(req);
      res.json({ channel });
    } catch (error) { fail(res, error); }
  });

  router.get("/:channelId/members", async (req: Request, res: Response) => {
    try {
      const { opened } = await open(req);
      const meta = (await getChannelMeta(opened.entry.slug)) as Meta | null;
      if (meta?.isDM) return void res.json({ members: [], complete: true, notes: [] });
      let listed;
      try { listed = await roster(opened.entry.channelId); } catch (error) {
        // A chat system that cannot list its members says why; the lists stay as they are stored.
        const known = (error as { statusCode?: unknown } | null)?.statusCode;
        return void res.status(typeof known === "number" ? known : 502).json({ error: typeof known === "number" ? String((error as Error).message) : "The members of this conversation couldn't be listed right now." });
      }
      const users = await getUsers() as Record<string, { approved?: boolean; isAdmin?: boolean }>;
      await page.context(req);
      // Who is a ChannelGate user and who an admin is for the person who picks from the list: a
      // manager. Anyone else gets the names of the people the stored lists already name to them.
      const manager = canManage(meta || {}, await rolesOf(opened.userId));
      const named = new Set<string>(["allowedUsers", "excludedUsers", "managers"].flatMap((key) => {
        const list = (meta as Record<string, unknown> | null)?.[key];
        return Array.isArray(list) ? list.map(String) : [];
      }));
      // A row that is not selectable (a group, a member the gateway cannot match yet) never
      // carries approval flags: its id is not a gateway identity.
      const known = (member: Record<string, any>) => (manager && member.selectable !== false ? users[member.id] : null);
      res.json({
        complete: listed.complete !== false, notes: manager && Array.isArray(listed.notes) ? listed.notes : [],
        members: listed.members.filter((member) => manager || named.has(String(member.id))).map((member) => ({ id: String(member.id), name: String(member.name || member.id),
          selectable: member.selectable !== false, note: manager ? String(member.note || "") : "",
          approved: Boolean(known(member)?.approved || known(member)?.isAdmin), admin: Boolean(known(member)?.isAdmin) })),
      });
    } catch (error) { fail(res, error); }
  });

  router.get("/:channelId/apps", async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    try {
      const { opened } = await open(req);
      const meta = (await getChannelMeta(opened.entry.slug)) as Meta | null;
      const record = { ...opened.entry, ...meta, isDM: Boolean(meta?.isDM || opened.entry.isDM || opened.entry.type === "im") };
      const answer = await inventory({ kind: "channel", id: opened.entry.channelId, record });
      await page.context(req);
      res.json(answer);
    } catch (error) { fail(res, error); }
  });

  // ── One change ───────────────────────────────────────────────────────────────────────────────
  // The conversation settings engine's context for this person: `authorize` is the page's own
  // admission, and `patch` the audited write that asks it and the conversation's access again
  // inside the write's transaction.
  const engine = async (req: Request, session: Session, opened: OpenedConversation): Promise<SettingsContext> => {
    const meta = (await getChannelMeta(opened.entry.slug)) as Meta | null;
    if (!meta) throw new Refused("This conversation isn't registered with the gateway yet.", "", 404);
    const state = { message: { userId: opened.userId, conversationId: opened.entry.channelId }, entry: opened.entry, meta, sharedSettings: false, sessionKey: "" };
    const ctx = createSettingsContext(state, {
      source: "activity",
      authorize: async () => {
        const fresh = await again(req, session, opened);
        return { entry: fresh.entry, meta: (await getChannelMeta(fresh.entry.slug)) as Meta };
      },
    });
    await ctx.authorize();
    return ctx;
  };

  async function change(ctx: SettingsContext, action: Action, body: Record<string, unknown>): Promise<string> {
    const slug = ctx.entry.slug, actor = ctx.ownerId;
    const link = ctx.meta.workspaceLink as { name?: unknown; slug?: unknown } | undefined;
    if (link) refuse(SHARED(String(link.name || link.slug || "another conversation")), "", 409);
    const record = (type: string, details: Record<string, unknown>) => logEvent(type, { channel: ctx.channelId, slug, actor, via: "activity_channels", ...details });
    switch (action) {
      case "variable.save": {
        let name = "";
        try { name = assertValidEnvName(body.name) as string; } catch (error) { refuse((error as Error).message, "name"); }
        if (typeof body.value !== "string" || !body.value) refuse("Enter a value.", "value");
        try { assertValidEnvValue(body.value); } catch (error) { refuse((error as Error).message, "value"); }
        // A replaced value keeps its type and allowed servers; a new one is hidden unless the
        // person says it must be readable (a password or connection string used outside HTTPS).
        // Decided on the record the write stores over, so a variable added meanwhile keeps its own.
        let exists = false;
        await ctx.patch((current) => {
          exists = (listChannelEnv(current) as { name: string }[]).some((entry) => entry.name === name);
          const set = exists ? { name, value: body.value } : { name, value: body.value, exposure: body.readable === true ? "readable" : "hidden" };
          return { env: patchChannelEnv(current.env, { set, actor }) };
        });
        await record("channel_env_set", { name });
        return exists ? `Replaced ${name}. The old value stops working now.` : `Added ${name}. It reaches the next run here.`;
      }
      case "variable.remove": {
        const name = str(body.name, 80);
        if (!(listChannelEnv(ctx.meta) as { name: string }[]).some((entry) => entry.name === name)) refuse(`${name || "That variable"} no longer exists.`);
        await ctx.patch((current) => ({ env: patchChannelEnv(current.env, { remove: name, actor }) }));
        await record("channel_env_removed", { name });
        return `Removed ${name}.`;
      }
      case "mcp.save":
      case "mcp.remove": {
        // The conversation's own servers reach every run here: a manager's call, asked of the
        // roles the engine just read and again before the write.
        const manager = (fresh: SettingsContext) => canManage(fresh.meta as Meta, { authorId: fresh.ownerId, isAdminUser: fresh.userIsAdmin === true, isApprovedUser: fresh.userIsApproved === true });
        if (!manager(ctx)) refuse(MANAGERS_ONLY, "", 403);
        const name = str(body.name, 80);
        if (action === "mcp.remove") {
          if (!name) refuse("Choose a server.");
          if (!manager(await ctx.authorize())) refuse(MANAGERS_ONLY, "", 403);
          await removeChannelCustomMcp(slug, name, { actor });
          return `Removed ${name.toLowerCase()}. Runs here stop receiving it, including any in progress.`;
        }
        const authType = body.authType === undefined ? undefined : str(body.authType, 20);
        if (authType !== undefined && !["bearer", "composio"].includes(authType)) refuse("Choose Bearer token or Composio consumer key.", "authType");
        await saveChannelCustomMcp(slug, { name, url: str(body.url, 2048), token: str(body.token, 8192), authType }, {
          actor, authorize: async () => { if (!manager(await ctx.authorize())) refuse(MANAGERS_ONLY, "", 403); },
        });
        return `Saved ${name.toLowerCase()}. Its tools reach the next run here.`;
      }
      case "connections.save": {
        const fields = Object.fromEntries(["composioToken", "composioTokenLabel", "makeToolboxUrl", "makeToolboxKey"].filter((key) => typeof body[key] === "string").map((key) => [key, body[key]]));
        // An empty address keeps the stored toolbox, so one key can be replaced on its own.
        await handleCatalogAction("settings.connections.save", { ...fields, makeToolboxUrl: str(body.makeToolboxUrl, 2048) || ctx.meta.makeToolboxUrl || "" }, ctx);
        return "Saved. The shared connections reach the next run here.";
      }
      case "connections.remove":
        await handleCatalogAction("settings.connections.remove", { connection: str(body.connection, 20) }, ctx);
        return "Removed. Runs here stop receiving it.";
      case "catalog.toggle":
        await handleCatalogAction("settings.cloud.toggle", { engine: oneConnectionList().id, key: str(body.key, 400), activate: body.on === true }, ctx);
        return body.on === true ? "Switched on. It reaches the next run here." : "Switched off.";
      case "email.save":
      case "email.remove": {
        if (!getEmailAccountsEnabled()) refuse("Email accounts are turned off on this gateway.");
        if (action === "email.remove") {
          await handleCatalogAction("settings.email.remove", { emailScope: "channel", name: str(body.name, 80) }, ctx);
          return `Removed email account ${str(body.name, 80).toLowerCase()}.`;
        }
        const fields = Object.fromEntries(EMAIL_FIELDS.map((key) => [key, typeof body[key] === "string" ? (body[key] as string).slice(0, 1024) : ""]));
        await handleCatalogAction("settings.email.save", { emailScope: "channel", ...fields }, ctx);
        return `Email account ${str(body.name, 80).toLowerCase()} saved (IMAP and SMTP logins verified).`;
      }
      default:
        return refuse("Unknown change.");
    }
  }

  router.post("/:channelId", async (req: Request, res: Response) => {
    let session: Session, opened: OpenedConversation;
    try {
      ({ session, opened } = await open(req));
      if (!page.csrfOk(req, session)) return void page.unavailable(res, 403);
    } catch (error) { return void fail(res, error); }
    const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
    const action = body.action as Action;
    if (!ACTIONS.includes(action)) return void res.status(400).json({ error: "Unknown change.", field: "" });
    try {
      const ctx = await engine(req, session, opened);
      const notice = await change(ctx, action, body);
      const fresh = await again(req, session, opened);
      res.json({ channel: await channelSetupView(fresh), notice });
    } catch (error) {
      const status = (error as { status?: unknown } | null)?.status;
      if (error instanceof Refused) return void res.status(error.status).json({ error: error.message, field: error.field });
      if (status === 401 || status === 403) return void page.unavailable(res, status);
      // A refusal of the change itself (a rule of the engine or of a store), in its own words.
      res.status(400).json({ error: safeRefusal(error, body), field: "" });
    }
  });

  return router;
}
