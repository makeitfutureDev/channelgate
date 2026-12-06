// Admin UI. Talks to the REST API in src/web/routes/admin.js. No framework, no build step.
// Layout: left sidebar nav; Channels & DMs are master–detail (searchable list + the selected
// item's settings), so only ONE item's (heavy) settings DOM is rendered at a time.

import { conversationKindForChannel, conversationRouteForPath, pathForConversation, pathForView, releasePageFor, titleForView, viewForPath } from "./admin-routes.js";
import {
  accessGrantSkillOptions,
  accessGrantSkillSelection,
  captureGrantMcpSelection,
  connectionEntryKey,
  MCP_LIST_IDS,
  conversationChannelName,
  conversationSource,
} from "./admin-state.js";
import { conversationTemplates } from "./admin-conversation-templates.js";
import { movedSettingsPath } from "./admin-settings-navigation.js";
import { api } from "./admin-api.js";
import { setSubscriptionsActive } from "./admin-subscriptions.js";
import { mountSubscriptionActions, SUBSCRIPTION_SIGNIN_CSS } from "./admin-ui-subscription-signin.js";
import { mountTeamsDoctor } from "./admin-teams-doctor.js";
import { attachReveal, confirmDialog, escapeHtml, infoDialog, openDialog, revealSecret, tokenValue } from "./admin-view.js";
import { freshAdminAuth, mountAdminAccess } from "./admin-access.js";
import { mountUserPicker } from "./admin-user-picker.js";
import { syncComposioPolicyUi, paintComposioPolicy, readComposioPolicy } from "./admin-composio-policy.js";
import { automationRunMarkup, automationSummaryMarkup, automationStatusLabel, automationStatusTone } from "./admin-schedules.js";
import { engineChoices, engineDisplayName, mountLicenseLock, mountLicensePicker, mountLicensesManager, policyAdmits } from "./admin-licenses.js";
import { followConversationRuntime } from "./admin-ui-conversation-runtime.js";

// ── Inline SVG icon ─────────────────────────────────────────────────────────────
const ICON_FOLDER = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M1.5 4.5a1 1 0 0 1 1-1h3l1.5 1.5h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1Z"/></svg>`;

// ── Reference data / state ──────────────────────────────────────────────────────
let SKILLS = [];
// Personal catalog skills with their author ({ slug, createdBy }): offered only to that person.
let PERSONAL_SKILLS = [];
let SKILL_TEMPLATES = []; // { slug, name, description, skills, categories, resolved, channels }
let AVAILABLE_MCPS = { connections: null }; // list → catalog (null until loaded)
const MCP_CATALOG_LOADS = {}; // engine → in-flight Promise (dedupe open channel/template editors)
let USERS = {};
let CHANNELS = [];
let DMS = [];
let DM_TEMPLATES = {};
let GLOBAL_ENGINE = "claude";
let ENGINE_MANIFESTS = [];
// Which licenses the admin left switched on. A license that is off must not appear in ANY picker —
// global, per channel, or per DM — so every engine picker is built from this filter.
let ENGINE_ENABLED = {};
let GLOBAL_COMPOSIO_MODE = "personal";
// The Settings page (ui/admin-pages/settings.ts) owns its draft: what it was painted from, the
// version its Save echoes and whether it holds unsaved edits. A write made elsewhere that moved the
// settings version (a license check, an organization grant, the API token) tells the page, so a
// draft painted from the previous version stays saveable.
let settingsPageMounted = null;
function advanceSettingsVersion(from, to) {
  settingsPageMounted?.advanceVersion(from, to);
}
// Unified Conversations selection key: "ch:<channelId>" (channel) or "dm:<channelId>" (DM). One
// key drives both list highlight and detail. Conversation templates use "tpl:<id>".
let selectedConv = null;
// Controls that save through their OWN request are never part of a card's "Unsaved changes" state.
// Environment secrets and VPN control have independent writes and must never round-trip through
// the card's Save or tell the admin the card has edits waiting.
const SELF_SAVING_CONTROLS = ".channel-env-card, .ch-vpn-controls, .ch-codex-login, .admin-access-card, .lic-form, .lic-panel, .ch-licenses-card";
const viewLoaded = {};

// ── Pages from the served dashboard release ─────────────────────────────────────
// The shell names the served release and the admin pages this session may mount
// (src/web/admin-assets.ts): each page has its view id, label, order, paths and entry module. The
// nav lists them beside the legacy views, the router claims their paths, and a page is mounted by
// the release's own kit the first time its view opens. Release modules load through the import
// map's `cg-ui/` prefix, so the browser's script-src (the release path) admits them.
const UI_PREFIX = "cg-ui/";
const NOT_FOUND_VIEW = "not-found";
const UI_RELEASE = (() => {
  try {
    const data = JSON.parse(document.getElementById("cg-ui-release")?.textContent || "null");
    if (data && typeof data.rev === "string" && /^[0-9a-f]{64}$/.test(data.rev) && Array.isArray(data.adminPages)) return data;
  } catch { /* a missing or broken block means no release pages */ }
  return { rev: null, epoch: 0, adminPages: [] };
})();
const RELEASE_PAGES = UI_RELEASE.adminPages
  .filter((page) => page && /^[a-z][a-z0-9-]*$/.test(page.view) && typeof page.entry === "string" && page.view !== NOT_FOUND_VIEW)
  .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
// Each release page gets a nav entry (a legacy view's own entry stays, pointed at the page's path)
// and a section; the not-found state gets a section too. Runs before the nav handlers are wired.
function addReleaseViews() {
  const nav = document.querySelector(".sidebar .nav") || document.querySelector(".nav");
  const main = document.querySelector("main.content");
  for (const page of RELEASE_PAGES) {
    let item = nav?.querySelector(`.nav-item[data-view="${page.view}"]`);
    if (!item && nav) {
      item = document.createElement("a");
      item.className = "nav-item";
      item.dataset.view = page.view;
      item.textContent = page.label;
      nav.append(item);
    }
    item?.setAttribute("href", pathForView(page.view, RELEASE_PAGES));
    if (!document.getElementById(`view-${page.view}`)) {
      const section = document.createElement("section");
      section.id = `view-${page.view}`;
      section.className = "view full";
      main?.append(section);
    }
  }
  const missing = document.createElement("section");
  missing.id = `view-${NOT_FOUND_VIEW}`;
  missing.className = "view full";
  const head = document.createElement("div");
  head.className = "view-head";
  const title = document.createElement("h2");
  title.textContent = "Page not found";
  const hint = document.createElement("p");
  hint.className = "hint";
  hint.append("There is no page at this address. ");
  const home = document.createElement("a");
  home.href = pathForView("dashboard");
  home.textContent = "Go to the Overview";
  home.addEventListener("click", (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    setView("dashboard");
  });
  hint.append(home, ".");
  head.append(title, hint);
  missing.append(head);
  main?.append(missing);
}
// What the admin dashboard's own modules give a release page that mounts with `mountAdmin(root,
// surface, host)` rather than as a definePage page: a release module never imports them.
//
// Subscriptions (ui/admin-pages/subscriptions.ts): each license card's Renew / Sign in controls
// come from the typed module admin-ui-subscription-signin.js, one instance per card. Its
// `decorate(root, rows)` paints into every `.subscription-card[data-license]` under `root`; here
// that is the one slot the view keeps in the card's sign-in host, so the root is a one-slot list.
// A conversation's chat system is named as the legacy page named it (none for Slack).
const HARDCODED_CHAT_LABELS = { slack: "", msteams: "Teams", teams: "Teams", googlechat: "Google Chat", "google-chat": "Google Chat" };
function subscriptionsHost() {
  if (!document.getElementById("subscription-signin-css")) {
    const style = document.createElement("style");
    style.id = "subscription-signin-css";
    style.textContent = SUBSCRIPTION_SIGNIN_CSS;
    document.head.append(style);
  }
  let rows = [];
  const slots = new Map();
  return {
    listed(list) {
      rows = list;
      for (const { slot, actions } of slots.values()) actions.decorate({ querySelectorAll: () => [slot] }, rows);
    },
    signInPanel(engine, page) {
      let entry = slots.get(engine);
      if (!entry) {
        if (!rows.some((row) => row.provider === engine && row.signIn)) return null;
        const slot = document.createElement("div");
        slot.className = "subscription-signin-slot";
        slot.dataset.license = engine;
        entry = { slot, actions: mountSubscriptionActions({ api, copyText: copyTerminalCommand, onChanged: () => void page.refresh() }) };
        slots.set(engine, entry);
      }
      entry.actions.decorate({ querySelectorAll: () => [entry.slot] }, rows);
      return entry.slot;
    },
    platformLabel(item) {
      const declared = typeof item.platformLabel === "string" ? item.platformLabel.trim() : "";
      if (declared) return declared;
      return Object.hasOwn(HARDCODED_CHAT_LABELS, item.platform) ? HARDCODED_CHAT_LABELS[item.platform] : item.platform;
    },
  };
}
// API (ui/admin-pages/api.ts): Copy and Reveal of the organization-wide token go through the
// dashboard's own re-check (the admin password or a fresh passkey sign-in); a settings answer the
// page painted, or its revoke returned, keeps the Settings draft's version and the settings search
// in step. The run API threads keyed conversations on Slack, and the Make trigger posts there: the
// server declares no capability fact for that yet, so the shell names it for the page.
function apiDocsHost() {
  return {
    revealToken: revealSecret("settings", "apiKey"),
    settingsChanged(settings, from) {
      if (from !== undefined) advanceSettingsVersion(from, settings.settingsVersion);
      settingsNavigation.setLegacyKeyAvailable(settings.hasApiKey);
    },
    threads: (settings) => ({
      system: "Slack",
      messageModule: "slack:CreateMessage",
      permalinkExample: "https://example.slack.com/archives/C0123456789/p1791540000000001",
      botMemberId: typeof settings?.slack?.botUserId === "string" ? settings.slack.botUserId : "",
    }),
  };
}
// Overview (ui/admin-pages/dashboard.ts): a KPI that drills in switches the admin view, and a
// direct message's row is named after its person from the admin directory.
function dashboardHost() {
  return { openView: (view) => setView(view), userName: (id) => USERS[id]?.name || "" };
}
// Skills (ui/admin-pages/skills.ts): the shell's confirmation dialog, the Settings draft's version
// an organization grant moves, the template list the conversation editors read, and the
// organization grants editor (the same one Users and Conversations use) with its tier navigation.
function skillsHost() {
  return {
    confirm: confirmDialog,
    versionMoved: advanceSettingsVersion,
    templatesLoaded: (templates) => document.dispatchEvent(new CustomEvent("skill-templates-loaded", { detail: templates })),
    organization: {
      buildEditor: (grants) => buildAccessGrantsEditor(grants, { tier: "organization" }),
      loadSkillOptions: async () => {
        const catalog = await api("/api/skills");
        SKILLS = catalog.skills;
        PERSONAL_SKILLS = catalog.personalSkills || [];
      },
      openTier: (tier) => {
        if (tier === "organization") openOrganizationGrants();
        else if (tier === "channel") setView("channels");
        else if (tier === "user") setView("users");
      },
    },
  };
}
// Users (ui/admin-pages/users.ts): the directory the page read becomes the shell's own; a person's
// grants are edited with the shell's grants editor and its tier navigation; a stored Composio token
// is revealed, and dashboard access re-checked, through the shell's own sign-in checks. A linkable
// account's chat system and the copy that names a chat system are the shell's: the server declares
// no fact for them yet.
function usersHost() {
  return {
    usersChanged: (users) => { USERS = users; },
    personalSkills: () => PERSONAL_SKILLS,
    composioMode: () => GLOBAL_COMPOSIO_MODE,
    grantsEditor: (grants, ownerId) => buildAccessGrantsEditor(grants, { tier: "user", ownerId }),
    openTier: (tier) => {
      if (tier === "organization") openOrganizationGrants();
      else if (tier === "channel") setView("channels");
    },
    revealComposioToken: (id) => revealSecret("user", "composioToken", id)(),
    freshAuth: () => freshAdminAuth(),
    errorMessage: (error) => window.ChannelGatePasskeys?.errorMessage?.(error) ?? (error?.message || String(error)),
    confirm: confirmDialog,
    info: infoDialog,
    accountLabel: (platform) => (platform === "msteams" ? "Microsoft Teams" : "Google Chat"),
    copy: {
      addUserPlaceholder: "Slack user ID (e.g. U01ABC…)",
      previewButton: "Preview existing Slack users",
      autoApprovalNote: "Slack requires users:read.email (reinstall the Slack app after adding this scope). Google Chat and Teams check on the next message when the platform supplies an email; missing email or lookup failures require manual approval.",
      linkedAccountsNote: "Select this person's approved Google Chat and Microsoft Teams accounts. Linked accounts count as the same person: Activity shows their conversations together, and from a direct message with the agent or a voice call the person can read and send requests into conversations any of these accounts can open, acting as that account. Each account keeps its own approval, role, sign-ins, secrets and connected accounts.",
    },
  };
}
// Conversations (ui/admin-pages/channels.ts): the list, its filters and the open conversation's
// editors are the release's. The page tells the shell which lists it read (the folder picker and
// the people pages use them), a row opens through the shell's selection (which asks before leaving
// unsaved edits and keeps the address), and the shell hands the editors what only it has: the
// engine license controls (shared with Settings → Engine licenses), the model and effort lists of
// the engine manifest, the folder picker, the re-checked reveal of a stored token, the Settings
// navigation, the people directory and the chat-system wording of a few notes.
const CONVERSATION_SOURCES = [{ value: "googlechat", label: "Google Chat" }, { value: "slack", label: "Slack" }, { value: "msteams", label: "Teams" }];
const CONVERSATION_EDITOR_COPY = {
  networkNote: "tells the engine whether this channel is meant to use the network; the container itself stays on the bridge network until the egress proxy ships — editable by admins and channel managers in Slack Access settings",
  manageHelp: {
    admins: "Only gateway admins can edit the Slack Access page. Other authorized users can edit the ordinary Settings tabs. (Default.)",
    custom: "Only named channel managers and organization admins can edit Slack Access settings. Edit the named manager list in the channel’s Slack Access settings.",
    members: "Any approved channel member can edit Slack Access settings: Read-only/Worker/Admin mode, Auto, Lean, network, access policy and named users/managers. Permission bypass still requires an admin author. Work-dir stays admin-only.",
  },
  environmentNote: "Write-only: a stored value is never shown again, here or in Slack. To replace one, set it again.",
  instructionsHint: "persistent, never overwritten by the gateway; you can also ask the agent in Slack to add a rule.",
  instructionsPlaceholder: "This channel's own standing instructions. They persist across sessions and are never overwritten by the gateway — the managed block above is added on top automatically. You can also ask the agent in Slack to add a rule here.",
};
function conversationsHost() {
  return {
    loaded({ channels, dms, settings }) {
      CHANNELS = channels;
      DMS = dms;
      if (!settings) return;
      DM_TEMPLATES = settings.dmTemplates || {};
      applyEngineManifests(settings.engines);
      GLOBAL_ENGINE = settings.engine || "claude";
    },
    open: (key) => selectConv(key),
    selected: () => selectedConv,
    templates: conversationTemplates.map(({ id, title }) => ({ id, title })),
    sources: CONVERSATION_SOURCES,
    sourceOf: conversationSource,
    channelName: conversationChannelName,
    copy: CONVERSATION_EDITOR_COPY,
    confirm: confirmDialog,
    userName: (id) => USERS[id]?.name || "",
    composioMode: () => GLOBAL_COMPOSIO_MODE,
    skillCatalog: () => ({ skills: SKILLS, personal: PERSONAL_SKILLS }),
    skillTemplates: () => SKILL_TEMPLATES,
    revealChannelSecret: (field, slug) => revealSecret("channel", field, slug)(),
    pickFolder: (input) => openFolderPicker(input),
    licensePicker: ({ harnessSelect, engine, pool, allowPool, channelIds, codexAuthSource = "", policy, defaultAllowed, onChange }) => mountLicensePicker({
      harnessSelect,
      env: () => licenseEnv({ codexAuthSource, policy: policy ? policy() : null, channelIds }),
      engine,
      pool,
      includeDefault: true,
      ...(allowPool ? { allowPool: true } : {}),
      ...(defaultAllowed ? { defaultAllowed } : {}),
      onChange,
    }),
    // A license limited to another conversation can never run here, so it is not something to approve.
    licenseLock: (root, { channelIds, policy }) => mountLicenseLock(root, { manifests: ENGINE_MANIFESTS.filter((m) => !m.limitedToChannel || channelIds.includes(m.limitedToChannel)), policy }),
    policyAdmits: (policy, engine) => policyAdmits(policy, ENGINE_MANIFESTS.find((m) => m.id === effectiveEngine(engine))),
    licensesManager(root, { channelId, label, changed }) {
      const manager = mountLicensesManager({
        root,
        api,
        confirm: confirmDialog,
        copyText: copyTerminalCommand,
        mountCodexLogin: mountCodexLoginBox,
        state: () => ({ manifests: ENGINE_MANIFESTS, enabled: ENGINE_ENABLED }),
        reload: async () => {
          if (!settingsDirty()) await loadSettings();
          await manager.load();
          changed();
        },
        versionMoved: ({ from, to } = {}) => advanceSettingsVersion(from, to),
        scope: { channelId, label },
      });
      return manager;
    },
    // Model and effort follow the license the picker shows; a conversation's editor also reads its
    // choices from the settings layer (a template has no conversation to ask about).
    runtimeControls({ channelId, engine: engineSelect, modelSelect, effortSelect, effortLabel, model, effort }) {
      const choices = channelId ? followRuntimeChoices({ channelId, engineSelect, modelSelect, effortSelect, effortLabel }) : null;
      syncModelOptions({ engineSelect, modelSelect, value: model, blankLabel: "gateway default (Settings)" });
      syncEffortOptions({ engineSelect, modelSelect, effortSelect, label: effortLabel, value: effort });
      // Once when the editor opens, as the license picker reports only a change.
      void choices?.reload();
      return {
        engineChanged() {
          syncModelOptions({ engineSelect, modelSelect, blankLabel: "gateway default (Settings)" });
          syncEffortOptions({ engineSelect, modelSelect, effortSelect, label: effortLabel });
          void choices?.reload();
        },
        modelChanged() {
          syncEffortOptions({ engineSelect, modelSelect, effortSelect, label: effortLabel });
          void choices?.reloadEfforts();
        },
      };
    },
    openSettings(section) {
      setView("settings");
      if (section === "agents-instructions") settingsNavigation.reveal(document.getElementById("set-agents-instructions"));
      else settingsNavigation.choose(section);
    },
    openOrganizationGrants,
    settingsVersionMoved: (from, to) => advanceSettingsVersion(from, to),
    templatesChanged(dmTemplates) { DM_TEMPLATES = dmTemplates; },
  };
}
// Settings (ui/admin-pages/settings.ts): the page owns its frame, navigation and search, the
// general, access, license and runtime sections and the one Save. The sections this shell still
// renders (chat connections, integrations, agent defaults, engine licenses) wait in a hidden holder
// of index.html and move into the page's body; the shell paints and reads them through this host so
// one Save persists every section. The chat-system wording of the page's Messages and Access
// sections comes from here: a release module names no chat system.
const SETTINGS_LEGACY_SECTIONS = ["connection", "integrations", "agent", "engine-licenses"]
  .map((sec) => [sec, document.getElementById(`set-${sec}`)]).filter(([, element]) => element);
