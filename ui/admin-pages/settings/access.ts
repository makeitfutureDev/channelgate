// Settings → Access & security and Admin access, ported from the admin shell (public/index.html
// markup, public/app.js paint/read). The Admin access card is the shell's own self-saving identity
// card (public/admin-access.js: accounts, passkeys, linked chat identities), mounted by the shell
// into the card element this section owns; it never marks the page as edited.
//
// The default channel access is a declared field (./fields.ts declaredField), painted and read from
// its key's declaration, the schema's once the page has read it. The trusted bot apps keep their
// chip editor with its own entry box.
import { h } from "../../kit/dom.ts";
import type { SettingsContext, SettingsSection } from "./context.ts";
import { byId, chipEditor, declaredField, declaredGroup, setting } from "./fields.ts";

export function accessSection(ctx: SettingsContext): SettingsSection {
  const access = declaredField(setting("defaultChannelAccess", { kind: "choice", values: ["approved", "admins", "none"] }), {
    id: "set-channel-access",
    label: "Who can use the bot in a new channel",
    options: [
      { value: "approved", label: "Approved members already in the channel + admins (default)" },
      { value: "admins", label: "Admins only" },
      { value: "none", label: "Locked — nobody until you name members" },
    ],
    fallback: "approved",
    hint: "Only admins and approved users can ever use the bot. “Locked” blocks admins too until they are named on the channel's members list.",
  });
  const group = declaredGroup(ctx, [access]);
  const element = h("section", { class: "setsec", attrs: { id: "set-access" }, dataset: { sec: "access", group: "Administration" }, aria: { labelledby: "set-access-h" } },
    h("header", { class: "setsec-head" }, h("h3", { attrs: { id: "set-access-h" } }, "Access & security")),
    h("article", { class: "setcard" },
      h("h4", null, "Default channel access"),
      h("p", { class: "desc" }, "Applies when the bot joins a new channel."),
      access.element),
    h("article", { class: "setcard" },
      h("h4", null, "Trusted bot apps"),
      h("p", { class: "desc" },
        ctx.host.chat?.trustedApps ?? "Allow listed bot apps to trigger runs on behalf of approved users. Messages still require a bot mention."),
      h("div", { class: "chips", dataset: { chipFor: "set-trusted-apps" } },
        h("input", { class: "chip-input", attrs: { type: "text", placeholder: "add app ID…" }, aria: { label: "Add trusted bot app ID" } })),
      h("input", { attrs: { id: "set-trusted-apps", type: "hidden" } })));

  const trusted = byId(element, "set-trusted-apps");
  const chips = chipEditor(element.querySelector<HTMLElement>(".chips")!, trusted, ctx.markDirty);
  return {
    sec: "access",
    element,
    declared: group.fields,
    paint(s) {
      group.paint(s);
      trusted.value = (Array.isArray(s.trustedBotApps) ? s.trustedBotApps : []).join(", ");
      chips.render();
    },
    read: () => ({ trustedBotApps: trusted.value, ...group.read() }),
  };
}

export function adminAccessSection(ctx: SettingsContext): SettingsSection & { load(): Promise<unknown> } {
  const card = h("div", { class: "setcard admin-access-card", attrs: { id: "admin-access" } });
  const element = h("section", { class: "setsec", attrs: { id: "set-admin-access" }, dataset: { sec: "admin-access", group: "Administration" }, aria: { labelledby: "set-admin-access-h" } },
    h("header", { class: "setsec-head" }, h("h3", { attrs: { id: "set-admin-access-h" } }, "Admin access")),
    card);
  const load = () => Promise.resolve(ctx.host.adminAccess?.(card));
  return {
    sec: "admin-access",
    element,
    load,
    // The card can change when chat discovers the first admin or a user's role changes: refresh it
    // on each visit, independently of any unsaved edit on the page.
    shown() { void load().catch(() => {}); },
  };
}
