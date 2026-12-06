// The shared Activity stylesheets, theme.css and layout.css, from the versioned release (public/ui)
// of the served anchor commit. The legacy pages inline both under their nonce and the release
// pages link them, so the two kinds of page cannot drift apart. They are read as verified Git
// objects of the anchor, independently of the release's validation, so a refused release never
// leaves the legacy pages unstyled.
import { createHash } from "node:crypto";
import { readDashboardView, type DashboardView } from "./dashboard-release.ts";

export { activityLayoutFile } from "../gateway/dashboard-diff.ts";

// Their paths below public/ui.
export const ACTIVITY_THEME_STYLE = "activity/theme.css";
export const ACTIVITY_LAYOUT_STYLE = "activity/layout.css";

export function buildActivityLayout(css: string) {
  if (!css.trim() || /<\/style[\t\n\f\r />]/i.test(css)) throw new Error("Invalid Activity layout stylesheet");
  return { css, revision: createHash("sha256").update(css).digest("hex") };
}

function releaseStyle(view: DashboardView, name: string) {
  const bytes = view.ui().get(name);
  if (!bytes) throw new Error(`public/ui/${name} is missing at this commit`);
  return bytes.toString("utf8");
}

// The common Activity stylesheet of the served anchor commit, or of the view the caller already
// read, so one page's parts come from one release.
let built: { css: string; layout: ReturnType<typeof buildActivityLayout> } | undefined;
function layoutOf(view: DashboardView) {
  const css = releaseStyle(view, ACTIVITY_LAYOUT_STYLE);
  if (built?.css !== css) built = { css, layout: buildActivityLayout(css) };
  return built.layout;
}

export function activityLayout(view?: DashboardView | null) {
  return view ? layoutOf(view) : readDashboardView(layoutOf);
}

// The shared theme (colours, fonts and base elements) of the same release.
let theme: { css: string; checked: string } | undefined;
function themeOf(view: DashboardView) {
  const css = releaseStyle(view, ACTIVITY_THEME_STYLE);
  if (theme?.css !== css) theme = { css, checked: buildActivityLayout(css).css };
  return theme.checked;
}

export function activityThemeCss(view?: DashboardView | null) {
  return view ? themeOf(view) : readDashboardView(themeOf);
}
