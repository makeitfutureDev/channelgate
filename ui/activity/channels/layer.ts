// What the Channels page shares when it draws settings of the settings layer (its Models and
// Access parts): one request helper and one row. The page decides nothing: every row is a view the
// server sent (its value, its choices, and why it cannot be changed when it cannot), and a save
// sends only what the person moved.
import type { ThreadSettingOption, ThreadSettingView } from "../../contracts/thread-settings.ts";
import { type Api, ApiError } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";

export type LayerView = ThreadSettingView & { group?: string; description?: string; detail?: string };
export type Answer = { status: number; data: Record<string, any> };

export const isRecord = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null && !Array.isArray(value);
export const text = (value: unknown): string => (typeof value === "string" ? value : "");
export const GONE = "You no longer have access to this conversation. Reload the page, or open a new dashboard link from your chat with the agent.";

// An option's `locked` and `card` are kept only as the server's own `true`.
export const optionsOf = (value: unknown): ThreadSettingOption[] => (Array.isArray(value) ? value : [])
  .filter((option): option is ThreadSettingOption => isRecord(option) && typeof option.value === "string")
  .map(option => ({
    value: option.value, label: text(option.label) || option.value,
    ...(text(option.note) ? { note: text(option.note) } : {}),
    ...(option.locked === true ? { locked: true as const } : {}),
    ...(option.card === true ? { card: true as const } : {}),
  }));

export const viewsOf = (value: unknown): LayerView[] => (isRecord(value) && Array.isArray(value.settings) ? value.settings : [])
  .filter((view): view is LayerView => isRecord(view) && typeof view.key === "string" && Boolean(view.key));

export function settingsPath(channelId: string, path = "", query: Record<string, string> = {}): string {
  const pairs = Object.entries({ scope: "channel", ...query }).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&");
  return `/api/channels/${encodeURIComponent(channelId)}/settings${path}?${pairs}`;
}

// One request; a refusal is read by its status and body like an answer.
export async function ask(api: Api, channelId: string, path = "", query: Record<string, string> = {}, body?: unknown): Promise<Answer> {
  try {
    const data = body === undefined ? await api.get(settingsPath(channelId, path, query)) : await api.post(settingsPath(channelId, path, {}), body);
    return { status: 200, data: isRecord(data) ? data : {} };
  } catch (error) {
    if (error instanceof ApiError) return { status: error.status, data: isRecord(error.body) ? error.body : {} };
    throw error;
  }
}

export const refusalText = (answer: Answer, otherwise: string): string => text(answer.data.refusal?.text) || text(answer.data.error)
  || (answer.status === 401 || answer.status === 403 ? GONE : otherwise);

export interface RowChoice { value: string; label: string; note?: string; locked?: true; card?: true }

const choiceText = (choice: RowChoice): string => (choice.locked ? `${choice.label} (current)`
  : choice.card ? `${choice.label} (needs an approval${choice.note ? `; ${choice.note}` : ""})` : choice.label);

export interface RowInput {
  view: Pick<LayerView, "key" | "label" | "editable" | "reason">;
  value: string;
  choices: readonly RowChoice[];
  action: string;
  disabled?: boolean;
  // Words under a control that can be changed.
  hint?: string;
  // The layer's refusal naming this setting.
  refused?: string;
}

/**
 * One choice as the server shows it. A view that cannot be changed shows its value and the
 * server's reason instead of a control; otherwise a select (a `locked` option shown, never
 * choosable again; a `card` option with its note).
 */
export function settingRow({ view, value, choices, action, disabled = false, hint = "", refused = "" }: RowInput): HTMLElement {
  const id = `channel-setting-${view.key.replace(/\./g, "-")}`;
  let control: Child;
  let under = hint;
  if (!view.editable) {
    control = h("output", { class: "settings-output", attrs: { id }, dataset: { setting: view.key } }, choices.find(choice => choice.value === value)?.label ?? value);
    under = text(view.reason);
  } else {
    control = h("select", { class: "settings-input", attrs: { id, disabled }, dataset: { action, setting: view.key } },
      choices.map(choice => h("option", { attrs: { value: choice.value, selected: choice.value === value, disabled: choice.locked === true } }, choiceText(choice))));
  }
  return h("div", { class: "settings-field channel-setting", dataset: { key: view.key } },
    h("label", { class: "settings-label", attrs: { for: id } }, text(view.label) || view.key),
    control,
    under ? h("span", { class: "settings-hint" }, under) : null,
    refused ? h("span", { class: "settings-error", attrs: { role: "alert" } }, refused) : null);
}
