// A person's own on/off preferences on the card settings of Microsoft Teams and Google Chat: the
// rows come from the settings layer (src/gateway/settings/personal.ts), so a card shows what the
// layer lets this door show, and a click is the layer's change of the clicking person's record.
// A card posted into a space (or one that refuses credentials) is a SHARED surface: it shows no
// secret, and the layer refuses one there; the toggles are no secret and work on either.
import { personalDoor } from "../gateway/personal-settings.ts";
import { PERSONAL_TOGGLES } from "../gateway/settings/personal.ts";
import { describeSettings } from "../gateway/settings/service.ts";
import type { DoorContext, SettingView } from "../gateway/settings/types.ts";

/** What a card settings context carries that this door reads. */
export interface PersonalCardContext { ownerId?: string; source?: string; isShared?: boolean; publicCredentials?: boolean }
/** The card's own vocabulary (src/platforms/conversation-settings/types.ts SettingsCardUi). */
export interface PersonalCardUi {
  heading(text: string): unknown;
  text(text: string): unknown;
  execute(title: string, action: string, data?: Record<string, unknown>, associatedInputs?: string): unknown;
  buttons(actions: unknown[]): unknown;
}

export const PERSONAL_TOGGLE_ACTION = "settings.personal.toggle";

export function personalCardDoor(ctx: PersonalCardContext, authorize: () => Promise<unknown> = async () => undefined): DoorContext {
  return personalDoor({ door: "menu", source: ctx.source || "teams_settings", accountId: String(ctx.ownerId || ""),
    surface: ctx.isShared || ctx.publicCredentials ? "shared" : "private", admission: async () => { await authorize(); } });
}

const state = (view: SettingView): string => `${view.effective === true ? "on" : "off"}${view.inheritedFrom === "gateway" ? " (the gateway's default)" : ""}`;

/** The heading, one line per preference and one button each; nothing when the layer shows none. */
export async function personalSettingsCardRows(ctx: PersonalCardContext, ui: PersonalCardUi): Promise<unknown[]> {
  if (!ctx.ownerId) return [];
  let views: SettingView[] = [];
  try {
    views = await describeSettings({}, personalCardDoor(ctx), { scope: "person", keys: [...PERSONAL_TOGGLES] });
  } catch { return []; }
  if (!views.length) return [];
  const buttons = views.filter((view) => view.editable).map((view) =>
    ui.execute(`${view.effective === true ? "Turn off" : "Turn on"}: ${view.label}`, PERSONAL_TOGGLE_ACTION, { setting: view.key, enabled: view.effective !== true }, "none"));
  return [ui.heading("My preferences"), ...views.map((view) => ui.text(`${view.label}: ${state(view)}. ${view.description}`)), ...(buttons.length ? [ui.buttons(buttons)] : [])];
}
