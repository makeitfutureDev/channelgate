// What the server tells a dashboard page about its session (type-only; the server's side is
// src/web/activity-boot.ts and src/web/admin-assets.ts). test/ui-kit-format.test.ts checks that
// the server's types are assignable to these, so a server change that a page would misread fails
// `npm run check:types`.

// The server feature gates a page may require (src/web/ui-contract.ts PAGE_REQUIREMENTS).
export type PageRequirement = "voiceCalls" | "emailAccounts" | "admin";
export type ActivityFeatures = Record<PageRequirement, boolean>;

// One entry of the Activity navigation.
export interface ActivityNavPage { view: string; label: string; href: string; current: boolean }

// A chat system the person has an account on, as its declared capability facts. A page names a
// chat system only by `label`, and decides what to offer only from the facts.
export interface ActivityPlatformFacts {
  id: string;
  label: string;
  // "none", "web" or "app-and-web".
  conversationLinks: string;
  voiceClipAutoStart: boolean;
  nativePersonalSettings: boolean;
  // "none" or "reaction".
  completionMark: string;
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
  prefs: { automationDays: number; roiDays: number };
}

// The shell's `cg-boot` data block: the boot facts plus the session's base path and CSRF token.
export interface ActivityShellBoot extends ActivityBoot { base: string; csrf: string }

// A page of the release manifest, as the admin shell lists it.
export interface ReleasePage {
  view: string;
  label: string;
  order: number;
  paths: string[];
  requires: PageRequirement[];
  entry: string;
  styles: string[];
}

// The admin shell's `cg-ui-release` data block.
export interface AdminUiRelease { rev: string | null; epoch: number; api: number; adminPages: ReleasePage[] }
