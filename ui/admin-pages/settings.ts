// The admin dashboard's Settings page (/settings) on the kit: the category navigation and search,
// Chat connections, the general sections (Messages, Calls, Appearance, Schedules & reminders), Apps &
// integrations, Agent defaults, Engine licenses, Access & security, Admin access, License & usage,
// Chat operating manual (its own endpoint, outside the settings form: ./settings/guide.ts) and
// Gateway & runtime (public address, container runtime, bulk resets, the daemon restart), with
// the one global Save.
//
// The page reads GET /api/settings (and the user directory, for the testers picker) and saves with
// PUT /api/settings. A save that changes the default license first counts the threads that would
// move (GET /api/engine-licenses/<id>/default-preview) and asks; the Save bar then says what moved. Save sends only the fields this admin changed against what the page was last
// painted from, with the version it was painted from: a 409 means somebody else wrote settings in
// between, so nothing was saved, and the page repaints from the refusal's representation and names
// what moved. Write-only values (license key, Gemini key, container Claude token) arrive as has and
// last four only; the eye fetches one value through the dashboard's own re-check (POST
// /api/secrets/reveal, from the shell), and a typed value is sent only when typed.
//
// At mount the page also reads GET /api/settings/schema, the gateway settings table's declaration
// of each key the form writes (never a value). The declared fields (./settings/fields.ts
// declaredField) follow it: their range, a secret's listing paths and clear flag, and the
// "Takes effect after a restart" note of a key that counts only after a restart. Without it (a
// daemon older than the route) each section's own declarations stand. A save whose answer lists
// `restartNeeded` names those settings on the Save bar, with a link to System › Restart daemon.
//
// Nothing here names a chat system: the admin shell declares each chat system's connection card and
// supplies that wording (context.ts SettingsChatCopy). The license manager, the default license
// picker and the model lists are the shell's too while its conversation editor shares them
// (SettingsEnginesHost).
import type { Surface } from "../kit/page.ts";
import type { DefaultLicensePreview } from "../contracts/subscriptions.ts";
import { h, svg } from "../kit/dom.ts";
import { plural } from "../kit/format.ts";
import { markClean, markDirty as holdForReload } from "../kit/release.ts";
import { accessSection, adminAccessSection } from "./settings/access.ts";
import { agentSection } from "./settings/agent.ts";
import { connectionsSection } from "./settings/connections.ts";
import type { AdminSettingsHost, DialogOptions, Form, SettingDescriptor, Settings, SettingsContext, SettingsSection } from "./settings/context.ts";
import { changedSettingKeys, diffSettingsPayload } from "./settings/diff.ts";
import { enginesSection } from "./settings/engines.ts";
import { disarmClear, schemaIndex } from "./settings/fields.ts";
import { appearanceSection, automationSection, callsSection, messagingSection } from "./settings/general.ts";
import { guideSection } from "./settings/guide.ts";
import { integrationsSection } from "./settings/integrations.ts";
import { licenseSection } from "./settings/license.ts";
import { createNavigation } from "./settings/navigation.ts";
import { systemSection } from "./settings/system.ts";

export type { AdminSettingsHost } from "./settings/context.ts";

// The category order.
export const SECTION_ORDER = ["connection", "messaging", "calls", "integrations", "appearance", "agent", "engine-licenses",
  "automation", "access", "admin-access", "license", "guide", "system"] as const;

// Live parts of the settings answer: they move on their own and are nobody's edit. The shell adds
// its chat-system parts (SettingsChatCopy.liveKeys).
export const NON_VALUE_KEYS = ["ok", "stale", "code", "error", "platforms", "engines", "settingsVersion", "restartNeeded", "workspaceSync", "defaultLicense"] as const;

// The Save bar's line after a save that changed settings that count only after a restart: their
// labels on this page (a key another page edits is named as it is), or "" when there are none.
export function restartWaitText(answer: unknown, titles: ReadonlyMap<string, string>): string {
  const names = answer && typeof answer === "object" ? (answer as { restartNeeded?: unknown }).restartNeeded : null;
  const list = (Array.isArray(names) ? names : []).filter((name): name is string => typeof name === "string" && name !== "");
  return list.length ? `Waiting for a restart: ${list.map(name => titles.get(name) || name).join(", ")}.` : "";
}

