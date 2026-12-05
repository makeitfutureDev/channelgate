import { createHash } from "node:crypto";
import { readDashboardView, type DashboardView } from "./dashboard-release.ts";

export { activityLayoutFile } from "../gateway/dashboard-diff.ts";

export function buildActivityLayout(css: string) {
  if (!css.trim() || /<\/style[\t\n\f\r />]/i.test(css)) throw new Error("Invalid Activity layout stylesheet");
  return { css, revision: createHash("sha256").update(css).digest("hex") };
}

// The common Activity stylesheet of the served anchor commit, or of the view the caller already
// read, so one page's parts come from one release.
let built: { css: string; layout: ReturnType<typeof buildActivityLayout> } | undefined;
function layoutOf(view: DashboardView) {
  const css = view.activityLayout();
  if (built?.css !== css) built = { css, layout: buildActivityLayout(css) };
  return built.layout;
}

export function activityLayout(view?: DashboardView | null) {
  return view ? layoutOf(view) : readDashboardView(layoutOf);
}