const SETTINGS_CHAT_COPY = {
  reactions: [
    { setting: "mentionReactions", id: "set-mention-reactions", label: "Slack activation emoji", placeholder: "robot_face", hint: ["Use Slack emoji names, such as ", { code: "robot_face" }, "."] },
    { setting: "teamsMentionReactions", id: "set-teams-mention-reactions", label: "Microsoft Teams activation emoji", placeholder: "hearteyesrobot, alien, like, smilerobot", hint: ["Use Teams shortcuts or Unicode emoji. Group and channel triggers require Teams reaction events."] },
    { setting: "googleChatMentionReactions", id: "set-google-chat-mention-reactions", label: "Google Chat activation emoji", placeholder: "🤖", hint: ["Requires a Google Chat reaction events topic."] },
  ],
  repliesTitle: "Slack replies",
  replyCost: "Show cost or estimated API value in Slack reply footers",
  approvalAuto: "auto — no native buttons, plus selected Slack testers with a public URL",
  testersDescription: "Selected Slack testers receive approval links alongside the usual buttons.",
  testersLabel: "Slack testing users",
  trustedApps: "Allow listed Slack apps to trigger runs on behalf of approved users. Messages still require a bot mention.",
  voiceNoteFallback: "Slack's own transcript",
  connectionKeywords: "slack microsoft teams google chat",
  liveKeys: ["slack"],
};
function settingsHost() {
  return {
    legacySections: () => Object.fromEntries(SETTINGS_LEGACY_SECTIONS),
    paint: paintLegacySettings,
    read: readLegacySettingsForm,
    adjustPatch(patch, form) {
      // The pool sits beside the license it belongs to: a save that moves the default sends both,
      // or the daemon would clear the pool as it does for a bare engine change.
      if (Object.hasOwn(patch, "engine") && Object.hasOwn(form, "enginePool")) patch.enginePool = form.enginePool;
    },
    saveOptions(form) {
      // Only (re)connect Slack when a Slack token was actually changed in this save — a normal
      // settings change just persists and takes effect on the next message, no reconnect.
      const slackTokenChanged = !!(form.slackBotToken || form.slackAppToken || form.slackSigningSecret);
      return {
        body: { connectSlack: slackTokenChanged },
        savedText: (r) => (slackTokenChanged ? (r.slack?.connected ? "✓ saved & reconnected" : "✓ saved") : "✓ saved"),
      };
    },
    saved: loadHealth,
    loaded: () => licensesManager?.load(),
    licensePainted: paintLicenseEntitlements,
    refreshFeatureCards,
    selfSaving: SELF_SAVING_CONTROLS,
    chat: SETTINGS_CHAT_COPY,
    confirm: confirmDialog,
    info: infoDialog,
    userPicker: (element, { selected, onChange }) => mountUserPicker(element, { users: USERS, selected, onChange }),
    adminAccess: (element) => mountAdminAccess(element, { confirm: confirmDialog }),
    freshAdminAuth,
    reveal: (field) => revealSecret("settings", field),
    conversationsChanged: loadConversations,
    usersChanged: loadUsers,
    openDestination(href) {
      window.history.pushState({}, "", href);
      applyLocation();
    },
  };
}
const RELEASE_PAGE_HOSTS = { subscriptions: subscriptionsHost, api: apiDocsHost, dashboard: dashboardHost, skills: skillsHost, users: usersHost, channels: conversationsHost, settings: settingsHost };

// One mount per release page and tab, by the kit the release ships (ui/kit/modules.ts loads only
// manifest entries; ui/kit/page.ts mounts a page on the admin surface, which it creates once per
// tab), after the stylesheets the manifest lists for it. A failure leaves the section saying so;
// the next visit tries again.
const releaseMounts = new Map();
let releaseSurface = null;
function linkReleaseStyles(page) {
  for (const style of Array.isArray(page.styles) ? page.styles : []) {
    if (typeof style !== "string" || !/^[a-z0-9][a-z0-9/-]*\.css$/.test(style) || style.includes("//")) continue;
    const href = `/ui/${UI_RELEASE.rev}/${style}`;
    if ([...document.querySelectorAll('link[rel="stylesheet"]')].some((link) => link.getAttribute("href") === href)) continue;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    document.head.append(link);
  }
}
// What a release page's section says when the page cannot be shown.
function pageUnavailable() {
  const notice = document.createElement("p");
  notice.className = "hint";
  notice.setAttribute("role", "alert");
  notice.dataset.pageUnavailable = "";
  notice.textContent = "This page could not be loaded. Reload the dashboard to try again.";
  return notice;
}
function mountReleasePage(page) {
  if (releaseMounts.has(page.view)) return releaseMounts.get(page.view);
  linkReleaseStyles(page);
  const section = document.getElementById(`view-${page.view}`);
  const mounted = (async () => {
    // Literal specifiers, so the UI boundary check can prove each is a module of the release.
    const [{ loadModule }, { mountPage, adminSurface }] = await Promise.all([import("cg-ui/kit/modules.js"), import("cg-ui/kit/page.js")]);
    const module = await loadModule(`${UI_PREFIX}${page.entry}`);
    releaseSurface ??= adminSurface();
    // The page mounts now: a notice an earlier failed mount left in its section goes.
    section?.querySelector(":scope > [data-page-unavailable]")?.remove();
    if (typeof module.mountAdmin === "function") return module.mountAdmin(section, releaseSurface, Object.hasOwn(RELEASE_PAGE_HOSTS, page.view) ? RELEASE_PAGE_HOSTS[page.view]() : {});
    return mountPage(section, module.default ?? module.page, releaseSurface);
  })();
  releaseMounts.set(page.view, mounted);
  mounted.catch(() => {
    releaseMounts.delete(page.view);
    section?.replaceChildren(pageUnavailable());
  });
  return mounted;
}

const EFFORT_OPTIONS = {
  claude: [
    ["", "default"],
    ["low", "low"],
    ["medium", "medium"],
    ["high", "high"],
    ["xhigh", "xhigh"],
  ],
  codex: [
    ["", "default"],
    ["none", "None"],
    ["low", "Low"],
    ["medium", "Medium"],
    ["high", "High"],
    ["xhigh", "Extra high"],
    ["max", "Max"],
    ["ultra", "Ultra"],
  ],
};
const MODEL_EFFORT_OPTIONS = {};

function effectiveEngine(engine) {
  return engine || GLOBAL_ENGINE || "claude";
}

function applyEngineManifests(manifests) {
  if (!Array.isArray(manifests) || !manifests.length) return;
  ENGINE_MANIFESTS = manifests;
  Object.assign(EFFORT_OPTIONS, Object.fromEntries(manifests.map((m) => [m.id, [["", "default"], ...(m.efforts || []).map((v) => [v, v])]])));
  Object.assign(MODEL_OPTIONS, Object.fromEntries(manifests.map((m) => [m.id, (m.models || []).map((o) => [o.value, o.label])])));
  // Which harnesses speak the QwenCloud model vocabulary — declared by the adapter, never inferred
  // from the id, so modelMatchesEngine keeps working for a provider added later.
  QWEN_ENGINE_IDS = manifests.filter((m) => m.modelFamily === "qwen").map((m) => m.id);
  Object.assign(MODEL_EFFORT_OPTIONS, Object.fromEntries(manifests.map((m) => [m.id, Object.fromEntries(
    (m.models || []).filter((o) => Array.isArray(o.efforts) && o.efforts.length).map((o) => [o.value, o.efforts]),
  )])));
}

// Where an engine picker stands (admin-licenses.js): the manifest and the on/off map, plus — for a
// channel — whether it signed in its own Codex account and which licenses its lock admits.
// `channelIds` names the conversation the picker is for (its id and, for a code channel, the
// channel it was opened from): a license limited to one conversation is offered only there, so a
// picker with no conversation — a template, the gateway default — never offers one.
function licenseEnv({ codexAuthSource = "", policy = null, channelIds = [] } = {}) {
  return { manifests: ENGINE_MANIFESTS, enabled: ENGINE_ENABLED, codexAuthSource, policy, channelIds: channelIds.filter(Boolean) };
}

// What an engine id reads as wherever one is printed. From the manifest — a license an admin added
// has an id nobody can read.
function engineLabel(id) {
  return engineDisplayName(ENGINE_MANIFESTS, id);
}

// The one-control form of the picker, for a row that stores a single engine id and nothing beside
// it (a model shortcut, the connector catalog switch): one option per usable license.
function engineOptionsHtml() {
  return engineChoices(licenseEnv()).map((choice) => `<option value="${escapeHtml(choice.id)}">${escapeHtml(choice.label)}</option>`).join("");
}

// `listed`: the efforts the settings layer answered for the chosen model of one conversation
// (admin-ui-conversation-runtime.js); absent, the page's own lists.
function syncEffortOptions({ engineSelect, modelSelect, effortSelect, label, value, engine: pinnedEngine, blankLabel = "default", listed }) {
  const engine = pinnedEngine || effectiveEngine(engineSelect?.value || "");
  const modelEfforts = listed || MODEL_EFFORT_OPTIONS[engine]?.[modelSelect?.value || ""];
  const options = modelEfforts?.length
    ? [["", "default"], ...modelEfforts.map((effort) => [effort, effort])]
    : EFFORT_OPTIONS[engine] || EFFORT_OPTIONS.claude;
  const current = value !== undefined ? value : effortSelect.value;
  effortSelect.innerHTML = options.map(([v, text]) => `<option value="${escapeHtml(v)}">${escapeHtml(v ? text : blankLabel)}</option>`).join("");
  effortSelect.value = options.some(([v]) => v === current) ? current : "";
  if (label) label.textContent = `Effort (${engineLabel(engine)})`;
}

// Model choices per engine — mirrors the Slack /model wizard's buttons. Every value passes the
// server's isValidModel guard; "" = blank (inherit: gateway default, or the CLI default).
const MODEL_OPTIONS = {
  claude: [
    ["claude-opus-5-5", "Opus 5.5"],
    ["claude-fable-5-2", "Fable 5.2"],
    ["claude-sonnet-5-5", "Sonnet 5.5"],
    ["claude-haiku-4-5", "Haiku 4.5"],
  ],
  codex: [
    ["gpt-6.2-astra", "GPT-6.2 Astra"],
    ["gpt-6.2-sol", "GPT-6.2 Sol"],
    ["gpt-6.1-terra", "GPT-6.1 Terra"],
    ["gpt-6.1-sol", "GPT-6.1 Sol"],
    ["gpt-6-astra", "GPT-6 Astra"],
    ["gpt-6-sol", "GPT-6 Sol"],
    ["gpt-6-luna", "GPT-6 Luna"],
    ["codex", "Codex (default family)"],
    ["gpt-5.6-sol", "GPT-5.6 Sol"],
    ["gpt-5.6", "GPT-5.6 (alias for Sol)"],
    ["gpt-5.6-terra", "GPT-5.6 Terra"],
    ["gpt-5.6-luna", "GPT-5.6 Luna"],
    ["gpt-5.5", "GPT-5.5"],
    ["gpt-5.4", "GPT-5.4"],
    ["gpt-5.4-mini", "GPT-5.4 mini"],
    ["gpt-5.4-nano", "GPT-5.4 nano"],
  ],
};

// Client-side mirror of modelBelongsToEngine (slack/util.js) — decides whether a saved model that
// isn't in the curated list (hand-edited config, a full id like claude-opus-4-8) should survive as
// an extra option (same engine: keep so Save round-trips it) or be dropped (other engine).
function modelMatchesEngine(model, engine) {
  const manifest = ENGINE_MANIFESTS.find((m) => m.id === engine);
  // A license whose listed models are its whole catalog has no family of further ids: a saved
  // model it no longer lists is dropped, not offered again for a save the server would refuse.
  if (manifest?.modelListClosed) return false;
  const family = manifest?.modelFamily || engine;
  // A license's own family ("license:<id>") follows its harness's shapes.
  if (family === "codex" || (String(family).startsWith("license:") && manifest?.harness === "codex")) return /^(?:gpt-|o[0-9]|codex)/i.test(model);
  if (family === "claude-extra") return /^(?:best|fable|haiku|opusplan|opus|sonnet|(?:opus|sonnet)\[1m\])$|^claude-|^(?:(?:us|eu|apac|global|us-gov)\.)?anthropic\.claude-|^arn:aws(?:-us-gov)?:bedrock:/i.test(model);
  if (family === "bedrock") return /^(?:opus|sonnet|haiku)$|^(?:(?:us|eu|apac|global|us-gov)\.)?anthropic\.claude-|^arn:aws(?:-us-gov|-cn)?:bedrock:/i.test(model);
  // Mirrors isQwenTextModel (src/engines/qwen.js): the provider families, minus the image/audio
  // and single-purpose ones that cannot hold a conversation. Every engine generated from that
  // table shares the shapes, so the check follows the SERVER's list of provider harnesses rather
  // than a hard-coded id — a provider added there must not silently fail this test and have its
  // saved model dropped from the picker on the next repaint.
  if (QWEN_ENGINE_IDS.includes(engine)) return /^(?:auto|qwen[0-9][\w.-]*|qwen-[\w.-]+|glm-[\w.-]+|deepseek-[\w.-]+|kimi-[\w.-]+|minimax-[\w.-]+)$/i.test(model) && !/(?:^wan|image|video|audio|tts|realtime|t2v|i2v|speech|ocr|(?:^|-)mt-)/i.test(model);
  return /^(?:best|fable|haiku|opusplan|opus|sonnet|(?:opus|sonnet)\[1m\])$|^claude-/i.test(model);
}