// The question before a save that changes the default license, with the preview's count of the
// threads that follow the default (null: the gateway did not count them).
export function defaultLicenseQuestion(name: string, count: number | null): string {
  const keep = "Channels with their own license and pinned threads keep theirs.";
  if (count === null) return `Threads that follow the default move to ${name} with their next message, with their history carried over. ${keep}`;
  if (count === 0) return `No existing thread moves. New threads that follow the default start on ${name}. ${keep}`;
  return `${plural(count, "thread")} that ${count === 1 ? "follows" : "follow"} the default ${count === 1 ? "moves" : "move"} to ${name} with ${count === 1 ? "its" : "their"} next message, with ${count === 1 ? "its" : "their"} history carried over. ${keep}`;
}

// What a saved default-license change moved, for the Save bar ("" when the save changed no default).
export function defaultLicenseMoved(answer: unknown): string {
  if (!answer || typeof answer !== "object") return "";
  const { threadsMoving, notMoved } = answer as { threadsMoving?: unknown; notMoved?: unknown };
  if (typeof notMoved === "string" && notMoved) return ` · ${notMoved}`;
  const count = typeof threadsMoving === "number" && Number.isFinite(threadsMoving) ? Math.max(0, Math.floor(threadsMoving)) : 0;
  return count ? ` · ${plural(count, "thread")} ${count === 1 ? "moves on its" : "move on their"} next message` : " · no existing thread moves";
}

// The keys a save that only moves the default carries (the shell sends the pool beside the license).
const DEFAULT_ONLY_KEYS: ReadonlySet<string> = new Set(["engine", "enginePool"]);

export interface MountedAdminSettings {
  // Read the settings again and repaint (the first read is already under way at mount).
  reload(): Promise<void>;
  // The view is shown again.
  shown(): void;
  choose(sec: string, options?: { hash?: boolean; scroll?: boolean }): void;
  reveal(target: Element | null | undefined, title?: string): void;
  enter(hash: string): void;
  setLegacyKeyAvailable(present: unknown): void;
  markDirty(): void;
  dirty(): boolean;
  // A write the page did not make moved the settings version from `from` to `to`: a draft painted
  // from `from` stays saveable.
  advanceVersion(from: unknown, to: unknown): void;
  unmount(): void;
}

const searchIcon = () => svg("svg", { class: "setsearch-icon", attrs: { viewBox: "0 0 16 16", width: "15", height: "15", fill: "none", stroke: "currentColor", "stroke-width": "1.6" }, aria: { hidden: "true" } },
  svg("circle", { attrs: { cx: "7", cy: "7", r: "4.6" } }),
  svg("path", { attrs: { d: "m10.6 10.6 3.4 3.4" } }));
const clearIcon = () => svg("svg", { attrs: { viewBox: "0 0 16 16", width: "13", height: "13", fill: "none", stroke: "currentColor", "stroke-width": "1.8" }, aria: { hidden: "true" } },
  svg("path", { attrs: { d: "m4 4 8 8M12 4l-8 8" } }));

