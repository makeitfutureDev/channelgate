// The reply menu, defined once for every chat system: the buttons that ride under an answer
// (📂 Files · 🔑 Variables · ⚙️ Settings, 📊 Dashboard and, while the gateway offers voice calls,
// 📞 Call, then one 📄 button per workspace file the answer named; a post an automation makes leads
// with ⏰ Automation, which opens that automation's settings), their labels, their order, which
// of them answer with the clicker's own private sign-in link, the typed commands a connection
// without clicks lists instead (`/automation <id>` for ⏰ Automation), and the one seal their
// buttons carry.
//
// Each chat system draws the menu in its own way: Slack's footer (slack/footer.js) takes the kinds
// and labels from here and keeps its own action ids; Teams (msteams/reply-menu.js) and Google Chat
// (googlechat/reply-menu.js) draw `replyMenu(...)`'s card and put each button's sealed data on it.
//
// Reply-menu buttons hold no server-side state: they must keep working on old replies and across
// restarts. A Teams or Google Chat button carries its kind (`k`), the native conversation it was
// posted in (`c`), the session (`t`), the requester (`u`, "" for an automation post) and the file or
// folder it opens, or the automation (`p`), sealed with card-action-seal.ts under the gateway's one card key over the
// action, the conversation (namespaced, as the envelope names it) and those fields. Buttons posted
// before that key sealed `[k, c, t, u, p]` under a key per chat system; `verifyMenuAction` still
// accepts them. A verified button proves only that this gateway made it for that conversation: the
// caller compares `conversationId` with the conversation its verified envelope names, refuses a
// requester-bound kind to anyone but the requester, and every window it opens re-applies the
// clicker's own live authorization. Dashboard, Call and Automation answer whoever clicked, with a
// link for their OWN account when that account may talk in the conversation (gateway/dashboard-launch.ts,
// replyButtonAccess); the requester a button names decides nothing for those three.
import { sealCardAction, verifyCardAction } from "./card-action-seal.ts";
import { qualifyConversationId } from "../platforms/ids.js";
import { uiActionButton, uiCard, type UiActionButton, type UiCard } from "../platforms/ui-intent.ts";

// `model` opens the session model picker (Google Chat's /model launcher); it is never on a reply.
export const MENU_KINDS = Object.freeze(["files", "secrets", "settings", "file", "model", "dashboard", "call", "automation"] as const);
export type MenuKind = typeof MENU_KINDS[number];
/** The three buttons every menu carries, in this order. */
export const FIXED_MENU_KINDS = Object.freeze(["files", "secrets", "settings"] as const);
/** The kinds whose click answers with the clicker's own private Activity sign-in link. */
export const LAUNCH_KINDS = Object.freeze(["automation", "dashboard", "call"] as const);
export const MAX_MENU_FILE_BUTTONS = 3;
export const MENU_LABELS = Object.freeze({ automation: "⏰ Automation", files: "📂 Files", secrets: "🔑 Variables", settings: "⚙️ Settings", dashboard: "📊 Dashboard", call: "📞 Call" });
export const menuFileLabel = (name: string): string => `📄 ${name}`;
// What a connection without clicks lists in place of each button. ⏰ Automation's typed twin names
// the automation (`/automation <id>`, gateway/chat-home.ts), so it works wherever it is typed in the
// conversation, the post's own thread or not.
const TYPED = Object.freeze({ files: "Files: /files", secrets: "Variables: /secrets", settings: "Settings: /settings", dashboard: "Dashboard: /dashboard", call: "Call: /call" });
const typedAutomation = (id: string) => `Automation: /automation ${id}`;
const typedFile = (relative: string) => `📄 /sendfile ${relative}`;
// The fields a menu seal covers beside the action and the conversation.
const SEALED_FIELDS = Object.freeze(["k", "t", "u", "p"]);

