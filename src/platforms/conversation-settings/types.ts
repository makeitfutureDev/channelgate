// The shapes the conversation settings engine works in (./engine.ts). The engine draws a card
// through the caller's own card vocabulary (`SettingsCardUi`, the chat system's kit) and passes
// the elements it gets back through untouched; the chat system sends them as they are or converts
// them. State, submitted data and the stored record are what the chat system and the stores hand
// over, so they stay open records here.
import type { ChannelSettings } from "../../config/channel-settings.ts";
import type { SettingsDoorContext } from "./door.ts";

/** A conversation's stored record as the engine reads it: the declared settings, and the fields of
 * a record the declared shape leaves out (connection lists, email accounts, environment). */
export type Meta = ChannelSettings & Record<string, any>;
/** What a card action submitted: the action's own data and the card's inputs, as sent. */
export type ActionData = Record<string, any>;
/** One card element as the caller's kit drew it, or one the engine adds inline (an input row). */
export type CardElement = Record<string, any>;
/** The state a settings card carries between its actions (the chat system stores it opaquely). */
export type SettingsState = Record<string, any>;
/** A conversation member as the chat system's roster lists them. */
export interface Member { id: string; name?: string; email?: string; [key: string]: unknown }
/** A choice as a control offers it: the engine's own lists carry `label`, a few `title`. */
export interface CardChoice { value: unknown; label?: unknown; title?: unknown }

/** The card vocabulary a chat system hands the engine (Teams: msteams/settings.js teamsSettingsUi). */
export interface SettingsCardUi {
  text(value: unknown): CardElement;
  heading(value: unknown): CardElement;
  execute(title: string, verb: string, data?: Record<string, unknown>, associatedInputs?: string): CardElement;
  buttons(actions: CardElement[]): CardElement;
  choice(id: string, label: string, value: unknown, choices: CardChoice[]): CardElement;
  input(id: string, label: string, value?: unknown): CardElement;
}

/** One page's content: its rows, the card's own actions, and (a settings window) its Save area. */
export interface PageContent { body: CardElement[]; actions?: CardElement[]; save?: Record<string, unknown> }

/**
 * The chat system's card around the engine's pages. The engine decides what a page holds; the kit
 * draws the card it sits in, the navigation between pages and a confirmation card.
 */
export interface SettingsCardKit {
  ui(stateId: string): SettingsCardUi;
  /** The pages as one row of buttons. */
  navigation(tabs: CardElement[], ui: SettingsCardUi): CardElement;
  /** The settings card: its rows (title, intro, navigation, notice, page) and the page's actions. */
  card(body: CardElement[], actions: CardElement[]): unknown;
  /** The card that asks before a destructive change. */
  confirmation(body: CardElement[], actions: CardElement[]): unknown;
}

/**
 * A private settings window that stages changes and saves each section once (Teams' `batch`):
 * it draws its own pages and takes the actions it stages before the engine's own handlers.
 */
export interface SettingsWindow {
  build(ctx: SettingsContext, stateId: string, ui: SettingsCardUi): Promise<unknown>;
  /** True when the window took the action (staged, applied or discarded it). */
  handle(action: string, data: ActionData, ctx: SettingsContext): Promise<boolean>;
}

/** A page as a surface lists it: [id, title, the shared page that renders it, the slice of that page]. */
export type SettingsPage = readonly [string, string, string?, string?];

/** A settings card's context (./engine.ts createSettingsContext): who it answers to, and their roles as last read. */
export interface SettingsContext extends SettingsDoorContext {
  state: SettingsState;
  connector: any;
  source: string;
  surfaceLabel: string;
  kit: SettingsCardKit | null;
  listMembers: (() => Promise<Member[]>) | null;
  isHumanMember: ((member: Member) => boolean) | null;
  publicCredentials: boolean;
  pages: readonly SettingsPage[] | null;
  renderPage: ((page: string, ctx: SettingsContext, ui: SettingsCardUi) => Promise<PageContent | null> | PageContent | null) | null;
  batch: SettingsWindow | false;
  entry: { slug: string; name?: string; [key: string]: unknown };
  meta: Meta;
  isShared: boolean;
  members?: Member[];
  namedMembersNote?: string;
  confirmed?: boolean;
  authorize(): Promise<SettingsContext>;
  /** The audited write of the conversation's record (config/channel-settings-service.ts). */
  patch(updater: Partial<Meta> | ((current: Meta, fresh: SettingsContext) => Partial<Meta>)): Promise<Meta>;
}
