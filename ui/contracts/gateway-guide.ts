// What Admin → Settings → Chat operating manual reads and writes (type-only): the admin-saved pages
// of the chat operating manual and whether each is older than the shipped page
// (src/web/routes/gateway-guide.ts over src/gateway/guide.js and src/gateway/guide-overrides.ts).
//
//   GET  /api/gateway-guide                              GatewayGuideStatus
//   GET  /api/gateway-guide/compare?file=&against=        GatewayGuideComparison
//   POST /api/gateway-guide/keep   { file }              GatewayGuideChange
//   POST /api/gateway-guide/reset  { file }              GatewayGuideChange
//
// No answer carries a page's text except a comparison's diff, which is shipped manual text and the
// admin's own saved page. Every field the section shows is checked again in
// ui/admin-pages/settings/guide.ts, so an older or partial answer renders rather than breaks.

/** Where a saved page stands against the shipped manual. */
export type GuidePageState = "new-page" | "redundant" | "current" | "stale" | "unknown";

/** The shipped version a saved page was based on (or last reviewed against). */
export interface GuidePageBase {
  commit?: string;
  committedAt?: string;
  /** When the record was written (ISO). */
  at?: string;
  source?: "recorded" | "inferred" | "kept";
}

/** One admin-saved page. */
export interface GuidePage {
  /** The page's path in the manual (`SKILL.md`, `references/<name>.md`, `platforms/<id>/<name>.md`). */
  file: string;
  /** For a `platforms/<id>/` page: the chat system's name, from the server's platform registry. */
  platformLabel?: string;
  state: GuidePageState;
  base?: GuidePageBase | null;
  /** When the page was saved (ISO). */
  savedAt?: string;
  /** When the shipped page last changed (ISO), when known. */
  shippedChangedAt?: string;
  /** The saved page is byte-identical to this older shipped version. */
  identicalTo?: { commit: string; date?: string };
}

export interface GatewayGuideStatus {
  ok?: boolean;
  /** Every admin-saved page, in file order; empty when the whole manual is the shipped one. */
  files: GuidePage[];
  /** How many of them are older than the shipped page. */
  stale: number;
}

/** After Keep mine or Reset to shipped: the page acted on and the fresh status. */
export interface GatewayGuideChange extends GatewayGuideStatus {
  file: string;
}

export type GuideCompareAgainst = "shipped" | "base";

export interface GatewayGuideComparison {
  ok?: boolean;
  file: string;
  against: GuideCompareAgainst;
  /** A unified line diff (clipped by the server). */
  diff: string;
  /** The two sides are the same. */
  identical?: boolean;
  /** The diff was clipped: hunks were left out, or an input was too long to compare whole. */
  truncated: boolean;
}