// Fill a model <select> for an engine. `engine` pins the list (the Settings per-engine defaults);
// otherwise it follows the paired engine <select> like syncEffortOptions does. `listed`: the
// models the settings layer answered for that license in one conversation's editor.
function syncModelOptions({ engineSelect, modelSelect, value, engine, blankLabel = "default", listed }) {
  const eng = engine || effectiveEngine(engineSelect?.value || "");
  const options = [["", blankLabel], ...(listed ? listed.map((option) => [option.value, option.label]) : MODEL_OPTIONS[eng] || MODEL_OPTIONS.claude)];
  const current = value !== undefined ? value : modelSelect.value;
  if (current && modelMatchesEngine(current, eng) && !options.some(([v]) => v === current)) options.push([current, current]);
  modelSelect.innerHTML = options.map(([v, text]) => `<option value="${escapeHtml(v)}">${escapeHtml(text)}</option>`).join("");
  modelSelect.value = options.some(([v]) => v === current) ? current : "";
}

function syncDefaultEffort(modelSelect, effortSelect, engine, value) {
  const sync = (next) => syncEffortOptions({ modelSelect, effortSelect, engine, value: next, blankLabel: "CLI default" });
  sync(value || "");
  modelSelect.onchange = () => sync(effortSelect.value);
}

// One conversation editor's model and effort controls, kept on the settings layer's choices
// (admin-ui-conversation-runtime.js). The caller paints from the page's own lists first, as
// before; `reload()` after the license changed and `reloadEfforts()` after the model changed
// repaint with what the layer answers for the license the picker shows.
function followRuntimeChoices({ channelId, engineSelect, modelSelect, effortSelect, effortLabel }) {
  return followConversationRuntime({
    api,
    channelId,
    engine: () => effectiveEngine(engineSelect.value),
    model: () => modelSelect.value,
    paintModels: (listed) => {
      syncModelOptions({ engineSelect, modelSelect, blankLabel: "gateway default (Settings)", listed });
      syncEffortOptions({ engineSelect, modelSelect, effortSelect, label: effortLabel });
    },
    paintEfforts: (listed) => syncEffortOptions({ engineSelect, modelSelect, effortSelect, label: effortLabel, listed }),
  });
}

function addModelShortcutRow(name = "", target = {}) {
  const box = document.getElementById("model-shortcuts-editor");
  const row = document.createElement("div");
  row.className = "model-shortcut-row";
  row.style.cssText = "display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0";
  row.innerHTML = `<input class="shortcut-name" type="text" maxlength="24" placeholder="astra" aria-label="Shortcut name" style="max-width:120px" />
    <select class="shortcut-engine" aria-label="Harness"></select>
    <select class="shortcut-model" aria-label="Model"></select>
    <button type="button" class="clear-tok shortcut-remove">Remove</button>`;
  const engineSelect = row.querySelector(".shortcut-engine");
  const modelSelect = row.querySelector(".shortcut-model");
  engineSelect.innerHTML = engineOptionsHtml();
  if (target.engine && ![...engineSelect.options].some((option) => option.value === target.engine)) {
    const option = document.createElement("option");
    option.value = target.engine;
    option.textContent = `${engineLabel(target.engine)} (disabled)`;
    engineSelect.add(option);
  }
  engineSelect.value = target.engine || engineSelect.options[0]?.value || "claude";
  const fillModels = (value = "") => {
    const engine = engineSelect.value;
    const manifestModels = ENGINE_MANIFESTS.find((m) => m.id === engine)?.models || [];
    const options = manifestModels.length ? manifestModels.map((m) => [m.value, m.label || m.value]) : [...(MODEL_OPTIONS[engine] || [])];
    if (value && !options.some(([id]) => id === value)) options.push([value, value]);
    modelSelect.innerHTML = options.map(([id, label]) => `<option value="${escapeHtml(id)}">${escapeHtml(label)}</option>`).join("");
    modelSelect.value = value && options.some(([id]) => id === value) ? value : (options[0]?.[0] || "");
  };
  row.querySelector(".shortcut-name").value = name;
  fillModels(target.model);
  engineSelect.addEventListener("change", () => fillModels());
  row.querySelector(".shortcut-remove").addEventListener("click", () => { row.remove(); markSettingsDirty(); });
  box.append(row);
}

function paintModelShortcuts(shortcuts) {
  const box = document.getElementById("model-shortcuts-editor");
  box.replaceChildren();
  for (const [name, target] of Object.entries(shortcuts || {})) addModelShortcutRow(name, target);
  document.getElementById("add-model-shortcut").disabled = false;
}

function collectModelShortcuts() {
  const shortcuts = {};
  for (const row of document.querySelectorAll("#model-shortcuts-editor .model-shortcut-row")) {
    const name = row.querySelector(".shortcut-name").value.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{0,23}$/.test(name)) throw new Error(`Invalid model shortcut name: ${name || "(blank)"}`);
    if (Object.hasOwn(shortcuts, name)) throw new Error(`Duplicate model shortcut: ${name}`);
    shortcuts[name] = { engine: row.querySelector(".shortcut-engine").value, model: row.querySelector(".shortcut-model").value };
  }
  return shortcuts;
}

document.getElementById("add-model-shortcut").addEventListener("click", () => { addModelShortcutRow(); markSettingsDirty(); });

function checkboxList(container, items, selected, valueKey = "value", labelKey = "label") {
  container.innerHTML = "";
  if (!items.length) {
    container.classList.add("empty");
    container.textContent = "none available";
    return;
  }
  container.classList.remove("empty");
  for (const item of items) {
    const value = typeof item === "string" ? item : item[valueKey];
    const label = typeof item === "string" ? item : item[labelKey];
    const wrap = document.createElement("label");
    // escapeHtml on the value for the same reason the label below is textContent: these names come
    // from `claude mcp list` / skill folder names, so a quote in one would break out of the attribute.
    const inherited = Boolean(item && typeof item === "object" && item.inherited);
    const locked = Boolean(item && typeof item === "object" && item.locked);
    wrap.innerHTML = `<input type="checkbox" value="${escapeHtml(value)}" ${selected.includes(value) || inherited ? "checked" : ""} ${locked ? "disabled" : ""} ${inherited ? 'data-inherited="1"' : ""}/> <span></span>`;
    // labelHtml lets a caller inject markup (e.g. the "offline" badge span); plain labels stay
    // textContent so arbitrary names can't inject HTML.
    const span = wrap.querySelector("span");
    if (item && typeof item === "object" && item.labelHtml != null) span.innerHTML = item.labelHtml;
    else span.textContent = label;
    container.appendChild(wrap);
  }
}

function checkedValues(container) {
  return [...container.querySelectorAll("input:checked")].map((i) => i.value);
}

// ── View switching + URL history ────────────────────────────────────────────────
function loadView(name, { refreshIdentity = true } = {}) {
  const releasePage = releasePageFor(name, RELEASE_PAGES);
  if (releasePage) {
    const visited = releaseMounts.has(releasePage.view);
    const mounted = releasePage.view === "settings" ? mountSettingsPage() : mountReleasePage(releasePage);
    // However the Conversations page was mounted (a retry after a failed first mount included), it
    // is the list the shell's selection and editors talk to.
    if (releasePage.view === "channels") mounted.then((list) => { conversationsList = list; }, () => {});
    // A page that reads its data only while shown (mountAdmin's `shown`) reads it again on a visit.
    // Settings refreshes its self-saving identity card that way, except on the boot's own visit.
    if (visited && (releasePage.view !== "settings" || refreshIdentity)) mounted.then((page) => page?.shown?.()).catch(() => {});
    else mounted.catch(() => {});
    return;
  }
  if (name === "subscriptions") setSubscriptionsActive(true);
  // Settings without its release page: the settings are still read for the views that use them.
  if (name === "settings" && !viewLoaded.settings) { viewLoaded.settings = true; loadSettings().catch(() => {}); }
  if (name === "schedules") loadSchedules().catch(() => {}); // always refresh
  if (name === "roi") loadRoi().catch(() => {});
  // A view only the release renders (an empty section, the Overview's) whose page the shell's
  // release does not name (none could be read): say so instead of leaving it blank.
  const section = document.getElementById(`view-${name}`);
  if (section && !section.firstElementChild) section.replaceChildren(pageUnavailable());
}

