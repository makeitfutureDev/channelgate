// Settings → General: who the dashboard belongs to, the theme, the person's reminders, summaries
// and reply mentions, starting on voice clips, and a link to manage passkeys.
//
// Starting on voice clips is offered when a chat system the person has declares it
// (`voiceClipAutoStart`), and says on which, by their declared labels. Passkeys are managed on
// their own page (`/passkeys`), which stays on the gateway's restart path. Whether each switch may
// be flipped here, and why not, is the settings layer's answer (`settings`), never a rule of ours.
import type { PersonalSettingView, UserSettings } from "../../contracts/settings.ts";
import { type Child, h } from "../../kit/dom.ts";
import { card, copy, field, isRecord, row, select, type Section, type SectionAction, type Theme, toggle } from "./parts.ts";

// One of the person's settings as the layer shows it on this page; undefined in an older answer.
export function settingView(data: UserSettings | null | undefined, key: string): PersonalSettingView | undefined {
  const views: unknown = data?.settings;
  const found = Array.isArray(views) ? views.find(view => isRecord(view) && view.key === key) : undefined;
  return isRecord(found) && typeof found.editable === "boolean" ? found as unknown as PersonalSettingView : undefined;
}

// Why the layer would refuse a change of `key` here, or "" when it may be changed.
export function heldReason(data: UserSettings | null | undefined, key: string): string {
  const view = settingView(data, key);
  return view && !view.editable ? (typeof view.reason === "string" && view.reason) || "This setting can't be changed here." : "";
}

const ROLES: Readonly<Record<string, string>> = { admin: "Administrator", member: "Approved member", unapproved: "Not approved" };
const THEMES: Readonly<Record<Theme, string>> = { system: "Match system", light: "Light", dark: "Dark" };

// The page's theme, as the switch in the header and this select both set it.
export function currentTheme(): Theme {
  const theme = document.documentElement.dataset.theme;
  return theme === "light" || theme === "dark" ? theme : "system";
}

// The switches, as the settings layer names them.
const TOGGLE_KEYS = { nudges: "personal.nudges", followupDigests: "personal.followupDigests", replyMentions: "personal.replyMentions", voiceAutoStart: "personal.voiceAutoStart" } as const;

const flip = (action: string): SectionAction => (page, event) => page.send({ action, enabled: event.data.enabled === "true" });

export const general: Section = {
  view({ data, state, boot, platforms, locked }) {
    const account = card("Account", "Who this dashboard belongs to.",
      row(data.account.name || data.account.id, `${ROLES[data.account.role] ?? "Member"} · ${data.account.id}`));
    const appearance = card("Appearance", "Saved to your account, so every dashboard session uses it.",
      field("Theme", select("theme", ["system", "light", "dark"], state.theme, THEMES, { disabled: state.ended, action: "theme" })),
      copy("The app logo color is shared by everyone on this gateway. An administrator can change it in gateway Settings → Appearance."),
      data.account.role === "admin" ? h("a", { class: "settings-button", attrs: { href: "/settings#set-appearance" } }, "Change app logo color") : null);

    const general = data.general;
    // An On/Off row; a switch the layer holds is shown disabled, with the layer's words.
    const onOff = (on: boolean, action: keyof typeof TOGGLE_KEYS): Child[] => {
      const why = heldReason(data, TOGGLE_KEYS[action]);
      return [toggle(on, action, locked || Boolean(why)), why ? h("p", { class: "settings-copy", dataset: { held: action } }, why) : null];
    };
    const reminders = card("Quiet-thread reminders", "When the agent answers you and the thread stays quiet, it mentions you there once after the reminder window. Applies in every channel and DM.",
      onOff(Boolean(general.nudges), "nudges"));
    const schedule = general.followupDigestSchedule ?? { available: true, hours: [], timeZone: "" };
    const slots = (Array.isArray(schedule.hours) ? schedule.hours : []).map(hour => `${String(hour).padStart(2, "0")}:00`).join(" and ");
    const digests = card("Pending-decision summaries",
      `A direct message listing every thread where the agent is waiting on your decision${slots ? `, sent at ${slots}${schedule.timeZone ? ` (${schedule.timeZone})` : ""}` : ""}. Only sent when something is waiting. /pending still shows the list on demand.`,
      schedule.available === false ? copy("An administrator turned these summaries off for the whole gateway, so none are sent right now.") : null,
      onOff(Boolean(general.followupDigests), "followupDigests"));
    const mentions = card("Mention me in replies", "Automatically mention you when delivering your replies in channels and group conversations. Follows you across conversations; direct messages never need a mention.",
      onOff(Boolean(general.replyMentions), "replyMentions"));
    const reach = platforms.labelsWith("voiceClipAutoStart");
    const voiceStart = reach ? h("section", { class: "settings-card", dataset: { card: "voice-auto-start" } },
      h("h2", null, "Start on voice clips in agent threads"),
      copy("When you reply with a voice clip in a thread where the agent answered last, it starts without an @mention or reaction. Never on top-level messages or in direct messages, never when the clip mentions someone, and never when another agent spoke after it."),
      h("p", { class: "settings-copy", dataset: { reach: "" } }, `Works on ${reach}.`),
      onOff(Boolean(general.voiceAutoStart), "voiceAutoStart")) : null;
    const keys = card("Passkeys", "Sign back in to this dashboard without opening a new link from your chat with the agent.",
      h("a", { class: "settings-button", attrs: { href: `${boot.base}/passkeys` } }, "Manage passkeys"));
    return [account, appearance, reminders, digests, mentions, voiceStart, keys];
  },
  actions: {
    nudges: flip("nudges"),
    followupDigests: flip("followupDigests"),
    replyMentions: flip("replyMentions"),
    voiceAutoStart: flip("voiceAutoStart"),
    async theme(page, event) {
      const saved: Theme = event.value === "light" || event.value === "dark" ? event.value : "system";
      const root = document.documentElement;
      if (saved === "system") delete root.dataset.theme; else root.dataset.theme = saved;
      // Native window controls and the standalone fallback follow the page's choice too.
      const effective = saved === "system" ? (globalThis.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark") : saved;
      for (const id of ["app-theme-dark", "app-theme-light"]) document.getElementById(id)?.setAttribute("content", page.boot.themeColors[effective]);
      page.set({ theme: saved });
      try { await page.api.post("/api/theme", { theme: saved }); } catch { /* kept for this page; simply not remembered */ }
    },
  },
};
