// The Activity dashboard's frame around every release page: the header with the agent's name and
// logo, the connection badge, the navigation (the pages the server admitted for this session,
// `boot.pages`), the theme switch and, on a narrow screen, the menu that folds them; then the
// page's own <main>. The same markup and classes as the server-rendered pages, so the shared
// layout.css styles both and a person moving between them sees one header.
//
// - Theme: the switch flips between light and dark; choosing what the system already shows clears
//   the override, so the page follows the system again. The choice is saved to the person's
//   account (POST /api/theme); a failed save keeps it for this page only. The window's title bar
//   colors (the theme-color meta tags) follow the page.
// - Automations: the menu item carries a red badge with how many automations need this person's
//   attention (../views/automation-attention.ts), on every page.
// - Connection: the badge follows the session's live stream. When the stream drops, the session
//   is checked; an ended session (or the stream's `access-ended`) ends the page: the badge says
//   so, the stream closes and every listener of onEnd() is told once.
import type { ActivityShellBoot } from "../contracts/boot.ts";
import { ApiError } from "../kit/api.ts";
import { h } from "../kit/dom.ts";
import type { Surface } from "../kit/page.ts";
import { mountAutomationAttention } from "../views/automation-attention.ts";
import { mountSettingsAttention } from "../views/settings-attention.ts";

// What a page says when the session it runs in has ended. Neutral: the person may have opened the
// dashboard from any chat system.
export const SESSION_ENDED = "Your session has ended. Sign in with a passkey or open the Dashboard again from your chat with the agent.";

export interface Chrome {
  // Where the page renders.
  readonly main: HTMLElement;
  readonly header: HTMLElement;
  readonly ended: boolean;
  // End the page: the session is gone (a page calls it when an API call says so).
  end(): void;
  // Told once, when the page ends.
  onEnd(listener: () => void): void;
}

export interface ChromeOptions {
  // Show the live connection badge (the pages that follow the feed); default true.
  connection?: boolean;
}

const PROBE_MS = 3000;

type Theme = "dark" | "light";

function themeSwitch(boot: ActivityShellBoot, surface: Surface) {
  const root = document.documentElement;
  const scheme = globalThis.matchMedia?.("(prefers-color-scheme: light)") ?? null;
  const button = h("button", { class: "icon-button", attrs: { id: "theme-toggle", type: "button", title: "Switch theme" }, aria: { label: "Switch theme" } },
    h("span", { class: "menu-text", aria: { hidden: true } }, "Switch theme"));
  const system = (): Theme => (scheme?.matches ? "light" : "dark");
  const effective = (): Theme => (root.dataset.theme === "light" || root.dataset.theme === "dark" ? root.dataset.theme : system());
  const paint = () => {
    // Native window controls and the standalone fallback follow the page's choice too.
    for (const id of ["app-theme-dark", "app-theme-light"]) document.getElementById(id)?.setAttribute("content", boot.themeColors[effective()]);
    const next = effective() === "dark" ? "light" : "dark";
    button.setAttribute("aria-label", `Switch to ${next} theme`);
    button.title = `Switch to ${next} theme`;
    button.dataset.theme = effective();
  };
  const save = async (saved: Theme | "system") => {
    if (saved === "system") delete root.dataset.theme; else root.dataset.theme = saved;
    paint();
    try { await surface.api.post("/api/theme", { theme: saved }); } catch { /* kept for this page; simply not remembered */ }
  };
  button.addEventListener("click", () => {
    const next: Theme = effective() === "dark" ? "light" : "dark";
    void save(next === system() ? "system" : next);
  });
  scheme?.addEventListener("change", paint);
  paint();
  return button;
}