function setView(name, { history = "push", load = true } = {}) {
  // Unknown view ids fall back to Overview; the not-found state keeps the address it was given.
  const view = name === NOT_FOUND_VIEW ? NOT_FOUND_VIEW : viewForPath(pathForView(name, RELEASE_PAGES), RELEASE_PAGES);
  const hash = window.location.hash; // read before any history rewrite: /settings#set-<section>
  for (const b of document.querySelectorAll(".nav-item")) {
    const active = b.dataset.view === view;
    b.classList.toggle("active", active);
    if (active) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  for (const v of document.querySelectorAll(".view")) v.classList.toggle("active", v.id === `view-${view}`);
  document.title = `${view === NOT_FOUND_VIEW ? "Page not found" : titleForView(view, RELEASE_PAGES)} — ChannelGate`;

  const path = view === NOT_FOUND_VIEW ? window.location.pathname : pathForView(view, RELEASE_PAGES);
  if (history === "replace") window.history.replaceState({ view }, "", path);
  else if (history === "push" && window.location.pathname !== path) window.history.pushState({ view }, "", path);
  if (view !== "subscriptions") setSubscriptionsActive(false);
  if (load) loadView(view);
  if (view === "settings") settingsNavigation.enter(hash);
}

// ── Release pages ───────────────────────────────────────────────────────────────
// The admin Activity view (run history and events), System health, the Overview (usage, the
// running turns and the pending approvals), Variables and the HTTP run API reference are pages of
// the dashboard release (ui/admin-pages/audit.ts, system-health.ts, dashboard.ts, variables.ts
// and api.ts).

// ── Conversations (master–detail): templates + channels + DMs in one list ─────────
// The list and the open conversation's editor are the release page's (conversationsHost above).
let conversationsList = null; // the mounted page, once its module loaded
async function loadConversations() {
  const page = releasePageFor("channels", RELEASE_PAGES);
  if (!page) throw new Error("The served dashboard release has no Conversations page.");
  const first = !releaseMounts.has(page.view);
  conversationsList = await mountReleasePage(page);
  await (first ? conversationsList.loaded : conversationsList.refresh());
}
function renderConvList() {
  conversationsList?.render(DM_TEMPLATES);
}

const hashName = (n) => (String(n || "").startsWith("#") ? String(n) : "#" + n);

function conversationPathForKey(key) {
  if (key?.startsWith("tpl:")) return pathForConversation("template", key.slice(4));
  if (key?.startsWith("dm:")) return pathForConversation("dm", key.slice(3));
  if (key?.startsWith("ch:")) {
    const channelId = key.slice(3);
    const ch = CHANNELS.find((item) => item.channelId === channelId);
    return pathForConversation(conversationKindForChannel(ch), channelId);
  }
  return pathForView("channels");
}

function conversationExists(key) {
  if (key?.startsWith("tpl:")) return conversationTemplates.some((template) => template.id === key.slice(4));
  if (key?.startsWith("dm:")) return DMS.some((d) => d.channelId === key.slice(3));
  if (key?.startsWith("ch:")) return CHANNELS.some((c) => c.channelId === key.slice(3));
  return false;
}

// Central selection router: highlight the row + paint its editor (both the release page's). Guards
// unsaved edits.
const conversationDirty = () => Boolean(conversationsList?.dirty());
async function selectConv(key, { history = "push", canonicalize = false } = {}) {
  const requestedKey = key;
  if (key && !conversationExists(key)) key = null;
  if (conversationDirty() && key !== selectedConv) {
    const ok = await confirmDialog({
      title: "Discard unsaved changes?",
      body: "This conversation has unsaved edits. Switching away will lose them.",
      confirmLabel: "Discard",
      danger: true,
    });
    if (!ok) {
      const currentPath = conversationPathForKey(selectedConv);
      if (window.location.pathname !== currentPath) window.history.replaceState({ view: "channels", conversation: selectedConv }, "", currentPath);
      return false;
    }
  }
  if (selectedConv !== key || !conversationDirty()) {
    selectedConv = key;
    conversationsList?.selected(key);
  }

  const path = conversationPathForKey(key);
  const state = { view: "channels", conversation: key };
  if (history === "replace" || (canonicalize && window.location.pathname !== path)) window.history.replaceState(state, "", path);
  else if (history === "push" && window.location.pathname !== path) window.history.pushState(state, "", path);
  return !requestedKey || Boolean(key);
}

// ── Shared checklist helpers (MCP list, filter box, "N of M enabled" count) ───────

function mcpEntryId(entry) {
  return String(entry?.id || entry?.name || "");
}

// The lists an MCP box edits: the ONE list of selected connections every harness reads
// (`connections`, src/config/connection-list.ts), and, in a conversation whose channel account
// keeps its own, that account's list (`codex-channel`). A row of the one list is keyed by its
// connection key, so an entry selected from either harness catalog is one row.
const MCP_LISTS = MCP_LIST_IDS;
const mcpKeyFor = (list, entry) => (list === "connections" ? connectionEntryKey(entry) : mcpEntryId(entry));
const mcpBoxLists = (box) => ["connections", ...(box.dataset.mcpChannelId ? ["codex-channel"] : [])];

function mcpBoxState(box) {
  try {
    const parsed = JSON.parse(box.dataset.mcpSelections || "{}");
    return Object.fromEntries(MCP_LISTS.map((list) => [list, Array.isArray(parsed[list]) ? parsed[list].map(String) : []]));
  } catch {
    return Object.fromEntries(MCP_LISTS.map((list) => [list, []]));
  }
}

function initializeMcpBox(box, { connections = [], "codex-channel": channelCodex = [] } = {}) {
  box.dataset.kind = "m";
  box.dataset.mcpSelections = JSON.stringify({
    connections: connections.map((entry) => mcpKeyFor("connections", entry)).filter(Boolean),
    "codex-channel": channelCodex.map(mcpEntryId).filter(Boolean),
  });
  // Preserve already-saved objects when discovery is unavailable/offline so an unrelated Save
  // round-trips them instead of silently erasing access.
  box._mcpOriginals = { connections: [...connections], "codex-channel": [...channelCodex] };
}

function captureMcpSelection(box) {
  // Before the first paint the box holds no checkboxes: reading them would store [] and erase the
  // saved selection the box was initialized with. Only a painted box ("both") reports what is ticked.
  if (box.dataset.engine !== "both") return;
  let state = mcpBoxState(box);
  for (const list of mcpBoxLists(box)) {
    const visible = [...box.querySelectorAll(`input[type="checkbox"][data-mcp-engine="${list}"]:checked`)].map((input) => input.value);
    state = captureGrantMcpSelection(state, list, visible, Boolean(box.dataset.mcpLoading));
  }
  box.dataset.mcpSelections = JSON.stringify(state);
}

function catalogWithSavedEntries(box, list) {
  const catalog = AVAILABLE_MCPS[list === "codex-channel" ? `codex-channel:${box.dataset.mcpChannelId}` : list] || [];
  const state = mcpBoxState(box);
  const wanted = new Set(state[list]);
  const merged = [...catalog];
  const known = new Set(merged.map((entry) => mcpKeyFor(list, entry)));
  for (const original of box._mcpOriginals?.[list] || []) {
    const id = mcpKeyFor(list, original);
    if (!id || !wanted.has(id) || known.has(id)) continue;
    merged.push({ ...original, key: id, connected: false, selectable: false, admissionReason: "is no longer available in the host catalog" });
    known.add(id);
  }
  return merged;
}

function mcpCheckboxItem(list, entry, selected) {
  const value = mcpKeyFor(list, entry);
  // Which harness cannot open it, beside the entry (src/gateway/connection-availability.ts).
  const note = entry.note ? ` <span class="mcp-note">${escapeHtml(entry.note)}</span>` : "";
  if (entry.selectable === false) return { value,
    locked: !selected.includes(value),
    labelHtml: `${escapeHtml(entry.name)} <span class="off-badge">unavailable</span> <span>${escapeHtml(entry.admissionReason || "no admissible transport")}</span>${note}` };
  if (!entry.connected) return { value, labelHtml: `${escapeHtml(entry.name)} <span class="off-badge">offline</span>${note}` };
  return note ? { value, labelHtml: `${escapeHtml(entry.name)}${note}` } : { value, label: entry.name };
}

function paintAllMcpBoxes(box) {
  box.replaceChildren();
  box.classList.remove("empty");
  for (const list of mcpBoxLists(box)) {
    const section = document.createElement("section");
    section.className = "mcp-engine-group";
    section.innerHTML = `<h5>${list === "codex-channel" ? "Codex (channel account)" : "Connections (every harness)"}</h5>`;
    const checks = document.createElement("div");
    const selected = mcpBoxState(box)[list];
    const items = catalogWithSavedEntries(box, list).map(entry => mcpCheckboxItem(list, entry, selected));
    checkboxList(checks, items, selected, "value", "label");
    for (const input of checks.querySelectorAll('input[type="checkbox"]')) input.dataset.mcpEngine = list;
    section.appendChild(checks);
    box.appendChild(section);
  }
}

async function loadMcpCatalog(list, channelId = "") {
  const key = list === "codex-channel" && channelId ? `codex-channel:${channelId}` : list;
  if (Array.isArray(AVAILABLE_MCPS[key])) return AVAILABLE_MCPS[key];
  if (!MCP_CATALOG_LOADS[key]) {
    MCP_CATALOG_LOADS[key] = api(`/api/mcp/available?engine=${encodeURIComponent(list)}${channelId && list === "codex-channel" ? `&channelId=${encodeURIComponent(channelId)}` : ""}`)
      .then((result) => {
        // A row of the one list carries its key as `id`; keep it as `key` for mcpKeyFor.
        AVAILABLE_MCPS[key] = Array.isArray(result.servers) ? result.servers.map((row) => (list === "connections" ? { ...row, key: row.id } : row)) : [];
        return AVAILABLE_MCPS[key];
      })
      .finally(() => {
        delete MCP_CATALOG_LOADS[key];
      });
  }
  return MCP_CATALOG_LOADS[key];
}

// The box no longer depends on the picked harness (there is one list); `channelId` adds the
// channel account's own list where the conversation signs in with one.
async function renderMcpBoxForEngine(box, _engineValue, countEl, channelId = "") {
  captureMcpSelection(box);
  box.dataset.engine = "both";
  box.dataset.mcpChannelId = channelId;
  const lists = mcpBoxLists(box);
  const keyFor = list => list === "codex-channel" ? `codex-channel:${channelId}` : list;
  const missing = lists.filter(list => !Array.isArray(AVAILABLE_MCPS[keyFor(list)]));
  if (missing.length) {
    box.dataset.mcpLoading = "both";
    box.classList.add("empty");
    box.textContent = "loading MCP lists…";
    updateChecksCount(box, countEl);
    await Promise.all(missing.map(async list => {
      try { await loadMcpCatalog(list, list === "codex-channel" ? channelId : ""); }
      catch { AVAILABLE_MCPS[keyFor(list)] = []; }
    }));
    if (!box.isConnected || box.dataset.mcpChannelId !== channelId) return;
  }
  delete box.dataset.mcpLoading;
  paintAllMcpBoxes(box);
  updateChecksCount(box, countEl);
}

// The entries to store for `list`: a catalog row stores what selecting it stores (`selection`,
// every harness descriptor that opens it); a saved entry the catalog no longer offers round-trips
// verbatim, and every save is revalidated by the backend.
function selectedMcpEntries(box, list) {
  captureMcpSelection(box);
  const selected = mcpBoxState(box)[list];
  const available = catalogWithSavedEntries(box, list);
  return selected.map((id) => {
    const entry = available.find((candidate) => mcpKeyFor(list, candidate) === id);
    const original = box._mcpOriginals?.[list]?.find((candidate) => mcpKeyFor(list, candidate) === id);
    if (entry?.selectable === false && original) return original;
    if (list === "connections") return entry?.selection || original || null;
    return entry;
  }).filter(Boolean);
}

function openOrganizationGrants() {
  window.history.pushState({ view: "skills" }, "", "/skills#organization");
  setView("skills", { history: "none" });
}

// Skills/connectors share one editor at each tier. Its MCP state keeps independent Claude/Codex
// selections while the engine dropdown switches the visible catalog.
function buildAccessGrantsEditor(cfg = {}, { tier = "organization", ownerId = "" } = {}) {
  const el = document.createElement("div");
  el.className = "access-grants-editor";
  el.innerHTML = `
    <div class="grid grid-2">
      <label class="field"><span>Connector harness</span><select class="grant-engine"></select></label>
    </div>
    <div class="grid grid-2">
      <div class="col tools-col">
        <div class="checks-head"><h4>MCP servers</h4><span class="checks-count grant-mcps-count"></span></div>
        <input type="search" class="checks-filter grant-mcps-filter" placeholder="Filter servers…" autocomplete="off" />
        <div class="grant-mcps checks"></div>
      </div>
      <div class="col tools-col">
        <div class="checks-head"><h4>Skills</h4><span class="checks-count grant-skills-count"></span></div>
        <input type="search" class="checks-filter grant-skills-filter" placeholder="Filter skills…" autocomplete="off" />
        <div class="grant-skills checks"></div>
      </div>
    </div>`;
  const engineSelect = el.querySelector(".grant-engine");
  engineSelect.innerHTML = engineOptionsHtml();
  engineSelect.value = effectiveEngine(GLOBAL_ENGINE) || "claude";
  if (engineSelect.selectedIndex < 0) engineSelect.selectedIndex = 0;
  const mcpsBox = el.querySelector(".grant-mcps");
  const mcpsCount = el.querySelector(".grant-mcps-count");
  initializeMcpBox(mcpsBox, { connections: cfg.allowedMcps || [] });
  const skillsBox = el.querySelector(".grant-skills");
  skillsBox.dataset.kind = "s";
  const skillOptions = accessGrantSkillOptions(SKILLS, cfg.skills || [], { personal: PERSONAL_SKILLS, ownerId: tier === "user" ? ownerId : "" });
  checkboxList(skillsBox, skillOptions, accessGrantSkillSelection(skillOptions, cfg.skills || []));
  wireChecksTools(mcpsBox, el.querySelector(".grant-mcps-filter"), mcpsCount);
  wireChecksTools(skillsBox, el.querySelector(".grant-skills-filter"), el.querySelector(".grant-skills-count"));
  mcpsBox.addEventListener("change", () => captureMcpSelection(mcpsBox));
  renderMcpBoxForEngine(mcpsBox, engineSelect.value, mcpsCount);
  engineSelect.addEventListener("change", (event) => {
    event.stopPropagation(); // catalog view switch, not a persisted grant change
    renderMcpBoxForEngine(mcpsBox, engineSelect.value, mcpsCount);
  });
  el.dataset.tier = tier;
  return {
    el,
    getValues: () => ({
      skills: checkedValues(skillsBox),
      // ONE list of selected connections, every harness descriptor an entry carries.
      allowedMcps: selectedMcpEntries(mcpsBox, "connections"),
    }),
  };
}

// Update a "N of M enabled" count element from a checklist box.
function updateChecksCount(box, countEl) {
  if (!countEl) return;
  const total = box.querySelectorAll('input[type="checkbox"]').length;
  const on = box.querySelectorAll("input:checked").length;
  countEl.textContent = total ? `${on} of ${total} enabled` : "";
}

// Wire a filter <input> to hide non-matching checklist labels, and keep a count live.
function wireChecksTools(box, filterInput, countEl) {
  const refresh = () => updateChecksCount(box, countEl);
  if (filterInput) {
    filterInput.addEventListener("input", () => {
      const q = filterInput.value.trim().toLowerCase();
      for (const lbl of box.querySelectorAll("label")) lbl.style.display = !q || lbl.textContent.toLowerCase().includes(q) ? "" : "none";
    });
  }
  box.addEventListener("change", refresh);
  refresh();
  return refresh;
}

// Both the shared gateway and a channel login use the same private Codex sign-in controls.
// The server returns only a method and the temporary device code; never render raw CLI output.
function mountCodexLoginBox(box, url, { onComplete = () => {} } = {}) {
  const statusEl = box.querySelector(".ch-codex-login-status");
  const deviceBox = box.querySelector(".ch-codex-device-code");
  const deviceSection = box.querySelector(".ch-codex-device-section");
  const apiSection = box.querySelector(".ch-codex-api-section");
  const apiNote = box.querySelector(".ch-codex-api-note");
  const methodSelect = box.querySelector(".ch-codex-login-method");
  const apiKeyInput = box.querySelector(".ch-codex-api-key");
  const cancelButton = box.querySelector(".ch-codex-device-cancel");
  let poll = null;
  let observedPending = false;
  let startedHere = false;
  let latestState = null;
  const paintMethod = () => {
    deviceSection.hidden = methodSelect.value !== "device";
    apiSection.hidden = methodSelect.value !== "api-key";
    apiNote.hidden = methodSelect.value !== "api-key";
  };
  const paint = (state) => {
    latestState = state;
    if (state.phase === "pending" && methodSelect.value !== "device") methodSelect.value = "device";
    paintMethod();
    statusEl.textContent = state.phase === "pending" ? (state.code && state.url ? "Enter this code to finish signing in:" : "Requesting a ChatGPT sign-in code…")
      : state.phase === "failed" ? state.error
      : state.authenticated ? `Signed in with ${state.method === "chatgpt" ? "ChatGPT" : "an API key"}`
      : "No login yet";
    deviceBox.hidden = !(state.phase === "pending" && state.code && state.url);
    if (!deviceBox.hidden) {
      box.querySelector(".ch-codex-device-link").href = state.url;
      box.querySelector(".ch-codex-device-value").textContent = state.code;
    }
    cancelButton.hidden = state.phase !== "pending";
    if (state.phase === "pending") observedPending = true;
    if (state.phase === "complete" && (observedPending || startedHere)) {
      onComplete();
      observedPending = false;
      startedHere = false;
    }
    if (state.phase === "pending" && !poll) {
      poll = setInterval(() => {
        if (!box.isConnected) { clearInterval(poll); poll = null; return; }
        void api(url).then(paint).catch(() => { statusEl.textContent = "Could not check sign-in status"; });
      }, 2000);
    } else if (state.phase !== "pending" && poll) {
      clearInterval(poll);
      poll = null;
    }
  };
  void api(url).then(paint).catch((error) => { statusEl.textContent = `Could not check sign-in: ${error.message}`; });
  methodSelect.addEventListener("change", async () => {
    paintMethod();
    if (methodSelect.value === "api-key" && latestState?.phase === "pending") {
      try { await api(url, { method: "DELETE" }); paint(await api(url)); }
      catch (error) { statusEl.textContent = error.message; }
    }
    if (methodSelect.value !== "device" || latestState?.phase === "pending") return;
    startedHere = true;
    statusEl.textContent = "Starting ChatGPT sign-in…";
    try { paint(await api(url, { method: "POST", body: JSON.stringify({ method: "device" }) })); }
    catch (error) { startedHere = false; statusEl.textContent = error.message; }
  });
  box.querySelector(".ch-codex-device-value").addEventListener("click", async () => {
    const code = box.querySelector(".ch-codex-device-value").textContent;
    if (!code) return;
    const result = box.querySelector(".ch-codex-copy-state");
    try { await navigator.clipboard.writeText(code); result.textContent = "Copied"; }
    catch { result.textContent = "Could not copy code"; }
  });
  box.querySelector(".ch-codex-key-save").addEventListener("click", async () => {
    const key = apiKeyInput.value;
    apiKeyInput.value = "";
    if (!key) { statusEl.textContent = "Enter an OpenAI API key"; return; }
    startedHere = true;
    statusEl.textContent = "Saving API key sign-in…";
    try { paint(await api(url, { method: "POST", body: JSON.stringify({ method: "api-key", key }) })); }
    catch (error) { startedHere = false; statusEl.textContent = error.message; }
  });
  cancelButton.addEventListener("click", async () => {
    try { await api(url, { method: "DELETE" }); paint(await api(url)); }
    catch (error) { statusEl.textContent = error.message; }
  });
  paintMethod();
}

// ── Automations ────────────────────────────────────────────────────────────────
// The health board is ONE view shared with the Activity dashboard: the served release's
// views/automation-board.js (ui/views/automation-board.ts), on the admin surface's API (its
// X-CG-Request marker) with the admin scope, its stylesheet linked from the same release. The ROI
// page is the same view in its "roi" mode, mounted into its own root. The day ranges are kept on the
// administrator's linked chat user (GET/PUT /api/automation-board/preferences), never in the browser.
// A shell without a release (an anchor that predates it) keeps the legacy component at
// /automation-board.js.
const boardMounts = new Map();
function mountBoard(rootId, extra, what) {
  if (boardMounts.has(rootId)) return boardMounts.get(rootId);
  const mounted = (async () => {
    const host = document.getElementById(rootId);
    if (UI_RELEASE.rev && host) {
      // Literal specifiers, so the UI boundary check can prove each is a module of the release.
      const [{ mountAutomationBoard }, { ensureStyles }, { adminSurface }] = await Promise.all([
        import("cg-ui/views/automation-board.js"), import("cg-ui/kit/styles.js"), import("cg-ui/kit/page.js")]);
      await ensureStyles(["kit/kit.css", "views/automation-board.css"]);
      releaseSurface ??= adminSurface();
      mountAutomationBoard(host, {
        api: releaseSurface.api, page: extra.page === "roi" ? "roi" : "board", adminConsole: true,
        endpoints: { base: "/api/automation-board", preferences: "/api/automation-board/preferences", preferencesMethod: "PUT" },
        hrefs: { board: "/automations", roi: "/roi" },
      });
      return;
    }
    const board = await import("/automation-board.js");
    if (!document.getElementById("automation-board-css")) {
      const style = document.createElement("style");
      style.id = "automation-board-css";
      style.textContent = board.AUTOMATION_BOARD_CSS;
      document.head.append(style);
    }
    board.automationBoardBrowser({ boardApi: "/api/automation-board", boardHeaders: { "X-CG-Request": "1" }, adminConsole: true, roiHref: "/roi", boardHref: "/automations", rootId, ...extra }, window);
  })().catch((error) => {
    boardMounts.delete(rootId);
    const host = document.getElementById(rootId);
    if (host) host.textContent = `Couldn’t load ${what}: ${error.message}`;
  });
  boardMounts.set(rootId, mounted);
  return mounted;
}
const loadSchedules = () => mountBoard("ab-root", {}, "automations");
const loadRoi = () => mountBoard("roi-root", { page: "roi" }, "ROI");

let scheduleHistory = null;
let scheduleHistoryRequest = 0;
let scheduleRunRequest = 0;
let scheduleHistoryTimer = null;

function closeScheduleHistory() {
  clearInterval(scheduleHistoryTimer);
  scheduleHistoryTimer = null;
  document.getElementById("schedule-history-modal").hidden = true;
  scheduleHistory = null;
  scheduleHistoryRequest++;
  scheduleRunRequest++;
}

function openScheduleHistory(schedule = null) {
  clearInterval(scheduleHistoryTimer);
  scheduleHistory = { schedule, runs: [], before: null, loading: false, detailLoading: false, selectedRun: null };
  scheduleRunRequest++;
  document.getElementById("schedule-history-title").textContent = schedule ? `${schedule.description || "Automation"} · Run history` : "All automation run history";
  document.getElementById("schedule-history-summary").innerHTML = "";
  document.getElementById("schedule-history-list").textContent = "Loading runs…";
  document.getElementById("schedule-history-detail").hidden = true;
  document.getElementById("schedule-history-more").hidden = true;
  document.getElementById("schedule-history-modal").hidden = false;
  document.getElementById("schedule-history-close").focus();
  loadScheduleHistory();
  scheduleHistoryTimer = setInterval(() => {
    if (!scheduleHistory || scheduleHistory.loading || scheduleHistory.detailLoading) return;
    loadScheduleHistory(false, true);
  }, 5000);
}

async function loadScheduleHistory(older = false, automatic = false) {
  if (!scheduleHistory) return;
  const state = scheduleHistory;
  if (state.loading) return;
  state.loading = true;
  const request = ++scheduleHistoryRequest;
  const errorEl = document.getElementById("schedule-history-error");
  const refresh = document.getElementById("schedule-history-refresh");
  const more = document.getElementById("schedule-history-more");
  errorEl.hidden = true;
  refresh.disabled = more.disabled = true;
  try {
    const path = state.schedule ? `/api/schedules/${encodeURIComponent(state.schedule.id)}/runs` : "/api/schedule-runs";
    const query = new URLSearchParams({ limit: "30" });
    if (older && state.before) query.set("before", state.before);
    const result = await api(`${path}?${query}`);
    if (request !== scheduleHistoryRequest || scheduleHistory !== state) return;
    const keepOlder = automatic && state.runs.length > 30;
    const freshIds = new Set(result.runs.map((run) => run.id));
    state.runs = older ? [...state.runs, ...result.runs] : keepOlder ? [...result.runs, ...state.runs.filter((run) => !freshIds.has(run.id))] : result.runs;
    if (!keepOlder) state.before = result.nextBefore;
    document.getElementById("schedule-history-summary").innerHTML = state.schedule ? automationSummaryMarkup(result.summary) : "";
    const list = document.getElementById("schedule-history-list");
    list.innerHTML = state.runs.length ? state.runs.map((run, index) => `<button class="schedule-run-row" type="button" data-run-index="${index}">
      <span><span class="dot ${automationStatusTone(run.status)}"></span> ${escapeHtml(automationStatusLabel(run.status))}</span>
      <strong>${escapeHtml(run.description || run.scheduleId)}</strong><span>${escapeHtml(run.channelName || run.channelId)}</span>
      <time>${escapeHtml(new Date(run.startedAt || run.scheduledAt).toLocaleString())}</time>
    </button>`).join("") : '<p class="hint">No recorded runs yet.</p>';
    for (const button of list.querySelectorAll("button")) button.addEventListener("click", () => openScheduleRun(state.runs[Number(button.dataset.runIndex)].id));
    more.hidden = !state.before;
    if (state.selectedRun) await openScheduleRun(state.selectedRun, true);
  } catch (error) {
    if (request !== scheduleHistoryRequest) return;
    errorEl.textContent = error.message || "Could not load automation history.";
    errorEl.hidden = false;
    if (!state.runs.length) document.getElementById("schedule-history-list").textContent = "History unavailable.";
  } finally {
    state.loading = false;
    if (request === scheduleHistoryRequest) refresh.disabled = more.disabled = false;
  }
}

async function openScheduleRun(id, automatic = false) {
  const state = scheduleHistory;
  if (!state || (automatic && state.detailLoading)) return;
  state.selectedRun = id;
  state.detailLoading = true;
  const request = ++scheduleRunRequest;
  const detail = document.getElementById("schedule-history-detail");
  detail.hidden = false;
  if (!automatic) detail.textContent = "Loading run details…";
  try {
    const { run } = await api(`/api/schedule-runs/${encodeURIComponent(id)}`);
    if (request !== scheduleRunRequest || state !== scheduleHistory) return;
    detail.innerHTML = automationRunMarkup(run);
    if (!automatic) detail.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    if (request !== scheduleRunRequest || state !== scheduleHistory) return;
    detail.textContent = error.message || "Could not load this run.";
  } finally {
    if (request === scheduleRunRequest) state.detailLoading = false;
  }
}

// ── Users ───────────────────────────────────────────────────────────────────────
// The organization-wide user directory the shell's own pickers and names read. The Users page is a
// page of the dashboard release (ui/admin-pages/users.ts): it reads the same directory and hands
// it back (usersHost), and it reads it again when the shell's directory changes under it.
async function loadUsers() {
  const { users } = await api("/api/users");
  USERS = users;
  releaseMounts.get("users")?.then((page) => page?.refresh?.()).catch(() => {});
}

// ── Settings ────────────────────────────────────────────────────────────────────
function updateConnectionSummary(banner, connection) {
  const badge = banner.closest(".setcard").querySelector(".setcard-state");
  const state = connection?.connected ? "Connected" : ({
    connecting: "Connecting…", disconnecting: "Disconnecting…", error: "Connection error",
  })[connection?.status] || "Not connected";
  badge.textContent = state;
  badge.dataset.tone = connection?.connected ? "ok" : connection?.status === "error" ? "error" : "";
}

function renderSlackStatus(slack) {
  // The Make.com help block names the bot's own member ID once Slack is connected.
  for (const el of document.querySelectorAll("[data-bot-user-id]")) if (slack?.botUserId) el.textContent = slack.botUserId;
  const el = document.getElementById("slack-status");
  if (!slack) return;
  updateConnectionSummary(el, slack);
  if (slack.connected) {
    el.className = "status-banner ok";
    el.textContent = `● Connected as @${slack.user} in ${slack.team}`;
  } else if (slack.status === "connecting") {
    el.className = "status-banner";
    el.textContent = "○ Connecting…";
  } else if (slack.status === "error") {
    el.className = "status-banner bad";
    el.textContent = `● Connection error: ${slack.error || "unknown"}`;
  } else {
    el.className = "status-banner";
    el.textContent = "○ Not connected — enter tokens below and save.";
  }
}

// Google Chat / Teams connection banners. Same vocabulary as the Slack one so an operator reads
// all three the same way; driven by the per-platform snapshot the settings payload carries.
function renderPlatformStatus(id, platform) {
  const el = document.getElementById(id);
  if (!el) return;
  const connection = platform?.connection;
  updateConnectionSummary(el, connection);
  if (connection?.connected) {
    el.className = "status-banner ok";
    el.textContent = `● Connected${connection.detail ? ` — ${connection.detail}` : ""}`;
  } else if (connection?.status === "connecting") {
    el.className = "status-banner";
    el.textContent = "○ Connecting…";
  } else if (connection?.status === "error") {
    el.className = "status-banner bad";
    el.textContent = `● Connection error: ${connection.error || "unknown"}`;
  } else {
    el.className = "status-banner";
    el.textContent = "○ Not connected — fill in the credentials below, save, then Connect.";
  }
}

function tokenState(has, last4 = "") {
  return has ? (last4 ? `set · ••••${last4}` : "set") : "not set";
}

function syncComposioModeUi() {
  const mode = document.getElementById("set-composio-mode")?.value === "sdk" ? "sdk" : "personal";
  GLOBAL_COMPOSIO_MODE = mode;
  const entitled = document.getElementById("set-composio-mode")?.dataset.sdkEntitled === "true";
  document.getElementById("composio-personal-url-field").hidden = mode !== "personal";
  const sdkField = document.getElementById("composio-sdk-key-field");
  if (sdkField) sdkField.hidden = mode !== "sdk";
  const policy = document.getElementById("composio-sdk-policy");
  if (policy) syncComposioPolicyUi(policy, { sdkMode: mode === "sdk", entitled });
  const help = document.getElementById("composio-mode-help");
  if (help) {
    help.textContent = mode === "sdk"
      ? (entitled ? "Enterprise · Beta. Stable identity per Slack user/channel; separate sessions per Slack thread. Only channel managers manage shared connections." : "Enterprise · Beta. An active Enterprise license is required. Save Personal tokens mode or activate an Enterprise license to restore integrations.")
      : "Uses the saved token on each user (composio-user) and on each channel (composio-agent). There is no organization-wide fallback.";
  }
}

// The settings "clear" buttons arm a pending delete that applies on Save (batch-save model,
// same as the checkbox they replaced). Toggling is purely visual until the save handler reads
// the .armed class; disarmClearTok resets one after a successful save.
function disarmClearTok(btn) {
  if (!btn) return;
  btn.classList.remove("armed");
  btn.textContent = "clear";
  btn.title = "Remove this saved token when you save";
}
function toggleClearTok(btn) {
  const armed = btn.classList.toggle("armed");
  btn.textContent = armed ? "clear ✓" : "clear";
  btn.title = armed ? "This saved token will be removed when you save" : "Remove this saved token when you save";
  markSettingsDirty();
}

// The Settings page's navigation (ui/admin-pages/settings.ts). A call made before the page is
// mounted (the boot's /settings#<id> address, say) runs once the boot has mounted it.
const SETTINGS_PAGE = RELEASE_PAGES.find((page) => page.view === "settings") || null;
const settingsPageWaiting = [];
function mountSettingsPage() {
  if (!SETTINGS_PAGE) return Promise.reject(new Error("This dashboard release has no Settings page"));
  return mountReleasePage(SETTINGS_PAGE).then((page) => {
    settingsPageMounted = page;
    for (const call of settingsPageWaiting.splice(0)) call(page);
    return page;
  });
}
const withSettingsPage = (call) => (settingsPageMounted ? call(settingsPageMounted) : void settingsPageWaiting.push(call));
const settingsNavigation = {
  choose: (sec, options) => withSettingsPage((page) => page.choose(sec, options)),
  reveal: (target, title) => withSettingsPage((page) => page.reveal(target, title)),
  enter: (hash) => withSettingsPage((page) => page.enter(hash)),
  setLegacyKeyAvailable: (present) => withSettingsPage((page) => page.setLegacyKeyAvailable(present)),
};

function refreshFeatureCards() {
  for (const card of document.querySelectorAll("[data-feature-toggle]")) {
    const on = document.getElementById(card.dataset.featureToggle).checked;
    card.querySelector(".setcard-state").textContent = on ? "On" : "Off";
    const fields = card.querySelector(".feature-fields");
    if (fields) fields.hidden = !on;
  }
  for (const fields of document.querySelectorAll("[data-requires-setting]")) {
    fields.hidden = !document.getElementById(fields.dataset.requiresSetting).checked;
  }
  for (const card of document.querySelectorAll(".setcard[data-engine-id]")) {
    const enabled = ENGINE_ENABLED[card.dataset.engineId] !== false;
    const state = enabled ? "On" : "Off";
    const badge = card.querySelector(".setcard-state");
    if (badge.textContent !== state) card.open = enabled;
    badge.textContent = state;
  }
}

// ── Settings: the one global Save's "Unsaved changes" state belongs to the Settings page ──────
const settingsDirty = () => settingsPageMounted?.dirty() === true;
function markSettingsDirty() {
  settingsPageMounted?.markDirty();
}

// Whether an opt-in harness's own provider credential is configured, by engine id. Filled from the
// settings payload; used only to annotate the toggle, never to gate it (an admin may legitimately
// switch a harness on and paste its key in the same save).
const SETTINGS_HAVE_PROVIDER_KEY = {};

// The Anthropic-compatible provider harnesses (/api/settings `qwenProviders`) and the cards
// rendered for them. `collectSettings` reads the cards rather than fixed element ids, so the
// save body carries exactly the providers the server declared.
let QWEN_ENGINE_IDS = [];
let QWEN_PROVIDER_CARDS = [];
let TERMINAL_HARNESS_CARDS = [];

async function copyTerminalCommand(command) {
  try {
    await navigator.clipboard.writeText(command);
    return true;
  } catch {
    // Self-hosted HTTP pages may have no Clipboard API. Keep a user-initiated copy available.
    const input = document.createElement("textarea");
    input.value = command;
    input.style.cssText = "position:fixed;opacity:0;pointer-events:none";
    document.body.append(input);
    try {
      input.select();
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      input.remove();
    }
  }
}

function paintTerminalHarnesses(harnesses, settings) {
  const tpl = document.getElementById("terminal-harness-tpl");
  if (!tpl) return;
  for (const old of document.querySelectorAll(".terminal-harness-card")) old.remove();
  TERMINAL_HARNESS_CARDS = [];
  for (const harness of harnesses || []) {
    const card = tpl.content.firstElementChild.cloneNode(true);
    const at = (role) => card.querySelector(`[data-role="${role}"]`);
    card.dataset.engineId = harness.id;
    at("label").textContent = harness.label;
    at("description").textContent = harness.description;
    at("command").textContent = harness.command;
    const copy = at("copy-command");
    copy.setAttribute("aria-label", `Copy ${harness.label} terminal command`);
    copy.addEventListener("click", async () => {
      at("copy-state").textContent = "Copying…";
      const copied = await copyTerminalCommand(harness.command);
      at("copy-state").textContent = copied ? "Copied" : "Could not copy — select the command and copy it manually.";
      copy.focus();
    });
    const modelSelect = at("default-model");
    const effortSelect = at("default-effort");
    syncModelOptions({ modelSelect, engine: harness.id, value: settings[harness.modelField] || "", blankLabel: "provider default" });
    syncDefaultEffort(modelSelect, effortSelect, harness.id, settings[harness.effortField]);
    tpl.parentNode.insertBefore(card, tpl);
    TERMINAL_HARNESS_CARDS.push({ ...harness, modelSelect, effortSelect });
  }
}

function collectTerminalHarnesses() {
  return Object.fromEntries(TERMINAL_HARNESS_CARDS.flatMap((card) => [
    [card.modelField, card.modelSelect.value], [card.effortField, card.effortSelect.value],
  ]));
}

// One settings card per provider, cloned from the template that marks where they belong. Rendered
// as SIBLINGS of the other cards (not nested in a wrapper) so the settings search, the jump nav
// and the section's own spacing treat them like any hand-written card.
function paintQwenProviders(providers) {
  const tpl = document.getElementById("qwen-provider-tpl");
  if (!tpl) return;
  for (const old of document.querySelectorAll(".qwen-provider-card")) old.remove();
  QWEN_PROVIDER_CARDS = [];
  for (const p of providers || []) {
    const card = tpl.content.firstElementChild.cloneNode(true);
    const at = (role) => card.querySelector(`[data-role="${role}"]`);
    card.dataset.engineId = p.id;
    at("label").textContent = p.label;
    at("description").textContent = p.description || "";
    at("endpoint-hint").textContent = p.endpointHint || "";
    const keyInput = at("api-key");
    const urlInput = at("base-url");
    const modelSelect = at("default-model");
    const effortSelect = at("default-effort");
    const clearBtn = at("clear-key");
    // An endpoint the provider ships is a placeholder (blank = keep it); one only the operator can
    // know is not, so the box says so instead of implying a default exists.
    urlInput.placeholder = p.defaultBaseUrl || "required — paste your account's endpoint";
    urlInput.value = p.baseUrl || "";
    at("key-state").textContent = tokenState(p.hasApiKey, p.apiKeyLast4);
    attachReveal(keyInput, { has: p.hasApiKey, last4: p.apiKeyLast4 || "", fetch: revealSecret("settings", p.apiKeyField) });
    // The button sits inside the field's <label>; preventDefault stops the click focusing the input.
    clearBtn.addEventListener("click", (e) => { e.preventDefault(); toggleClearTok(clearBtn); });
    syncModelOptions({ modelSelect, engine: p.id, value: p.defaultModel || "", blankLabel: "provider default" });
    syncDefaultEffort(modelSelect, effortSelect, p.id, p.defaultEffort);
    // Say WHERE the list came from: a stale shipped list and a live account list look identical in
    // a picker, and the difference decides whether a missing model is a typo or a missing key.
    const catalog = ENGINE_MANIFESTS.find((m) => m.id === p.id)?.modelCatalog;
    at("catalog-note").textContent = catalog?.source === "live"
      ? `Read from the account itself${catalog.refreshedAt ? ` · refreshed ${new Date(catalog.refreshedAt).toLocaleString()}` : ""}.`
      : (p.hasApiKey
        ? "Built-in list — the account's own list could not be read. Check the key and endpoint, then reload."
        : "Built-in list. Save an API key to read the account's own models.");
    tpl.parentNode.insertBefore(card, tpl);
    QWEN_PROVIDER_CARDS.push({ ...p, keyInput, urlInput, modelSelect, effortSelect, clearBtn });
  }
}

// The provider half of the save body: each card's endpoint, default model, and a key only when one
// was typed (write-only) or an explicit clear was armed.
function collectQwenProviders() {
  const body = {};
  for (const card of QWEN_PROVIDER_CARDS) {
    body[card.baseUrlField] = card.urlInput.value;
    body[card.defaultModelField] = card.modelSelect.value;
    body[card.defaultEffortField] = card.effortSelect.value;
    const typed = tokenValue(card.keyInput);
    if (typed) body[card.apiKeyField] = typed;
    if (card.clearBtn.classList.contains("armed")) body[`clear${card.apiKeyField[0].toUpperCase()}${card.apiKeyField.slice(1)}`] = true;
  }
  return body;
}

// ── Settings: engine licenses ─────────────────────────────────────────────────────────────────────
// Every license of each harness, switched on and off here (admin-licenses.js draws the list and
// owns adding, editing, verifying and removing one). Re-rendered — not patched — on every change, so
// the pickers and the "last one standing" lock stay derived from a single source: ENGINE_ENABLED.
// (These are ENGINE licenses. The ChannelGate product license is the Settings page's License card.)
let HEALTH_ENGINES = null; // /api/health → engines: the status shown for a license the gateway ships with
let licensesManager = null;
let gatewayEnginePicker = null; // #set-engine as the harness step of the gateway default

// Where a license the gateway ships with is configured on this page, if it is: its own card, or
// the default-model field named after it.
function builtinLicenseSettings(id) {
  return TERMINAL_HARNESS_CARDS.find((card) => card.id === id)?.modelSelect.closest(".setcard")
    || QWEN_PROVIDER_CARDS.find((card) => card.id === id)?.keyInput.closest(".setcard")
    || document.getElementById(`set-default-${id}-model`)?.closest(".field")
    || null;
}

// The conversations a license can be limited to (Settings can be opened before the Conversations
// page ever loaded its lists, so they are fetched when missing).
async function licenseConversations() {
  // Read-only here: the Conversations page owns its lists and repaints when it loads them.
  let channels = CHANNELS, dms = DMS;
  if (!channels.length && !dms.length) {
    [{ channels }, { dms }] = await Promise.all([api("/api/channels"), api("/api/dms")]);
  }
  const named = [
    ...channels.map((c) => ({ id: c.channelId, label: conversationChannelName(c) || c.name || c.slug || c.channelId })),
    ...dms.map((d) => ({ id: d.channelId, label: `DM · ${d.userName || d.dmUserId || d.slug || d.channelId}` })),
  ];
  return named.filter((place) => place.id).sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
}

function paintEngineLicenses() {
  const root = document.getElementById("engine-enabled-box");
  if (!root || !ENGINE_MANIFESTS.length) return;
  licensesManager ||= mountLicensesManager({
    root,
    api,
    confirm: confirmDialog,
    copyText: copyTerminalCommand,
    mountCodexLogin: mountCodexLoginBox,
    state: () => ({ manifests: ENGINE_MANIFESTS, enabled: ENGINE_ENABLED }),
    health: (id) => HEALTH_ENGINES?.[id] || null,
    setEnabled: (id, on) => {
      ENGINE_ENABLED[id] = on;
      refreshFeatureCards();
      licensesManager.paint();
      // Switching off the license that IS the default re-points the default at one that is on —
      // visibly, in the picker, before the admin saves.
      gatewayEnginePicker?.repaint();
      markSettingsDirty();
    },
    // A license that needs a provider credential of its own says where that lives. Without this the
    // switch reads like every other one and the admin only discovers the missing key when a run
    // fails in Slack.
    builtinNote: (m) => !m.optIn || SETTINGS_HAVE_PROVIDER_KEY[m.id] ? ""
      : m.terminalSetup ? " · configure in a terminal (Settings button)" : " · needs an API key (Settings button)",
    openBuiltin: (m) => builtinLicenseSettings(m.id) ? () => settingsNavigation.reveal(builtinLicenseSettings(m.id)) : null,
    blocked: () => settingsDirty() ? "Save your settings changes first — changing a license reloads this page from the saved settings." : "",
    reload: loadSettings,
    // Only the step this page can account for: its own version → the one the check produced.
    versionMoved: ({ from, to } = {}) => advanceSettingsVersion(from, to),
    // What a license can be limited to: every channel and DM this gateway knows, by name.
    conversations: licenseConversations,
    // The gateway's own Codex sign-in ("Default sign-in" of Codex): ChatGPT or an API key.
    gatewayCodexLogin: {
      url: "/api/gateway/codex-login",
      onComplete: () => {
        // A new sign-in can change what Codex opens: the one list's catalog is read again.
        delete AVAILABLE_MCPS.connections;
        document.dispatchEvent(new CustomEvent("mcp-catalog-changed"));
      },
    },
  });
  licensesManager.paint();
}

// The gateway default as the picker stores it: `engine` + `enginePool`.
function readGatewayEngine() {
  return gatewayEnginePicker
    ? { engine: gatewayEnginePicker.value, enginePool: gatewayEnginePicker.pool }
    : { engine: document.getElementById("set-engine").value };
}

// Read this shell's Settings sections into the API's shape. The Settings page reads its own sections
// and calls this TWICE: once right after a paint (the baseline the page was loaded with) and once on
// Save — what differs between the two is all that gets sent.
function readLegacySettingsForm() {
  for (const id of ["set-max-concurrent-runs", "set-reserved-interactive-runs"]) {
    const input = document.getElementById(id);
    if (!input.checkValidity()) throw new Error(`${id === "set-max-concurrent-runs" ? "Maximum parallel agent runs" : "Reserved interactive slots"} must be a whole number between ${input.min} and ${input.max}.`);
  }

  return {
    // Tokens are write-only: tokenValue() is "" unless the admin actually typed a new one (the
    // fields are pre-filled with the masked stored value, so `.value` is never blank).
    slackBotToken: tokenValue(document.getElementById("set-bot")),
    slackAppToken: tokenValue(document.getElementById("set-app")),
    slackSigningSecret: tokenValue(document.getElementById("set-sign")),
    ...(tokenValue(document.getElementById("set-admin-user")) ? { slackAdminUserToken: tokenValue(document.getElementById("set-admin-user")) } : {}),
    ...(document.getElementById("clear-admin-user").classList.contains("armed") ? { clearSlackAdminUserToken: true } : {}),
    sessionKeepalive: document.getElementById("set-keepalive").value,
    composioMode: document.getElementById("set-composio-mode").value,
    composioSdkPolicy: readComposioPolicy(document.getElementById("composio-sdk-policy")),
    ...(tokenValue(document.getElementById("set-composio-sdk-key")) ? { composioSdkApiKey: tokenValue(document.getElementById("set-composio-sdk-key")) } : {}),
    ...(document.getElementById("clear-composio-sdk-key").classList.contains("armed") ? { clearComposioSdkApiKey: true } : {}),
    composioMcpUrl: document.getElementById("set-composio").value,
    ...(document.getElementById("set-gchat-key").value.trim() ? { googleChatServiceAccountJson: document.getElementById("set-gchat-key").value } : {}),
    ...(document.getElementById("clear-gchat-key").classList.contains("armed") ? { clearGoogleChatServiceAccountJson: true } : {}),
    googleChatConnection: document.getElementById("set-gchat-connection").value,
    googleChatSubscription: document.getElementById("set-gchat-sub").value,
    googleChatBotUserId: document.getElementById("set-gchat-bot").value,
    googleChatReactionTopic: document.getElementById("set-gchat-reaction-topic").value,
    googleChatTextTriggers: document.getElementById("set-gchat-text-triggers").value,
    googleChatAppServiceAccount: document.getElementById("set-gchat-app-sa").value,
    googleChatProjectNumber: document.getElementById("set-gchat-project-number").value,
    googleChatCodeSpaces: document.getElementById("set-gchat-code-spaces").checked,
    teamsAppId: document.getElementById("set-teams-app").value,
    ...(tokenValue(document.getElementById("set-teams-secret")) ? { teamsAppPassword: tokenValue(document.getElementById("set-teams-secret")) } : {}),
    ...(document.getElementById("clear-teams-secret").classList.contains("armed") ? { clearTeamsAppPassword: true } : {}),
    teamsTenantId: document.getElementById("set-teams-tenant").value,
    teamsFilesEnabled: document.getElementById("set-teams-files-enabled").checked,
    teamsFileDriveIds: document.getElementById("set-teams-file-drives").value.split(/[\s,]+/).filter(Boolean),
    teamsAllMessageEvents: document.getElementById("set-teams-all-message-events").checked,
    teamsMeetingTranscripts: {
      enabled: document.getElementById("set-teams-meeting-transcripts").checked,
      organizers: document.getElementById("set-teams-meeting-organizers").value.split(/[\s,]+/).filter(Boolean),
      destination: document.getElementById("set-teams-meeting-destination").value.trim(),
      subjectFilter: document.getElementById("set-teams-meeting-subject").value.trim(),
      prompt: document.getElementById("set-teams-meeting-prompt").value.trim(),
      maxChars: Number(document.getElementById("set-teams-meeting-max").value) || 60000,
    },
    contextWindow: Number(document.getElementById("set-ctxwindow").value) || undefined,
    ...readGatewayEngine(),
    defaultClaudeModel: document.getElementById("set-default-claude-model").value,
    defaultCodexModel: document.getElementById("set-default-codex-model").value,
    defaultClaudeEffort: document.getElementById("set-default-claude-effort").value,
    defaultCodexEffort: document.getElementById("set-default-codex-effort").value,
    ...collectQwenProviders(),
    ...collectTerminalHarnesses(),
    perplexityResearchEnabled: document.getElementById("set-perplexity-research-enabled").checked,
    ...(document.getElementById("set-perplexity-session-token").value ? { perplexitySessionToken: document.getElementById("set-perplexity-session-token").value } : {}),
    ...(document.getElementById("clear-perplexity-session-token").classList.contains("armed") ? { clearPerplexitySessionToken: true } : {}),
    modelShortcuts: collectModelShortcuts(),
    engineEnabled: { ...ENGINE_ENABLED },
    engineFallback: document.getElementById("set-engine-fallback").checked,
    engineFallbackMode: document.getElementById("set-engine-fallback-mode").value,
    maxConcurrentRuns: Number(document.getElementById("set-max-concurrent-runs").value),
    reservedInteractiveRuns: Number(document.getElementById("set-reserved-interactive-runs").value),
    agentsFile: document.getElementById("set-agentsfile").checked,
    agentsInstructions: document.getElementById("set-agents-instructions").value,
    agentMemory: document.getElementById("set-agentmemory").checked,
    memoryReviewEvery: Number(document.getElementById("set-memory-review-every").value),
    memoryReviewModel: document.getElementById("set-memory-review-model").value,
    memoryReviewCodexModel: document.getElementById("set-memory-review-codex-model").value,
    memoryReviewNotify: document.getElementById("set-memory-review-notify").checked,
    publicFileLinksEnabled: document.getElementById("set-public-file-links-enabled").checked,
    emailAccountsEnabled: document.getElementById("set-email-accounts-enabled").checked,
    driveSyncEnabled: document.getElementById("set-drivesync-enabled").checked,
    driveSyncKeyFile: document.getElementById("set-drivesync-keyfile").value,
    ...(document.getElementById("set-drivesync-keyjson").value.trim() ? { driveSyncKeyJson: document.getElementById("set-drivesync-keyjson").value } : {}),
    ...(document.getElementById("clear-drivesync-keyjson").checked ? { clearDriveSyncKeyJson: true } : {}),
    driveSyncSubject: document.getElementById("set-drivesync-subject").value,
    driveSyncIntervalMinutes: Number(document.getElementById("set-drivesync-interval").value) || undefined,
    driveSyncConflict: document.getElementById("set-drivesync-conflict").value,
    driveSyncRclonePath: document.getElementById("set-drivesync-rclone").value,
    // HTTP run API token (write-only): send the new value only if edited/generated; the clear
    // toggle removes it. Leaving the field untouched keeps the stored token.
  };
}

// Paint this shell's Settings sections (and its own state) from a settings answer; `directory` is the
// user directory answer the page read beside it, or null to keep the one already loaded.
function paintLegacySettings(s, directory = null) {
  if (directory) USERS = directory.users || {};
  document.getElementById("set-perplexity-research-enabled").checked = s.perplexityResearch?.enabled === true;
  document.getElementById("set-perplexity-session-token").value = "";
  document.getElementById("perplexity-session-state").textContent = s.perplexityResearch?.hasSessionToken ? "configured" : "not configured";
  // Keep a provider the operator opened or closed by hand across a save/repaint.
  const manualDisclosures = new Map();
  for (const card of document.querySelectorAll("details[data-engine-id]")) {
    if (card.open !== (ENGINE_ENABLED[card.dataset.engineId] !== false)) {
      manualDisclosures.set(card.dataset.engineId, card.open);
    }
  }
  applyEngineManifests(s.engines);
  ENGINE_ENABLED = { ...(s.engineEnabled || {}) };
  // Before the licenses paint: they annotate an opt-in license whose provider key is still missing.
  paintQwenProviders(s.qwenProviders);
  for (const p of s.qwenProviders || []) SETTINGS_HAVE_PROVIDER_KEY[p.id] = p.hasApiKey === true;
  paintTerminalHarnesses(s.terminalHarnesses, s);
  paintEngineLicenses();
  document.getElementById("state-bot").textContent = tokenState(s.tokens.hasBotToken, s.tokens.botTokenLast4);
  document.getElementById("state-app").textContent = tokenState(s.tokens.hasAppToken, s.tokens.appTokenLast4);
  document.getElementById("state-sign").textContent = s.tokens.hasSigningSecret ? "set" : "not set";
  attachReveal(document.getElementById("set-bot"), { has: s.tokens.hasBotToken, last4: s.tokens.botTokenLast4, fetch: revealSecret("settings", "slackBotToken") });
  attachReveal(document.getElementById("set-app"), { has: s.tokens.hasAppToken, last4: s.tokens.appTokenLast4, fetch: revealSecret("settings", "slackAppToken") });
  attachReveal(document.getElementById("set-sign"), { has: s.tokens.hasSigningSecret, last4: "", fetch: revealSecret("settings", "slackSigningSecret") });
  document.getElementById("state-admin-user").textContent = tokenState(s.tokens.hasAdminUserToken, s.tokens.adminUserTokenLast4);
  attachReveal(document.getElementById("set-admin-user"), { has: s.tokens.hasAdminUserToken, last4: s.tokens.adminUserTokenLast4, fetch: revealSecret("settings", "slackAdminUserToken") });
  document.getElementById("set-keepalive").value = s.sessionKeepalive || "";
  document.getElementById("set-composio-mode").value = s.composioMode === "sdk" ? "sdk" : "personal";
  paintComposioPolicy(document.getElementById("composio-sdk-policy"), s.composioSdkPolicy);
  document.getElementById("set-composio-mode").dataset.sdkEntitled = String(s.composioSdk?.entitled === true);
  document.querySelector('#set-composio-mode option[value="sdk"]').disabled = s.composioSdk?.entitled !== true;
  document.getElementById("set-composio-sdk-key").disabled = s.composioSdk?.entitled !== true;
  GLOBAL_COMPOSIO_MODE = document.getElementById("set-composio-mode").value;
  document.getElementById("composio-sdk-key-state").textContent = tokenState(s.hasComposioSdkApiKey, s.composioSdkApiKeyLast4);
  attachReveal(document.getElementById("set-composio-sdk-key"), "");
  syncComposioModeUi();
  document.getElementById("set-composio").value = s.composioMcpUrl || "";
  // ── Google Chat + Teams ────────────────────────────────────────────────────
  const platformById = Object.fromEntries((s.platforms || []).map((p) => [p.id, p]));
  renderPlatformStatus("gchat-status", platformById.googlechat);
  renderPlatformStatus("teams-status", platformById.msteams);
  document.getElementById("state-gchat-key").textContent = s.googleChat?.hasServiceAccount
    ? `set${s.googleChat.serviceAccountEmail ? ` · ${s.googleChat.serviceAccountEmail}` : ""}`
    : "not set";
  document.getElementById("set-gchat-connection").value = s.googleChat?.connection === "http" ? "http" : "pubsub";
  document.getElementById("set-gchat-sub").value = s.googleChat?.subscription || "";
  document.getElementById("set-gchat-bot").value = s.googleChat?.botUserId || "";
  document.getElementById("set-gchat-reaction-topic").value = s.googleChat?.reactionTopic || "";
  document.getElementById("set-gchat-text-triggers").value = s.googleChat?.textTriggers || "";
  document.getElementById("set-gchat-app-sa").value = s.googleChat?.appServiceAccount || "";
  document.getElementById("set-gchat-project-number").value = s.googleChat?.projectNumber || "";
  document.getElementById("set-gchat-code-spaces").checked = Boolean(s.googleChat?.codeSpaces);
  document.getElementById("gchat-endpoint").textContent = s.googleChat?.eventsEndpoint || "set the Public URL first";
  // No eye toggle on the key: attachReveal drives an <input type=password>, and this is a textarea
  // (a service-account key is multi-line JSON) — the same shape the Drive-sync key field uses. The
  // value is still fetchable through /api/secrets/reveal for an admin who needs it back.
  document.getElementById("set-teams-app").value = s.teams?.appId || "";
  document.getElementById("set-teams-tenant").value = s.teams?.tenantId || "";
  document.getElementById("set-teams-files-enabled").checked = Boolean(s.teams?.filesEnabled);
  document.getElementById("set-teams-file-drives").value = (s.teams?.fileDriveIds || []).join("\n");
  document.getElementById("set-teams-all-message-events").checked = s.teams?.allMessageEvents === true;
  const meetingTranscripts = s.teams?.meetingTranscripts || {};
  document.getElementById("set-teams-meeting-transcripts").checked = meetingTranscripts.enabled === true;
  document.getElementById("set-teams-meeting-organizers").value = (meetingTranscripts.organizers || []).join("\n");
  document.getElementById("set-teams-meeting-destination").value = meetingTranscripts.destination || "";
  document.getElementById("set-teams-meeting-subject").value = meetingTranscripts.subjectFilter || "";
  document.getElementById("set-teams-meeting-prompt").value = meetingTranscripts.prompt || "";
  document.getElementById("set-teams-meeting-max").value = meetingTranscripts.maxChars || 60000;
  // The live subscription state the transport reports (consent, access policy, tenant control).
  const meetingState = platformById.msteams?.connection?.features?.meetingTranscripts;
  document.getElementById("teams-meeting-status").textContent = meetingState?.enabled
    ? `Status: ${[meetingState.message, ...(meetingState.organizers || []).filter((o) => o.state === "error").map((o) => `${o.organizerId}: ${o.message || o.reason}`)].filter(Boolean).join(" ")}`
    : "";
  document.getElementById("state-teams-secret").textContent = tokenState(s.teams?.hasAppPassword, s.teams?.appPasswordLast4);
  attachReveal(document.getElementById("set-teams-secret"), { has: Boolean(s.teams?.hasAppPassword), last4: s.teams?.appPasswordLast4 || "", fetch: revealSecret("settings", "teamsAppPassword") });
  const teamsEndpoint = s.teams?.messagingEndpoint || "set a Public URL first";
  document.getElementById("teams-endpoint").textContent = teamsEndpoint;
  document.getElementById("teams-create-command").textContent = s.teams?.messagingEndpoint
    ? `teams app create --name "ChannelGate" --endpoint "${teamsEndpoint}"`
    : 'teams app create --name "ChannelGate" --endpoint "https://<public-url>/api/teams/messages"';
  document.getElementById("set-ctxwindow").value = s.contextWindow || "";
  // The gateway default: harness → license → "if it fails, also use" (settings `engine` + `enginePool`).
  if (ENGINE_MANIFESTS.length) {
    gatewayEnginePicker ||= mountLicensePicker({ harnessSelect: document.getElementById("set-engine"), env: () => licenseEnv() });
    gatewayEnginePicker.set(s.engine || "", s.enginePool || "");
  } else if (s.engine) document.getElementById("set-engine").value = s.engine;
  GLOBAL_ENGINE = s.engine || "claude";
  syncModelOptions({ modelSelect: document.getElementById("set-default-claude-model"), engine: "claude", value: s.defaultClaudeModel || "", blankLabel: "CLI default" });
  syncModelOptions({ modelSelect: document.getElementById("set-default-codex-model"), engine: "codex", value: s.defaultCodexModel || "", blankLabel: "CLI default" });
  for (const engine of ["claude", "codex"]) {
    syncDefaultEffort(document.getElementById(`set-default-${engine}-model`), document.getElementById(`set-default-${engine}-effort`), engine, s[`default${engine === "claude" ? "Claude" : "Codex"}Effort`]);
  }
  paintModelShortcuts(s.modelShortcuts);
  document.getElementById("set-engine-fallback").checked = s.engineFallback !== false;
  document.getElementById("set-engine-fallback-mode").value = s.engineFallbackMode || "auto";
  document.getElementById("set-max-concurrent-runs").value = s.maxConcurrentRuns ?? 8;
  document.getElementById("set-reserved-interactive-runs").value = s.reservedInteractiveRuns ?? 2;
  document.getElementById("set-agentsfile").checked = s.agentsFile !== false;
  document.getElementById("set-agents-instructions").value = s.agentsInstructions || "";
  document.getElementById("set-agentmemory").checked = s.agentMemory !== false;
  document.getElementById("set-memory-review-every").value = s.memoryReviewEvery ?? 5;
  document.getElementById("set-memory-review-model").value = s.memoryReviewModel || "";
  document.getElementById("set-memory-review-codex-model").value = s.memoryReviewCodexModel || "";
  document.getElementById("set-memory-review-notify").checked = s.memoryReviewNotify !== false;
  document.getElementById("set-public-file-links-enabled").checked = s.publicFileLinksEnabled === true;
  document.getElementById("set-email-accounts-enabled").checked = s.emailAccountsEnabled === true;
  document.getElementById("set-drivesync-enabled").checked = s.driveSyncEnabled === true;
  // Pasted key is write-only: never echo it; show set/not-set + the service-account email to share with.
  document.getElementById("set-drivesync-keyjson").value = "";
  document.getElementById("clear-drivesync-keyjson").checked = false;
  document.getElementById("drivesync-key-state").textContent = s.hasDriveSyncKeyJson
    ? `· key set${s.driveSyncKeyEmail ? " · share folders with " + s.driveSyncKeyEmail : ""}`
    : "· no key";
  document.getElementById("set-drivesync-keyfile").value = s.driveSyncKeyFile || "";
  document.getElementById("set-drivesync-subject").value = s.driveSyncSubject || "";
  document.getElementById("set-drivesync-interval").value = s.driveSyncIntervalMinutes ?? 15;
  document.getElementById("set-drivesync-conflict").value = s.driveSyncConflict || "newer";
  document.getElementById("set-drivesync-rclone").value = s.driveSyncRclonePath && s.driveSyncRclonePath !== "rclone" ? s.driveSyncRclonePath : "";
  renderSlackStatus(s.slack);
  DM_TEMPLATES = s.dmTemplates || DM_TEMPLATES;
  renderConvList();
  // A repaint shows what the daemon STORES, so nothing pending may survive it: an armed clear
  // toggle or a typed write-only value belongs either to a save that already happened or — after a
  // refused one — to a save that never will. They also have to go before the page reads its
  // baseline, or a pending action would be captured as "already the server's state" and never sent.
  for (const btn of document.querySelectorAll("#view-settings .clear-tok.armed, #settings-legacy .clear-tok.armed")) disarmClearTok(btn);
  document.getElementById("set-gchat-key").value = "";
  refreshFeatureCards();
  for (const card of document.querySelectorAll("details[data-engine-id]")) {
    if (manualDisclosures.has(card.dataset.engineId)) card.open = manualDisclosures.get(card.dataset.engineId);
  }
}

// Settings is the release page's (ui/admin-pages/settings.ts): the first call mounts it, and every
// call reads the settings again through it. Without that page (a shell served without its release,
// or a release that failed to load) the settings are still read for the views that depend on them,
// and this shell's own sections go back to their holder.
async function loadSettings() {
  let page = null;
  try {
    page = await mountSettingsPage();
  } catch {
    const holder = document.getElementById("settings-legacy");
    for (const [, section] of SETTINGS_LEGACY_SECTIONS) if (holder && !holder.contains(section)) holder.append(section);
  }
  if (page) return page.reload();
  const [settings, directory] = await Promise.all([
    api("/api/settings"),
    api("/api/users").catch(() => null),
  ]);
  paintLegacySettings(settings, directory);
  await licensesManager?.load();
}

// The features the product license grants gate controls of this shell's sections (src/ee/): the
// Settings page's License card tells it what the license answer says.
function paintLicenseEntitlements(l) {
  const instructions = document.getElementById("set-agents-instructions");
  instructions.readOnly = l.features?.organizationInstructions !== true;
  document.getElementById("organization-instructions-entitlement").textContent = instructions.readOnly
    ? "Enterprise is required to add or edit organization instructions. Saved instructions remain active; you can clear them explicitly. Channel instructions and core safety rules remain available."
    : "Organization defaults follow the existing channel and Lean-mode rules. Saved instructions remain active if the license is downgraded.";
  document.getElementById("clear-organization-instructions").onclick = () => { instructions.value = ""; instructions.dispatchEvent(new Event("input", { bubbles: true })); };
  document.getElementById("set-composio-mode").dataset.sdkEntitled = String(l.features?.composioSdk === true);
  document.querySelector('#set-composio-mode option[value="sdk"]').disabled = l.features?.composioSdk !== true;
  document.getElementById("set-composio-sdk-key").disabled = l.features?.composioSdk !== true;
  syncComposioModeUi();
  document.querySelectorAll('[id^="set-drivesync-"]').forEach((control) => {
    if ("disabled" in control) { control.disabled = l.features?.driveSync !== true; control.title = control.disabled ? "Google Drive sync requires Enterprise" : ""; }
  });
  const domainToggle = document.getElementById("user-auto-approval-enabled");
  if (domainToggle && !domainToggle.checked) domainToggle.disabled = l.features?.companyDomainApproval !== true;
}

function bindSettings() {
  // The Settings page arms its own sections' clear buttons.
  for (const id of ["clear-composio-sdk-key", "clear-admin-user", "clear-gchat-key", "clear-teams-secret", "clear-perplexity-session-token"]) {
    const btn = document.getElementById(id);
    // The button lives inside the field's <label>; preventDefault stops the click from
    // bubbling to the label and focusing the token input.
    btn.addEventListener("click", (e) => { e.preventDefault(); toggleClearTok(btn); });
  }
  document.getElementById("set-composio-mode").addEventListener("change", syncComposioModeUi);
  document.getElementById("composio-sdk-policy").addEventListener("change", syncComposioModeUi);

  mountTeamsDoctor();

  // Connect / disconnect a chat platform without restarting the daemon — the same live-reconnect
  // affordance Slack has had, for the platforms whose credentials live on this page.
  for (const [platform, banner] of [["googlechat", "gchat-status"], ["msteams", "teams-status"]]) {
    for (const action of ["connect", "disconnect"]) {
      const btn = document.getElementById(`${platform === "googlechat" ? "gchat" : "teams"}-${action}`);
      if (!btn) continue;
      btn.addEventListener("click", async (e) => {
        e.preventDefault();
        btn.disabled = true;
        const el = document.getElementById(banner);
        el.className = "status-banner";
        el.textContent = action === "connect" ? "○ Connecting…" : "○ Disconnecting…";
        updateConnectionSummary(el, { status: action === "connect" ? "connecting" : "disconnecting" });
        try {
          const res = await api(`/api/platforms/${platform}/${action}`, { method: "POST" });
          renderPlatformStatus(banner, { connection: res.connection });
        } catch (error) {
          el.className = "status-banner bad";
          el.textContent = `● ${error.message}`;
          updateConnectionSummary(el, { status: "error" });
        } finally {
          btn.disabled = false;
        }
      });
    }
  }

  document.getElementById("reconnect-slack").addEventListener("click", async () => {
    const saved = document.getElementById("settings-saved");
    try {
      const r = await api("/api/slack/reconnect", { method: "POST" });
      renderSlackStatus(r.slack);
      saved.textContent = r.slack.connected ? "✓ reconnected" : "✗ " + (r.slack.error || "failed");
      await loadHealth();
    } catch (e) {
      saved.textContent = "✗ " + e.message;
    }
  });

  document.getElementById("disconnect-slack").addEventListener("click", async () => {
    const r = await api("/api/slack/disconnect", { method: "POST" });
    renderSlackStatus(r.slack);
    await loadHealth();
  });
}

// ── Folder picker (server-side filesystem browser) ─────────────────────────────
let fsTargetInput = null;
let fsCurrentPath = "";

async function fsBrowse(p) {
  const data = await api(`/api/fs/list${p ? `?path=${encodeURIComponent(p)}` : ""}`);
  fsCurrentPath = data.path;
  document.getElementById("fs-current").textContent = data.path;
  const conflict = document.getElementById("fs-conflict");
  const otherAssignments = (Array.isArray(data.assignedConversations) ? data.assignedConversations : [])
    .filter((item) => `${item.isDM || item.type === "im" ? "dm" : "ch"}:${item.channelId}` !== selectedConv);
  if (otherAssignments.length) {
    const names = otherAssignments.map((item) => item.isDM || item.type === "im"
      ? (item.name || item.slug)
      : hashName(item.name || item.slug));
    conflict.textContent = `Already assigned to ${names.join(", ")}. Selecting it links this conversation to the existing folder setup: skills, memory, instructions, mode, network and Drive sync. Harness and model stay independent.`;
    conflict.hidden = false;
  } else {
    conflict.textContent = "";
    conflict.hidden = true;
  }
  document.getElementById("fs-up").disabled = !data.parent;
  document.getElementById("fs-up").dataset.parent = data.parent || "";
  const list = document.getElementById("fs-list");
  list.innerHTML = "";
  // The other allowed roots (Settings → Container runtime) are offered at the primary root.
  for (const root of Array.isArray(data.otherRoots) ? data.otherRoots : []) {
    const row = document.createElement("div");
    row.className = "fs-item";
    row.innerHTML = ICON_FOLDER;
    row.appendChild(document.createTextNode(`${root} (allowed root)`));
    row.addEventListener("click", () => fsBrowse(root));
    list.appendChild(row);
  }
  if (!data.dirs.length && !(data.otherRoots || []).length) {
    list.innerHTML = `<div class="fs-item" style="color:var(--muted);cursor:default">(no sub-folders)</div>`;
  }
  for (const d of data.dirs) {
    const row = document.createElement("div");
    row.className = "fs-item";
    row.innerHTML = ICON_FOLDER;
    row.appendChild(document.createTextNode(d.name));
    row.addEventListener("click", () => fsBrowse(d.path));
    list.appendChild(row);
  }
}

function openFolderPicker(inputEl) {
  fsTargetInput = inputEl;
  document.getElementById("fs-modal").hidden = false;
  fsBrowse(inputEl.value && inputEl.value.startsWith("/") ? inputEl.value : "").catch(() => fsBrowse(""));
}
function closeFolderPicker() {
  document.getElementById("fs-modal").hidden = true;
  fsTargetInput = null;
}

// ── Health ──────────────────────────────────────────────────────────────────────
async function loadHealth() {
  try {
    const h = await api("/api/health");
    const engines = h.engines && typeof h.engines === "object" ? h.engines : { claude: h.claude || {} };
    const firstHealth = !HEALTH_ENGINES;
    HEALTH_ENGINES = engines;
    if (firstHealth) licensesManager?.paint();
    document.getElementById("logout").style.display = h.authEnabled ? "" : "none";
  } catch {
    // The Settings page says when the health endpoint does not answer.
  }
}


// ── Gateway update (sidebar) ─────────────────────────────────────────────────────
// Version chip + one-click transactional update. Health exposes a sanitized durable status, so
// the browser follows its exact transaction through candidate and rollback restarts instead of
// treating any replacement daemon as success.
const UPDATE_PHASES = {
  queued: "queued",
  preflight: "checking host Git, disk, config, service, and daemon health",
  snapshotting: "creating a recovery snapshot",
  checkout: "checking out the candidate",
  installing: "installing exact dependencies",
  auditing: "checking production security advisories",
  testing: "running the regression suite",
  provisioning: "provisioning optional components",
  image: "rebuilding the channel container image",
  restarting: "restarting the gateway",
  verifying: "checking daemon revision, runtime, and chat reconnects",
  rolling_back: "rolling back to the previous revision",
};

function updateResultHtml(transaction) {
  if (transaction.interrupted) {
    const cause = transaction.candidateError ? ` Candidate error: ${transaction.candidateError}` : "";
    return `<span class="statuschip"><span class="dot warn"></span>${escapeHtml(transaction.reason + cause)}</span>`;
  }
  const revision = transaction.runningRevision
    ? ` <code title="${escapeHtml(transaction.runningRevision)}">${escapeHtml(transaction.runningRevision.slice(0, 7))}</code>`
    : "";
  if (transaction.result === "updated" && transaction.imageWarning) {
    return `<span class="statuschip"><span class="dot warn"></span>container image needs attention — ${escapeHtml(transaction.imageWarning)}</span>`;
  }
  if (transaction.result === "updated" && transaction.changed === false) {
    return `<span class="statuschip"><span class="dot ok"></span>repair complete${revision}; restart verified</span>`;
  }
  if (transaction.result === "updated") {
    return `<span class="statuschip"><span class="dot ok"></span>update complete${revision}; extended checks passed</span>`;
  }
  if (transaction.result === "rolled_back") {
    const detail = transaction.candidateError ? ` — ${escapeHtml(transaction.candidateError)}` : "";
    return `<span class="statuschip" title="${escapeHtml(transaction.reason || "")}"><span class="dot warn"></span>candidate failed; rolled back${revision}${detail}</span>`;
  }
  if (transaction.result === "refused") {
    return `<span class="statuschip" title="${escapeHtml(transaction.reason || "")}"><span class="dot warn"></span>update refused — ${escapeHtml(transaction.reason || "preflight failed")}</span>`;
  }
  const detail = transaction.rollbackError || transaction.candidateError || transaction.reason || "check update.log";
  const failure = transaction.rollbackError ? "update and rollback failed" : "update failed";
  return `<span class="statuschip" title="${escapeHtml(detail)}"><span class="dot warn"></span>${failure} — ${escapeHtml(detail)}</span>`;
}

function renderRunningUpdate(el, transaction) {
  const phase = UPDATE_PHASES[transaction.phase] || transaction.phase || "working";
  const gib = (bytes) => (Number(bytes) / 1024 ** 3).toFixed(1);
  const disk = transaction.requiredDiskBytes
    ? ` · ${gib(transaction.requiredDiskBytes)} GiB required / ${gib(transaction.availableDiskBytes)} GiB free${transaction.optionalDownloadBytes ? " · includes missing 1.5 GiB Whisper model" : ""}`
    : "";
  const elapsed = Math.max(0, Math.floor((Date.now() - (Number(transaction.startedAt) || Date.now())) / 60_000));
  el.innerHTML = `<span class="statuschip"><span class="dot warn"></span>Updating · ${escapeHtml(phase + disk)} · ${elapsed} min elapsed${elapsed >= 15 ? " · still monitoring" : ""}</span>`;
}

async function monitorGatewayUpdate(transactionId, el, startedAt = Date.now()) {
  try {
    const response = await fetch("/api/health", { cache: "no-store" });
    if (!response.ok) throw new Error(`health ${response.status}`);
    const health = await response.json();
    // Restart clears in-memory admin sessions. Public health intentionally omits transaction
    // details; ask for login instead of polling that restricted response forever.
    if (!Object.hasOwn(health, "update")) {
      el.innerHTML = `<span class="statuschip"><span class="dot warn"></span>Gateway is reachable. <a href="/login">Sign in again to resume update status</a>; completion is not yet verified.</span>`;
      return;
    }
    const transaction = health.update;
    if (transaction?.id === transactionId) {
      if (transaction.status === "terminal") {
        if (transaction.result === "rolled_back") {
          el.innerHTML = updateResultHtml(transaction);
          return;
        }
        if (transaction.result === "refused") {
          el.innerHTML = updateResultHtml(transaction);
          return;
        }
        if (transaction.result === "failed") {
          el.innerHTML = updateResultHtml(transaction);
          return;
        }
        const expected = transaction.runningRevision || transaction.targetRevision;
        if (expected && health.revision !== expected) {
          renderRunningUpdate(el, { phase: "verifying" });
        } else if (transaction.changed) {
          sessionStorage.setItem("cg-update-result", JSON.stringify(transaction));
          location.reload();
          return;
        } else {
          el.innerHTML = updateResultHtml(transaction);
          return;
        }
      } else {
        renderRunningUpdate(el, transaction);
      }
    } else {
      el.innerHTML = `<span class="statuschip"><span class="dot warn"></span>Update status changed or is unavailable; checking again…</span>`;
    }
  } catch {
    el.innerHTML = `<span class="statuschip"><span class="dot warn"></span>Waiting for the gateway to reconnect · ${Math.max(0, Math.floor((Date.now() - startedAt) / 60_000))} min elapsed · still monitoring</span>`;
  }
  setTimeout(() => monitorGatewayUpdate(transactionId, el, startedAt), 2_000);
}

async function loadUpdateStatus() {
  const el = document.getElementById("update");
  if (!el) return;
  try {
    const saved = sessionStorage.getItem("cg-update-result");
    if (saved) {
      sessionStorage.removeItem("cg-update-result");
      el.innerHTML = updateResultHtml(JSON.parse(saved));
      return;
    }
    const [u, health] = await Promise.all([api("/api/update/check"), api("/api/health")]);
    const transaction = health.update;
    if (transaction?.status === "running") {
      renderRunningUpdate(el, transaction);
      monitorGatewayUpdate(transaction.id, el, transaction.startedAt || Date.now());
      return;
    }
    const previous = transaction?.status === "terminal" ? updateResultHtml(transaction) : "";
    const cur = previous + (u.current ? `<span class="statuschip" title="gateway version"><span class="dot ok"></span><code>${escapeHtml(u.current)}</code></span>` : "");
    if (u.behind > 0) {
      if (u.automaticUpdates !== true) {
        el.innerHTML = `${cur}<span class="statuschip"><span class="dot warn"></span>${Number(u.behind)} commit${u.behind === 1 ? "" : "s"} behind · update manually on the host. Automatic updates require Enterprise.</span>`;
        return;
      }
      el.innerHTML = `${cur}<button id="update-now" class="ghost update-btn">Update (${u.behind} commit${u.behind === 1 ? "" : "s"} behind)</button>`;
      document.getElementById("update-now").addEventListener("click", runGatewayUpdate);
    } else {
      el.innerHTML = `${cur}<span class="statuschip"><span class="dot ${u.checked ? "ok" : "warn"}"></span>${u.checked ? "up to date" : "update check unavailable — could not reach remote"}</span>`;
      if (u.checked && u.automaticUpdates === true) {
        el.innerHTML += `<button id="update-now" class="ghost update-btn">Repair gateway</button>`;
        document.getElementById("update-now").addEventListener("click", runGatewayUpdate);
      }
    }
  } catch {
    el.innerHTML = ""; // non-admin / locked-down — just hide the chip
  }
}

async function runGatewayUpdate() {
  const ok = await confirmDialog({
    title: "Update or repair the gateway now?",
    body: "It checks the host installation, repairs dependencies and the runtime image, then restarts and verifies the gateway. This can take several minutes; failures trigger rollback.",
    confirmLabel: "Update / Repair",
  });
  if (!ok) return;
  const el = document.getElementById("update");
  let started = null;
  try {
    started = await api("/api/update/run", { method: "POST" });
  } catch (e) {
    el.innerHTML = `<span class="statuschip"><span class="dot warn"></span>update failed: ${escapeHtml(e.message)}</span>`;
    return;
  }
  renderRunningUpdate(el, started.transaction);
  monitorGatewayUpdate(started.transaction.id, el);
}

// Resolve the initial path before async boot work so a refresh paints the requested page without
// flashing Overview. `/` remains a backwards-compatible entry point and is canonicalized.
function redirectMovedSetting() {
  const href = movedSettingsPath(window.location);
  if (href) window.history.replaceState({}, "", href);
}
redirectMovedSetting();
addReleaseViews();
const initialConversationRoute = conversationRouteForPath(window.location.pathname);
// A path no view claims shows the not-found state at that address.
const initialView = viewForPath(window.location.pathname, RELEASE_PAGES) || NOT_FOUND_VIEW;
setView(initialView, {
  history: initialConversationRoute || initialView === NOT_FOUND_VIEW || window.location.pathname === pathForView(initialView, RELEASE_PAGES) ? "none" : "replace",
  load: false,
});

async function applyLocation() {
  redirectMovedSetting();
  const conversation = conversationRouteForPath(window.location.pathname);
  const view = viewForPath(window.location.pathname, RELEASE_PAGES) || NOT_FOUND_VIEW;
  setView(view, { history: "none" });
  if (view === "channels") await selectConv(conversation?.key || null, { history: "none", canonicalize: true });
}
window.addEventListener("popstate", applyLocation);

// ── Static event wiring (elements always present in the DOM) ─────────────────────
document.getElementById("schedule-history-all").addEventListener("click", () => openScheduleHistory());
document.getElementById("schedule-history-close").addEventListener("click", closeScheduleHistory);
document.getElementById("schedule-history-refresh").addEventListener("click", () => loadScheduleHistory());
document.getElementById("schedule-history-more").addEventListener("click", () => loadScheduleHistory(true));
document.getElementById("schedule-history-modal").addEventListener("click", (event) => {
  if (event.target.id === "schedule-history-modal") closeScheduleHistory();
});

// Settings → Google Drive sync → "Sync all now": one pass over every linked channel, then poll.
document.getElementById("drivesync-sync-all").addEventListener("click", async () => {
  const button = document.getElementById("drivesync-sync-all");
  const result = document.getElementById("drivesync-sync-all-result");
  if (settingsDirty()) { result.textContent = "Save your changes first — Sync all now uses the saved settings."; return; }
  button.disabled = true;
  result.textContent = "Starting…";
  try {
    const r = await api("/api/drive-sync/sync-all", { method: "POST", body: "{}" });
    if (!r.ok) { result.textContent = `✗ ${r.error || "sync not started"}`; return; }
    const started = Date.now();
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const s = await api("/api/drive-sync/status");
      const busy = s.sweeping || s.channels.some((c) => c.running);
      if (busy) { result.textContent = `⏳ Syncing ${s.channels.length} channel(s)… ${Math.round((Date.now() - started) / 1000)}s`; continue; }
      const failed = s.channels.filter((c) => c.last && !c.last.ok);
      result.textContent = failed.length
        ? `✗ ${failed.length} of ${s.channels.length} failed: ${failed.map((c) => `${c.name || c.slug} — ${c.last.summary || "unknown error"}`).join("; ")}`
        : `✓ Synced ${s.channels.length} channel(s) at ${new Date().toLocaleTimeString()}.`;
      return;
    }
  } catch (e) {
    result.textContent = "✗ " + e.message;
  } finally {
    button.disabled = false;
  }
});
document.addEventListener("keydown", (e) => {
  if (!document.getElementById("schedule-history-modal").hidden && e.key === "Escape") closeScheduleHistory();
});