export function mountAdmin(root: Element, surface: Surface, host: AdminSettingsHost = {}): MountedAdminSettings {
  const { api } = surface;
  const view = root as HTMLElement;

  // ── The frame: search bar, category navigation, body and the one Save. ──────────────────────
  const input = h("input", { attrs: { id: "settings-search", type: "search", placeholder: "Search settings…", autocomplete: "off", spellcheck: "false" }, aria: { label: "Search settings", controls: "settings-results" } });
  const kbd = h("kbd", { class: "setsearch-kbd", attrs: { id: "settings-search-kbd" } }, "/");
  const clear = h("button", { class: "setsearch-clear", attrs: { type: "button", id: "settings-search-clear", hidden: true }, aria: { label: "Clear search" } }, clearIcon());
  const picker = h("select", { attrs: { id: "settings-category" }, aria: { label: "Settings category" } });
  const toolbar = h("header", { class: "setbar", attrs: { id: "settings-bar" } },
    h("h2", null, "Settings"),
    h("div", { class: "setsearch" }, searchIcon(), input, kbd, clear),
    picker);
  const nav = h("nav", { class: "setnav", attrs: { id: "settings-nav" }, aria: { label: "Settings categories" } });
  const count = h("h3", { attrs: { id: "settings-result-count", role: "status" } });
  const results = h("div", { attrs: { id: "settings-results" } });
  const panel = h("div", { attrs: { id: "settings-search-panel", hidden: true } }, count, results);
  const emptyQuery = h("strong", { attrs: { id: "settings-no-results-q" } });
  const emptyClear = h("button", { class: "linkish", attrs: { type: "button", id: "settings-no-results-clear" } }, "Clear search");
  const empty = h("p", { class: "setnoresults", attrs: { id: "settings-no-results", hidden: true } }, "No settings match ", emptyQuery, ". ", emptyClear);
  const body = h("div", { class: "setbody", attrs: { id: "settings-body" } });
  const dirtyMsg = h("span", { class: "msg clean", attrs: { id: "settings-dirty-msg" } }, "All changes saved");
  const savedMsg = h("span", { class: "saved", attrs: { id: "settings-saved" } });
  const save = h("button", { attrs: { id: "save-settings" } }, "Save changes");
  const restartText = h("span", { attrs: { id: "settings-restart-text" } });
  const restartLink = h("button", { class: "linkish", attrs: { type: "button", id: "settings-restart-link" } }, "System › Restart daemon");
  const restartWait = h("span", { class: "restart-wait", attrs: { id: "settings-restart-needed", role: "status", hidden: true } }, restartText, " ", restartLink);
  const page = h("div", { class: "setpage" },
    toolbar,
    h("div", { class: "setlayout" }, nav, h("div", { class: "setcontent" }, panel, empty, body)));
  view.replaceChildren(
    page,
    h("div", { class: "savebar settings-savebar" }, dirtyMsg, h("span", { class: "spacer" }), restartWait, savedMsg, save));

  // ── State: the paint the next Save is compared against. ─────────────────────────────────────
  let isDirty = false;
  let baseline: Form = {};
  let snapshot: Settings = {};
  let version = "";
  // An edited page is not idle: a revoked release shows the blocking banner instead of reloading
  // the edits away, and reloads once they are saved or repainted.
  function markDirty() {
    if (isDirty) return;
    isDirty = true;
    holdForReload(page);
    dirtyMsg.textContent = "Unsaved changes";
    dirtyMsg.classList.remove("clean");
  }
  // A repaint from stored values is the clean point. #settings-saved belongs to the save handler.
  function clearDirty() {
    isDirty = false;
    dirtyMsg.textContent = "All changes saved";
    dirtyMsg.classList.add("clean");
    markClean(page);
  }

  const noDialog = async () => false;
  let sections: SettingsSection[] = [];
  // The schema's declarations, by key (empty until read, and when it could not be).
  let schema: ReadonlyMap<string, SettingDescriptor> = new Map();
  const ctx: SettingsContext = {
    api,
    host,
    markDirty,
    dirty: () => isDirty,
    confirm: (options: DialogOptions) => (host.confirm ?? noDialog)(options),
    info: (options: DialogOptions) => (host.info ?? noDialog)(options),
    reveal: field => host.reveal?.(field) ?? null,
    declared: name => schema.get(name) ?? null,
    licensed(l) {
      for (const section of sections) section.licensed?.(l);
      host.licensePainted?.(l);
    },
  };

  // ── Sections. ──────────────────────────────────────────────────────────────────────────────
  const license = licenseSection(ctx);
  const system = systemSection(ctx);
  const adminAccess = adminAccessSection(ctx);
  const own: Record<string, SettingsSection> = {
    connection: connectionsSection(ctx, text => { savedMsg.textContent = text; }),
    messaging: messagingSection(ctx),
    calls: callsSection(ctx),
    integrations: integrationsSection(ctx),
    appearance: appearanceSection(ctx),
    agent: agentSection(ctx),
    "engine-licenses": enginesSection(ctx),
    automation: automationSection(ctx),
    access: accessSection(ctx),
    "admin-access": adminAccess,
    license,
    guide: guideSection(ctx),
    system,
  };
  for (const sec of SECTION_ORDER) body.append(own[sec].element);
  sections = SECTION_ORDER.map(sec => own[sec]);

  const navigation = createNavigation(
    { view, toolbar, body, nav, picker, input, kbd, clear, panel, count, results, empty, emptyQuery, emptyClear },
    { openDestination: href => host.openDestination?.(href), chatKeywords: host.chat?.connectionKeywords },
  );

  // A feature card shows its fields only while its switch is on; a field that needs another
  // setting shows only while that one is on. The engine license cards follow the shell's switches.
  // The element of this id inside the page's body.
  const inBody = <T extends HTMLElement = HTMLElement>(id: string | undefined) => {
    const found = id ? document.getElementById(id) : null;
    return found && body.contains(found) ? found as T : null;
  };
  const elementOf = (target: EventTarget | null) => (target instanceof Node && target.nodeType === Node.ELEMENT_NODE ? target as Element : null);

  function refreshFeatureCards() {
    for (const card of body.querySelectorAll<HTMLElement>("[data-feature-toggle]")) {
      const toggle = inBody<HTMLInputElement>(card.dataset.featureToggle);
      if (!toggle) continue;
      const state = card.querySelector(".setcard-state");
      if (state) state.textContent = toggle.checked ? "On" : "Off";
      const fields = card.querySelector<HTMLElement>(".feature-fields");
      if (fields) fields.hidden = !toggle.checked;
    }
    for (const fields of body.querySelectorAll<HTMLElement>("[data-requires-setting]")) {
      const toggle = inBody<HTMLInputElement>(fields.dataset.requiresSetting);
      if (toggle) fields.hidden = !toggle.checked;
    }
    host.refreshFeatureCards?.();
  }

  // Any edit in the body marks the page as edited, except a filter box (a view action) and a
  // control that saves through its own request.
  const exempt = [".checks-filter", host.selfSaving || ".admin-access-card"].join(", ");
  const onEdit = (event: Event) => {
    const target = elementOf(event.target);
    if (target && body.contains(target) && !target.closest(exempt)) markDirty();
  };
  view.addEventListener("input", onEdit);
  view.addEventListener("change", onEdit);
  body.addEventListener("change", event => {
    if (elementOf(event.target)?.matches("input[type=checkbox]")) refreshFeatureCards();
  });
  // Guide links can point to a control in another category.
  body.addEventListener("click", event => {
    const link = elementOf(event.target)?.closest<HTMLAnchorElement>('a[href^="#set-"]');
    if (!link || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const target = inBody(link.hash.slice(1));
    if (!target) return;
    event.preventDefault();
    if (target.matches(".setsec")) navigation.choose(target.dataset.sec ?? "");
    else navigation.reveal(target);
  });

  function readForm(): Form {
    const form: Form = {};
    for (const section of sections) Object.assign(form, section.read?.());
    return form;
  }

  // Paint a settings answer: the shell's state first (the directory the testers picker reads, the
  // engine manifests and license switches the engine controls read), then the sections. Nothing pending survives a repaint: an armed clear or a typed
  // write-only value belongs to a save that already happened or, after a refused one, never will.
  function paint(settings: Settings, users: unknown) {
    host.paint?.(settings, users);
    for (const section of sections) section.paint?.(settings);
    clearDirty();
    for (const button of body.querySelectorAll(".clear-tok.armed")) disarmClear(button);
    navigation.setLegacyKeyAvailable(settings.hasApiKey);
    snapshot = settings;
    version = settings?.settingsVersion ? String(settings.settingsVersion) : "";
    refreshFeatureCards();
    // What this paint put on the page: Save sends the difference against it, so a field nobody
    // touched here is never re-asserted over another writer's newer value.
    baseline = readForm();
  }

  // The schema is read once per mount; a daemon without the route (or a failed read) leaves the
  // sections' own declarations in place.
  let schemaRead: Promise<void> | null = null;
  let latestRead = 0;
  async function load() {
    const read = ++latestRead;
    schemaRead ??= api.get<unknown>("/api/settings/schema").then(answer => { schema = schemaIndex(answer); }, () => {});
    const [settings, users] = await Promise.all([
      api.get<Settings>("/api/settings"),
      api.get<unknown>("/api/users").catch(() => null),
      schemaRead,
    ]);
    if (read !== latestRead) return;
    // The form is now interactive. A license write must read a new manifest even while
    // the initial license, access and health panels are still loading.
    initial = null;
    paint(settings, users);
    await Promise.all([license.load(), adminAccess.load(), system.loadHealth()]);
    await host.loaded?.();
  }
  // The first read starts at mount. Share it with the shell until its settings are painted.
  let initial: Promise<void> | null = load();
  initial.then(() => { initial = null; }, () => { initial = null; });

  // Before a save that changes the default license: the preview's count (or its refusal) and the
  // question. True to save; otherwise the Save bar's text (the refusal, or "Not saved" on Cancel,
  // which leaves the form edited). Without a preview (a gateway older than it answers 404, or the
  // read failed) the question has no count; without the shell's dialog nothing is asked.
  // The preview judges the license against the STORED settings, while the PUT checks the whole
  // candidate (a license switched on, or its key entered, in the same save). So a refusal blocks
  // only a save that changes nothing but the default; otherwise the question reads without a count
  // and the PUT's own check decides.
  async function askDefaultLicense(engine: string, patch: Form): Promise<true | string> {
    let preview: DefaultLicensePreview | null = null;
    try { preview = await api.get<DefaultLicensePreview>(`/api/engine-licenses/${encodeURIComponent(engine)}/default-preview`); }
    catch { preview = null; }
    const refusal = typeof preview?.refusal === "string" ? preview.refusal : "";
    if (refusal && Object.keys(patch).every(key => DEFAULT_ONLY_KEYS.has(key))) return "✗ " + refusal;
    if (!host.confirm) return true;
    const count = !refusal && typeof preview?.threadsMoving === "number" && Number.isFinite(preview.threadsMoving) ? Math.max(0, Math.floor(preview.threadsMoving)) : null;
    const confirmed = await ctx.confirm({
      title: "Change the default license?",
      body: defaultLicenseQuestion(host.engines?.label(engine) || engine, count),
      confirmLabel: "Change default",
    });
    return confirmed ? true : "Not saved";
  }

  // The Save bar's restart line: shown after a save that changed a setting counting only after a
  // restart, until the next save.
  function showRestartWait(answer: unknown) {
    const titles = new Map(sections.flatMap(section => section.declared ?? []).map(field => [field.name, field.title] as const));
    const text = restartWaitText(answer, titles);
    restartText.textContent = text;
    restartWait.hidden = !text;
  }
  restartLink.addEventListener("click", () => navigation.reveal(body.querySelector("#restart-daemon")));

  // A question already open (or its preview under way): a second click on Save waits for it.
  let asking = false;
  save.addEventListener("click", async () => {
    if (asking) return;
    showRestartWait(null);
    savedMsg.textContent = "saving…";
    let form: Form;
    try { form = readForm(); }
    catch (error) { savedMsg.textContent = "✗ " + (error as Error).message; return; }
    // Only the fields this admin changed: an unrelated save must not revert another writer.
    const patch = diffSettingsPayload(baseline, form);
    host.adjustPatch?.(patch, form);
    const options = host.saveOptions?.(form) ?? {};
    // A new default license moves the threads that follow the default: say how many, ask first.
    if (Object.hasOwn(patch, "engine")) {
      savedMsg.textContent = "";
      asking = true;
      let asked: true | string;
      try { asked = await askDefaultLicense(String(patch.engine ?? ""), patch); }
      finally { asking = false; }
      if (asked !== true) { savedMsg.textContent = asked; return; }
      savedMsg.textContent = "saving…";
    }
    try {
      if (Object.hasOwn(patch, "publicUrl")) {
        const me = await api.get<{ bootstrap?: boolean }>("/api/auth/me");
        if (!me?.bootstrap) await host.freshAdminAuth?.();
      }
      const result = await api.put<Settings>("/api/settings", {
        ...patch,
        // The version this page was painted from: the server refuses the save (409) if anything
        // wrote settings in the meantime, instead of landing it on a newer state.
        ...(version ? { settingsVersion: version } : {}),
        ...(options.body ?? {}),
      });
      for (const button of body.querySelectorAll(".clear-tok.armed")) disarmClear(button);
      // A saved key starts a fresh verification server-side: the card shows its new state.
      void license.load();
      savedMsg.textContent = (options.savedText?.(result) ?? "✓ saved") + defaultLicenseMoved(result?.defaultLicense);
      // Paint from the representation the committed write returned.
      paint(result, null);
      showRestartWait(result);
      await host.saved?.();
      await system.loadHealth();
    } catch (error) {
      const refusal = error as { status?: number; code?: string; body?: unknown; message?: string };
      // Somebody wrote settings between this page's paint and its Save, so nothing was saved; the
      // refusal carries the current settings. Any other refusal (another 409 included) is a message.
      if (refusal?.status === 409 && refusal.code === "settings_version_conflict" && refusal.body && typeof refusal.body === "object") {
        const current = refusal.body as Settings;
        const moved = changedSettingKeys(snapshot, current, [...NON_VALUE_KEYS, ...(host.chat?.liveKeys ?? [])]);
        paint(current, null);
        savedMsg.textContent = `✗ ${refusal.message}${moved.length ? ` Changed elsewhere: ${moved.join(", ")}.` : ""}`;
        return;
      }
      savedMsg.textContent = "✗ " + (refusal?.message ?? String(error));
    }
  });

  return {
    reload: () => initial ?? load(),
    shown() {
      for (const section of sections) section.shown?.();
    },
    choose: navigation.choose,
    reveal: navigation.reveal,
    enter: navigation.enter,
    setLegacyKeyAvailable: navigation.setLegacyKeyAvailable,
    markDirty,
    dirty: () => isDirty,
    advanceVersion(from, to) {
      if (from && to && version === String(from)) version = String(to);
    },
    unmount() {
      navigation.unmount();
      for (const section of sections) section.unmount?.();
    },
  };
}
