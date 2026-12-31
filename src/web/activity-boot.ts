// What an Activity page of the versioned release (public/ui) is told about its session, as the
// shell's `cg-boot` data block and as GET /activity/<id>/api/boot. Everything here is a fact the
// server already decided: which pages this person may open (the release's declared pages,
// filtered by the server's own feature gates, evaluated live), which features are on, the feed's
// constants and the person's display choices. It holds no secret: the session's CSRF token is
// added by the shell alone, never by the JSON route.
import { ACTIVITY_APP_COLORS } from "./activity-app.js";
import { ACTIVITY_COLUMN_MAX_WIDTH, ACTIVITY_COLUMN_MIN_WIDTHS, ACTIVITY_FEED_COLUMNS, ACTIVITY_COMMENT_MAX, ACTIVITY_HIDEABLE_COLUMNS,
  DEFAULT_ACTIVITY_GROUP_ORDER, DEFAULT_ACTIVITY_GROUPING } from "./activity-order.js";
import type { UiPage, UiRelease } from "./ui-assets.ts";
import { UI_API_VERSION, type PageRequirement } from "./ui-contract.ts";
import { capabilitiesFor, platformLabel } from "../platforms/registry.js";
import type { FeedPlatformFacts } from "../../ui/contracts/feed.ts";
import type { AutomationPreferences } from "../../ui/contracts/automations.ts";

// The server feature gates a page may require (ui-contract.ts PAGE_REQUIREMENTS).
export type ActivityFeatures = Record<PageRequirement, boolean>;

// One entry of the dashboard's navigation.
export interface ActivityNavPage { view: string; label: string; href: string; current: boolean }

// A chat system the person has an account on, as its declared capability facts.
export interface ActivityPlatformFacts {
  id: string;
  label: string;
  conversationLinks: string;
  voiceClipAutoStart: boolean;
  nativePersonalSettings: boolean;
  completionMark: string;
}

// The chat systems' capability facts, as the platform registry answers them right now
// (src/platforms/contract.js). A test hands over its own reader.
export type CapabilityReader = (platform: string) => Record<string, unknown>;
const registryCapabilities: CapabilityReader = (platform) => capabilitiesFor(platform);

// The person's chat systems (`platforms`: one per account, in the order of their accounts), each
// once, as the facts the dashboard may act on.
export function activityPlatforms(platforms: readonly string[], capabilities: CapabilityReader = registryCapabilities): ActivityPlatformFacts[] {
  return [...new Set(platforms)].map((id) => {
    const facts = capabilities(id);
    return {
      id, label: platformLabel(id),
      conversationLinks: String(facts.conversationLinks), voiceClipAutoStart: facts.voiceClipAutoStart === true,
      nativePersonalSettings: facts.nativePersonalSettings === true, completionMark: String(facts.completionMark),
    };
  });
}

// What a feed row says about its chat system (ui/contracts/feed.ts): its name, its open link's text
// and whether that link has a browser alternative. Never a comparison of the chat system's id.
export function feedPlatformFacts(platform: string, capabilities: CapabilityReader = registryCapabilities): FeedPlatformFacts {
  const label = platformLabel(platform);
  const canOpenInBrowser = capabilities(platform).conversationLinks === "app-and-web";
  return {
    platform, platformLabel: label, openLabel: `Open in ${label}`,
    openTitle: canOpenInBrowser ? `Open in ${label} · Ctrl/⌘-click opens it in the browser` : `Open in ${label}`,
    canOpenInBrowser,
  };
}

export interface ActivityBoot {
  api: number;
  ui: string;
  epoch: number;
  view: string;
  theme: string;
  themeColors: { dark: string; light: string };
  agent: string;
  logoColor: string;
  pages: ActivityNavPage[];
  features: ActivityFeatures;
  platforms: ActivityPlatformFacts[];
  feed: {
    defaultGroupOrder: readonly string[];
    defaultGrouping: string;
    columns: { ids: readonly string[]; hideable: readonly string[]; min: Readonly<Record<string, number>>; max: number; commentMax: number };
  };
  sub: { connections: boolean; connectionsNew: boolean; emailPage: boolean };
  voice?: { worklet: string; sampleRates: { input: number; output: number }; callTarget: { channelId: string; threadTs: string } | null };
  prefs: AutomationPreferences;
}

// The shell's data block: the boot facts plus the two values only a page of this session holds.
export interface ActivityShellBoot extends ActivityBoot { base: string; csrf: string }

// The views the server still renders itself (activity-page.js), with their navigation slots. A
// release page of the same view takes its slot; a release page of a new view is listed by its own
// declared order. Until the legacy pages retire, each answers when the release lacks it.
export const LEGACY_VIEWS: readonly { view: string; label: string; paths: readonly string[]; order: number }[] = Object.freeze([
  { view: "activity", label: "Activity", paths: [""], order: 10 },
  { view: "calls", label: "Calls", paths: ["calls"], order: 20 },
  { view: "automations", label: "Automations", paths: ["automations"], order: 30 },
  { view: "roi", label: "ROI", paths: ["roi"], order: 40 },
  { view: "subscriptions", label: "Subscriptions", paths: ["subscriptions"], order: 50 },
  { view: "settings", label: "Settings", paths: ["settings", "settings/email", "settings/connections", "settings/connections/new"], order: 60 },
  // Skills is a section of Settings in the navigation, with a page of its own.
  { view: "skills", label: "Skills", paths: ["skills"], order: 61 },
]);
const NAV_HIDDEN = new Set(["skills"]);
const NAV_OWNER: Readonly<Record<string, string>> = { skills: "settings" };