for (const b of document.querySelectorAll(".nav-item")) {
  b.addEventListener("click", async (e) => {
    // Keep modified clicks native so links can still open in a new tab/window.
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (b.dataset.view === "channels") {
      const resumeTemplate = selectedConv?.startsWith("tpl:") && conversationDirty() && !document.getElementById("view-channels").classList.contains("active");
      if (!(await selectConv(resumeTemplate ? selectedConv : null))) return;
      setView("channels", { history: "none" });
    } else setView(b.dataset.view);
  });
}
// API docs → jump to the token field in Settings.

document.getElementById("fs-up").addEventListener("click", (e) => {
  const parent = e.currentTarget.dataset.parent;
  if (parent) fsBrowse(parent);
});
document.getElementById("fs-home").addEventListener("click", () => fsBrowse(""));
document.getElementById("fs-cancel").addEventListener("click", closeFolderPicker);
document.getElementById("fs-select").addEventListener("click", () => {
  if (fsTargetInput) {
    fsTargetInput.value = fsCurrentPath;
    // Programmatic set doesn't fire input — dispatch one so dirty-tracking sees the workdir change.
    fsTargetInput.dispatchEvent(new Event("input", { bubbles: true }));
  }
  closeFolderPicker();
});
document.getElementById("fs-modal").addEventListener("click", (e) => {
  if (e.target.id === "fs-modal") closeFolderPicker();
});