export function mountChrome(app: Element, surface: Surface, options: ChromeOptions = {}): Chrome {
  const boot = surface.boot;
  if (!boot) throw new TypeError("The Activity chrome needs the Activity boot facts");
  const showConnection = options.connection !== false;

  const connectionText = h("span", { attrs: { id: "connection-text" } }, "Connecting…");
  const connection = h("div", { class: "connection reconnecting", attrs: { id: "connection", role: "status" } }, connectionText);
  const name = h("span", { class: "agent-name" });
  // The agent's name is data: always text.
  name.textContent = boot.agent.trim() || "ChannelGate";
  const color = /^#?[0-9a-fA-F]{6}$/.test(boot.logoColor) ? boot.logoColor.replace(/^#/, "") : "";
  const logo = h("img", { class: "agent-mark", attrs: { src: `/activity/icon.svg${color ? `?color=${color}` : ""}`, alt: "", width: 28, height: 28 }, aria: { hidden: true } });
  // The Automations item's attention badge, hidden until the count arrives.
  const attention = h("span", { class: "nav-attention", attrs: { hidden: true }, dataset: { automationAttention: "" } });
  // The Settings item's: lapsed connections and skill requests the person can decide.
  const settingsAttention = h("span", { class: "nav-attention", attrs: { hidden: true }, dataset: { settingsAttention: "" } });
  const nav = h("nav", { class: "page-nav", aria: { label: "Dashboard" } },
    boot.pages.map(page => h("a", { attrs: { href: page.href }, aria: page.current ? { current: "page" } : undefined, dataset: { view: page.view } },
      page.label, page.view === "automations" ? attention : page.view === "settings" ? settingsAttention : null)));
  const menu = h("div", { class: "page-menu", attrs: { id: "page-menu" } }, nav, themeSwitch(boot, surface));
  const toggle = h("button", { class: "icon-button nav-toggle", attrs: { id: "nav-toggle", type: "button", title: "Menu" }, aria: { expanded: false, controls: "page-menu", label: "Menu" } });
  const header = h("header", { class: "top" },
    h("div", { class: "agent" }, logo, h("div", null, name, showConnection ? connection : null)),
    menu, toggle);
  const main = h("main");
  app.replaceChildren(header, main);
  const badge = boot.pages.some(page => page.view === "automations") ? mountAutomationAttention(attention, { api: surface.api, path: "/api/automations/attention" }) : null;
  const settingsBadge = boot.pages.some(page => page.view === "settings") ? mountSettingsAttention(settingsAttention, { api: surface.api, path: "/api/settings/attention" }) : null;

  // On a narrow screen the page links and the theme switch fold into one menu button.
  const setMenu = (open: boolean) => {
    toggle.setAttribute("aria-expanded", String(open));
    if (open) header.dataset.menu = "open"; else delete header.dataset.menu;
  };
  toggle.addEventListener("click", () => setMenu(toggle.getAttribute("aria-expanded") !== "true"));
  document.addEventListener("click", event => {
    if (header.dataset.menu && !(event.target as Element | null)?.closest?.("#page-menu, #nav-toggle")) setMenu(false);
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && header.dataset.menu) { setMenu(false); toggle.focus(); }
  });

  // The connection badge and the end of the session.
  let ended = false, live = false;
  const listeners: (() => void)[] = [];
  const stops: (() => void)[] = [];
  let probe: ReturnType<typeof setTimeout> | undefined;
  const paintConnection = () => {
    connection.className = `connection ${ended ? "offline" : live ? "live" : "reconnecting"}`;
    connectionText.textContent = ended ? "Session ended" : live ? "Live updates" : "Reconnecting…";
  };
  const end = () => {
    if (ended) return;
    ended = true;
    clearTimeout(probe);
    badge?.stop();
    settingsBadge?.stop();
    for (const stop of stops.splice(0)) stop();
    paintConnection();
    for (const listener of listeners.splice(0)) {
      try { listener(); } catch (error) { console.error(error); }
    }
  };
  // A dropped stream reconnects by itself unless the session is gone: ask once it has been down a
  // moment.
  const check = () => {
    clearTimeout(probe);
    probe = setTimeout(() => {
      if (ended || live) return;
      surface.api.get("/api/boot").catch(error => {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) end();
      });
    }, PROBE_MS);
  };
  if (showConnection) {
    const up = () => { if (!ended) { live = true; paintConnection(); } };
    stops.push(surface.listen("open", up));
    stops.push(surface.listen("threads", up));
    stops.push(surface.listen("error", () => { if (!ended) { live = false; paintConnection(); check(); } }));
    stops.push(surface.listen("access-ended", end));
  }

  return {
    main, header,
    get ended() { return ended; },
    end,
    onEnd(listener) {
      if (ended) listener();
      else listeners.push(listener);
    },
  };
}
