// What the server promises the versioned dashboard release (public/ui, ./ui-assets.ts), and what a
// release may never claim. The server owns these lists: a release declares its pages, and the
// server decides which names it may use and which gates may admit them.

// Bumped by a restart release that adds a route or field the pages need. An open tab compares it
// after a full restart and offers a reload.
//   2 — feed rows and pinned conversations carry their chat system's facts and a conversation
//       link (ui/contracts/feed.ts); GET /activity/<id>/open-channel/<channel>; boot `platforms`.
//   3 — the Automations board's and ROI page's day ranges live on the person's user record
//       (ui/contracts/automations.ts): boot `prefs` carries them; POST
//       /activity/<id>/api/automations/preferences; GET and PUT /api/automation-board/preferences.
export const UI_API_VERSION = 3;

// First path segments under /activity/<id>/ that belong to the server's own routes. A release page
// may not be named after one or claim a path below one.
export const RESERVED_VIEWS: readonly string[] = [
  "api", "call", "stream", "open", "open-channel", "assets", "app", "passkeys", "login", "exchange",
  "from-admin", "manifest.webmanifest", "ui",
];

// The server feature gates a page may require; each is evaluated live for the person's session.
export const PAGE_REQUIREMENTS = ["voiceCalls", "emailAccounts", "admin"] as const;
export type PageRequirement = typeof PAGE_REQUIREMENTS[number];

// Views every release must provide because the server no longer has a legacy page for them.
// Empty until the legacy Activity pages are retired.
export const ROUTED_VIEWS: readonly string[] = [];

// A page path (below /activity/<id>/, no leading slash) the server keeps for itself: a reserved
// first segment, the PWA icons, and a call's thread pages.
export function reservedPagePath(path: string): boolean {
  const [first = "", second, third] = path.split("/");
  return RESERVED_VIEWS.includes(first) || first.startsWith("icon") || (first === "calls" && second !== undefined && third === "thread");
}