document.getElementById("logout").addEventListener("click", async () => {
  await fetch("/api/logout", { method: "POST", headers: { "X-CG-Request": "1" } });
  location.href = "/login.html";
});

// ── Boot ─────────────────────────────────────────────────────────────────────────
async function init() {
  const identity = await api("/api/auth/me", { cache: "no-store" });
  if (identity.linkRequired || identity.bootstrap) {
    // Existing unlinked passkeys can authenticate, but ordinary admin APIs stay closed until
    // their owner proves the existing gateway identity. Keep that remedy reachable on its own.
    document.querySelector(".app").style.display = "none";
    const gate = document.createElement("main");
    gate.className = "identity-link-gate";
    const card = document.createElement("div");
    card.className = "setcard identity-link-card";
    const title = document.createElement("h2");
    title.textContent = identity.linkRequired ? "Link your gateway admin user" : "Complete dashboard access setup";
    const access = document.createElement("div");
    access.id = "admin-access";
    access.className = "setcard admin-access-card";
    card.append(title, access);
    gate.append(card);
    document.body.append(gate);
    await mountAdminAccess(access, { confirm: confirmDialog, onLinked: () => window.location.reload() });
    return;
  }
  await loadHealth();
  loadUpdateStatus().catch(() => {}); // version chip + update button — off the critical path
  bindSettings();
  const { skills, personalSkills = [] } = await api("/api/skills");
  try {
    SKILL_TEMPLATES = (await api("/api/skills/templates")).templates || [];
  } catch {
    SKILL_TEMPLATES = [];
  }
  SKILLS = skills;
  PERSONAL_SKILLS = Array.isArray(personalSkills) ? personalSkills : [];
  await loadSettings();
  await loadUsers(); // populate USERS for the shell's user pickers and names
  // The list (a release page) mounts and reads its lists; details render on click. Without it the
  // rest of the dashboard still works, and the Conversations view says the page could not load.
  await loadConversations().catch(() => {});
  viewLoaded.settings = true;
  if (initialConversationRoute) await selectConv(initialConversationRoute.key, { history: "none", canonicalize: true });
  loadView(initialView, { refreshIdentity: false });

  // Warm the one connection catalog off the critical path; every grant editor shows it.
  loadMcpCatalog("connections").catch(() => {});
}
// A failed boot used to end in console.error, so the page just sat on "Loading…" forever and the
// only clue was the devtools console. Paint it instead. The Host/Origin refusal gets its own copy
// because it is the one failure the operator can fix AND the Settings page that fixes it is behind
// the very guard that is refusing — without the loopback escape hatch spelled out, the UI is a
// closed loop.
function showFatalError(error) {
  console.error(error);
  const host = window.location.host;
  const hostGuarded = error?.code === "host_not_allowed";
  const body = hostGuarded
    ? `<p>The gateway refused every API call because it does not recognise the hostname
         <code>${escapeHtml(host)}</code>. This is the DNS-rebinding guard: the daemon only answers
         <code>/api/*</code> for loopback, its bind address, and hostnames you have declared.</p>
       <p><strong>To fix it, open the admin UI on the machine the daemon runs on</strong> — loopback
         is always allowed, so <code>http://localhost:&lt;PORT&gt;</code> (4747 unless you changed
         it) gets you in — then set <strong>Settings → Public URL</strong> to
         <code>${escapeHtml(window.location.origin)}</code> and save. It applies immediately; no
         restart is needed. Setting <code>CG_ALLOWED_HOSTS=${escapeHtml(host)}</code> in
         <code>.env</code> and restarting works too.</p>`
    : `<p>The admin UI could not finish loading.</p>
       <p class="mono">${escapeHtml(error?.message || String(error))}</p>`;
  const panel = document.createElement("div");
  panel.className = "fatal";
  panel.innerHTML = `<div class="fatal-card">
      <h2>${hostGuarded ? "This hostname is not allowed" : "Admin UI failed to load"}</h2>
      ${body}
      <button type="button" class="fatal-retry">Retry</button>
    </div>`;
  panel.querySelector(".fatal-retry").addEventListener("click", () => window.location.reload());
  document.body.appendChild(panel);
}

init().catch(showFatalError);


// ── Skill templates ──────────────────────────────────────────────────────────────
// A conversation follows one template (live) and adds its own skills on top; the templates are
// edited under Skills → Templates. A refreshed list reaches the Conversations editors' pickers
// (ui/admin-pages/channels.ts listens for the same event) without firing change events.
document.addEventListener("skill-templates-loaded", ({ detail }) => {
  SKILL_TEMPLATES = detail;
});