// Pages that moved inside the release: an older link (a bookmark, a line in a chat) opens the page
// that took over, which reads the link's `#…` as it always was written. Skills became a part of
// Channels (a conversation's skills) and of Settings (the person's own). The older server-rendered
// page still answers when no release that has the new page can be served.
const MOVED_PAGES: Readonly<Record<string, string>> = { skills: "channels" };

// Where `pagePath` moved to among the pages this session may open, or undefined.
export function movedPagePath(pagePath: string, admitted: readonly UiPage[]): string | undefined {
  const target = Object.hasOwn(MOVED_PAGES, pagePath) ? MOVED_PAGES[pagePath] : undefined;
  if (target === undefined || admitted.some(page => page.paths.includes(pagePath))) return undefined;
  return admitted.some(page => page.paths.includes(target)) ? target : undefined;
}

// The legacy view that answers `pagePath`, or undefined.
export function legacyView(pagePath: string) {
  return LEGACY_VIEWS.find(entry => entry.paths.includes(pagePath))?.view;
}

export function pageAdmitted(page: UiPage, features: ActivityFeatures) {
  return page.requires.every(gate => features[gate] === true);
}

// The release's Activity pages this session may open, in their declared order.
export function admittedPages(release: UiRelease | null, features: ActivityFeatures): UiPage[] {
  return (release?.manifest.activity.pages ?? []).filter(page => pageAdmitted(page, features));
}

const hrefOf = (base: string, path: string) => path ? `${base}/${path}` : base;

// The dashboard's navigation, for the release pages and the legacy pages alike: the legacy views,
// each replaced by an admitted release page of the same view, plus every other admitted release
// page, ordered by their order. A view the navigation hides (Skills, a section of Settings) stays
// hidden when a release page provides it. `current` names the view being shown.
export function activityNav(base: string, admitted: readonly UiPage[], current: string): ActivityNavPage[] {
  const shown = NAV_OWNER[current] ?? current;
  const entries: { view: string; label: string; href: string; order: number }[] = [];
  for (const legacy of LEGACY_VIEWS) {
    if (NAV_HIDDEN.has(legacy.view) || admitted.some(page => page.view === legacy.view)) continue;
    entries.push({ view: legacy.view, label: legacy.label, href: hrefOf(base, legacy.paths[0]), order: legacy.order });
  }
  for (const page of admitted) if (!NAV_HIDDEN.has(page.view)) entries.push({ view: page.view, label: page.label, href: hrefOf(base, page.paths[0]), order: page.order });
  return entries.map((entry, index) => ({ entry, index }))
    .sort((a, b) => (a.entry.order - b.entry.order) || (a.index - b.index))
    .map(({ entry }) => ({ view: entry.view, label: entry.label, href: entry.href, current: entry.view === shown }));
}

// The voice call's sample rates (src/web/call-overlay.js), and where its AudioWorklet lives in the
// release once the call overlay ships there.
const VOICE_RATES = Object.freeze({ input: 16000, output: 24000 });
export const CALL_WORKLET_RELEASE_PATH = "activity/call-worklet.js";

export interface ActivityBootFacts {
  release: UiRelease | null;
  base: string;
  view: string;
  theme: string;
  agent: string;
  logoColor: string;
  features: ActivityFeatures;
  platforms?: ActivityPlatformFacts[];
  sub?: Partial<ActivityBoot["sub"]>;
  callTarget?: { channelId: string; threadTs: string } | null;
  // The person's saved Automations and ROI ranges (automations-view.js automationPreferences).
  prefs?: AutomationPreferences;
}

export function activityBoot(facts: ActivityBootFacts): ActivityBoot {
  const admitted = admittedPages(facts.release, facts.features);
  return {
    api: UI_API_VERSION,
    ui: facts.release?.revision ?? "",
    epoch: facts.release?.epoch ?? 0,
    view: facts.view,
    theme: facts.theme,
    themeColors: { dark: ACTIVITY_APP_COLORS.dark, light: ACTIVITY_APP_COLORS.light },
    agent: facts.agent,
    logoColor: facts.logoColor,
    pages: activityNav(facts.base, admitted, facts.view),
    features: { ...facts.features },
    platforms: [...(facts.platforms ?? [])],
    feed: {
      defaultGroupOrder: DEFAULT_ACTIVITY_GROUP_ORDER, defaultGrouping: DEFAULT_ACTIVITY_GROUPING,
      columns: { ids: ACTIVITY_FEED_COLUMNS, hideable: ACTIVITY_HIDEABLE_COLUMNS, min: ACTIVITY_COLUMN_MIN_WIDTHS, max: ACTIVITY_COLUMN_MAX_WIDTH, commentMax: ACTIVITY_COMMENT_MAX },
    },
    sub: { connections: facts.sub?.connections === true, connectionsNew: facts.sub?.connectionsNew === true, emailPage: facts.sub?.emailPage === true && facts.features.emailAccounts },
    ...(facts.features.voiceCalls ? { voice: { worklet: CALL_WORKLET_RELEASE_PATH, sampleRates: { ...VOICE_RATES }, callTarget: facts.callTarget ?? null } } : {}),
    // The Automations board's and ROI page's day ranges, from the person's record; the legacy
    // board's starting ranges without one.
    prefs: facts.prefs ? { automationDays: facts.prefs.automationDays, roiDays: facts.prefs.roiDays } : { automationDays: 7, roiDays: 30 },
  };
}