export interface ReplyMenuFile { name: string; relative: string }
/** What a delivery asks for (platforms/ingest.js replyMenu): the native conversation and who asked. */
export interface ReplyMenu {
  conversationId: string;
  sessionKey?: string;
  authorId?: string;
  dashboard?: boolean;
  call?: boolean;
  files?: ReplyMenuFile[] | null;
  /** The automation that made this post: its ⏰ Automation button leads the menu. */
  automationId?: string;
  /** ⏰ Automation alone (a reminder, a failure notice posted outside the run thread). */
  automationOnly?: boolean;
}
export interface MenuActionData { k: string; c: string; t: string; u: string; p: string; s: string }
export interface VerifiedMenuAction { kind: MenuKind; conversationId: string; sessionKey: string; authorId: string; relative: string; automationId?: string }
export interface ReplyMenuButton {
  kind: MenuKind;
  action: string;
  label: string;
  /** Automation, Dashboard or Call: answered with the clicker's own sign-in link, never a window of the conversation. */
  launch: boolean;
  /** The sealed data the chat system puts on the button. */
  data: MenuActionData;
}

const isKind = (kind: string): kind is MenuKind => (MENU_KINDS as readonly string[]).includes(kind);
const isLaunch = (kind: string) => (LAUNCH_KINDS as readonly string[]).includes(kind);
const text = (value: unknown) => (typeof value === "string" ? value : "");
// The id an automation button may carry: a schedule id (config/schedules.js), bounded.
export const AUTOMATION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const automationOf = (menu: Pick<ReplyMenu, "automationId"> | null | undefined) => (AUTOMATION_ID.test(text(menu?.automationId)) ? text(menu?.automationId) : "");

/**
 * The kinds a reply's menu offers, in their order: ⏰ Automation first on an automation's post,
 * then the fixed three, then Dashboard and Call where the turn asked for them. `automationOnly`
 * leaves ⏰ Automation alone.
 */
export function replyMenuKinds(menu: Pick<ReplyMenu, "dashboard" | "call" | "automationId" | "automationOnly"> | null | undefined): MenuKind[] {
  const automation: MenuKind[] = automationOf(menu) ? ["automation"] : [];
  if (menu?.automationOnly === true) return automation;
  return [...automation, ...FIXED_MENU_KINDS, ...(["dashboard", "call"] as const).filter((kind) => menu?.[kind] === true)];
}

// A button's name in a sentence: its label without the emoji.
const MENU_NAMES: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(Object.entries(MENU_LABELS).map(([kind, label]) => [kind, label.replace(/^\S+\s+/, "")])));

/**
 * The sentence `/menu` posts its menu under on a chat system that draws `replyMenu(...)`: the
 * buttons of THIS menu, named from the same kinds the menu is drawn from (Call only while the
 * gateway offers voice calls).
 */
export function replyMenuSentence(menu: Pick<ReplyMenu, "dashboard" | "call" | "automationId" | "automationOnly"> | null | undefined): string {
  return `Menu for this session: ${replyMenuKinds(menu).map((kind) => MENU_NAMES[kind] || kind).join(", ")}.`;
}

/** The file buttons a reply carries: the first few files the answer named. */
export const menuFiles = (menu: ReplyMenu | null | undefined): ReplyMenuFile[] => (menu?.files || []).slice(0, MAX_MENU_FILE_BUTTONS);

// One button's data. `p` is the file a file button opens, the folder a files launcher opens on, or
// the automation an Automation button opens.
export function menuActionData({ platform, kind, conversationId, sessionKey = "", authorId = "", relative = "", automationId = "" }:
  { platform: string; kind: string; conversationId: string; sessionKey?: string; authorId?: string; relative?: string; automationId?: string }): MenuActionData {
  if (!isKind(kind) || !conversationId) throw new Error("A menu button needs a kind and conversation.");
  if (kind === "automation" && !AUTOMATION_ID.test(String(automationId || ""))) throw new Error("An automation button needs its automation.");
  const c = String(conversationId);
  const p = kind === "file" || kind === "files" ? String(relative || "") : kind === "automation" ? String(automationId) : "";
  const fields = { k: kind, t: String(sessionKey || ""), u: String(authorId || ""), p };
  const { s } = sealCardAction(`menu.${kind}`, qualifyConversationId(platform, c), fields);
  return { k: fields.k, c, t: fields.t, u: fields.u, p: fields.p, s };
}

// → the button's fields, or null for anything this gateway did not make as a `kinds` menu button
// of `platform`: a seal under the card key over the namespaced conversation, or a retired
// per-chat-system seal over the native one. The caller still compares `conversationId` with its
// envelope's native conversation.
export function verifyMenuAction(action: unknown, data: Record<string, unknown> | null | undefined,
  { platform, kinds = MENU_KINDS }: { platform: string; kinds?: readonly string[] }): VerifiedMenuAction | null {
  const kind = String(action || "").replace(/^menu\./, "");
  if (!isKind(kind) || !kinds.includes(kind) || !data || typeof data !== "object" || data.k !== kind) return null;
  const native = text(data.c);
  if (!native) return null;
  const verified = verifyCardAction(`menu.${kind}`, qualifyConversationId(platform, native), data,
    { fields: SEALED_FIELDS, nativeConversationId: native });
  if (!verified) return null;
  const { t, u, p } = verified.fields;
  if (kind === "automation") {
    if (!AUTOMATION_ID.test(text(p))) return null;
    return { kind, conversationId: native, sessionKey: text(t), authorId: text(u), relative: "", automationId: text(p) };
  }
  return { kind, conversationId: native, sessionKey: text(t), authorId: text(u), relative: text(p) };
}

/** The typed commands a connection whose clicks never arrive lists in place of the buttons. */
export function replyMenuTypedLines(menu: ReplyMenu | null | undefined): string[] {
  if (!menu?.conversationId) return [];
  const typed = replyMenuKinds(menu).map((kind) => (kind === "automation" ? typedAutomation(automationOf(menu)) : TYPED[kind as keyof typeof TYPED])).filter(Boolean).join(" · ");
  return [...(typed ? [typed] : []), ...(menu.automationOnly === true ? [] : menuFiles(menu).map((file) => typedFile(file.relative)))];
}

/** The typed twins of the launch buttons alone (Automation, Dashboard, Call): what a card another feature drew lists for them where clicks never arrive. */
export function replyMenuLaunchLines(menu: ReplyMenu | null | undefined): string[] {
  if (!menu?.conversationId) return [];
  const typed = replyMenuKinds(menu).filter(isLaunch).map((kind) => (kind === "automation" ? typedAutomation(automationOf(menu)) : TYPED[kind as keyof typeof TYPED])).filter(Boolean).join(" · ");
  return typed ? [typed] : [];
}

// The menu of one reply: its buttons with their sealed data, in order (the kinds, then the files),
// and the same menu as a card of the neutral model, whose plain text is the stats line and the typed
// commands (the text rung of a connection without clicks).
export function replyMenu({ platform, footer = "", menu = null }: { platform: string; footer?: string; menu?: ReplyMenu | null }):
  { card: UiCard; buttons: ReplyMenuButton[]; lines: string[] } {
  const buttons: ReplyMenuButton[] = [];
  if (menu?.conversationId) {
    const base = { platform, conversationId: menu.conversationId, sessionKey: menu.sessionKey || "", authorId: menu.authorId || "" };
    for (const kind of replyMenuKinds(menu)) {
      buttons.push({ kind, action: `menu.${kind}`, label: MENU_LABELS[kind as keyof typeof MENU_LABELS], launch: isLaunch(kind),
        data: menuActionData({ ...base, kind, automationId: kind === "automation" ? automationOf(menu) : "" }) });
    }
    for (const file of menu.automationOnly === true ? [] : menuFiles(menu)) {
      buttons.push({ kind: "file", action: "menu.file", label: menuFileLabel(file.name), launch: false, data: menuActionData({ ...base, kind: "file", relative: file.relative }) });
    }
  }
  const lines = replyMenuTypedLines(menu);
  const stats = String(footer || "");
  const actions: UiActionButton[] = buttons.map((button, index) => uiActionButton({ action: button.action, label: button.label,
    ...(button.launch ? {} : { opens: "dialog" as const }), data: button.kind === "file" ? { k: "file", n: String(index) } : { k: button.kind } }));
  const card = uiCard({ title: "ChannelGate", text: [stats, ...lines].filter(Boolean).join("\n") || "ChannelGate",
    body: stats ? [{ kind: "text", md: stats }] : [], actions });
  return { card, buttons, lines };
}

export const replyMenuCard = (input: { platform: string; footer?: string; menu?: ReplyMenu | null }): UiCard => replyMenu(input).card;
