// The Activity shell: the one server-rendered page of every Activity view the versioned release
// (public/ui, ./ui-assets.ts) provides. It carries the PWA head, a `cg-boot` data block, a link to
// every stylesheet the page needs and one module script, all of one release, and nothing else:
// the header, the navigation and the page itself are the release's.
//
// There is no nonce. A nonce admits a script from any URL, and the module graph inherits it, so
// the policy names one path source instead: `script-src` and `style-src` are `<origin>/ui/<rev>/`,
// and the browser itself refuses any script, import, worklet or stylesheet from anywhere else,
// another revision included. `cg-boot` is a JSON data block, which is never executed, so it needs
// no nonce either. Trusted Types (Chromium) also refuse every HTML string sink at run time.
import { activityAppHead } from "./activity-app.js";
import type { ActivityShellBoot } from "./activity-boot.ts";
import { ACTIVITY_LAYOUT_STYLE, ACTIVITY_THEME_STYLE } from "./activity-layout.ts";
import type { UiPage, UiRelease } from "./ui-assets.ts";

// The exact policy of every release page. `origin` is the gateway's public origin (the router
// already requires the request's Host and Origin to match it); `revision` is the release the shell
// was built from.
export function activityShellCsp(origin: string, revision: string) {
  const release = `${origin}/ui/${revision}/`;
  return `default-src 'none'; script-src ${release}; style-src ${release}; img-src 'self' data: https://logos.composio.dev https://assets.composio.dev; font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'none'; child-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'`;
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

// The data block's JSON. `<` is escaped, so no value can close the element.
export function bootJson(boot: ActivityShellBoot) {
  return JSON.stringify(boot).replaceAll("<", "\\u003c");
}

// The stylesheets of a page: the shared theme and layout first (when the release has them), then
// the page's own, in the manifest's order.
export function shellStyles(release: UiRelease, page: UiPage) {
  const shared = [ACTIVITY_THEME_STYLE, ACTIVITY_LAYOUT_STYLE].filter(name => release.files.has(name) && !page.styles.includes(name));
  return [...shared, ...page.styles];
}

export function activityShell({ origin, release, page, boot }: { origin: string; release: UiRelease; page: UiPage; boot: ActivityShellBoot }) {
  const at = (name: string) => `/ui/${release.revision}/${name}`;
  const theme = boot.theme === "dark" || boot.theme === "light" ? ` data-theme="${boot.theme}"` : "";
  const links = shellStyles(release, page).map(name => `<link rel="stylesheet" href="${escapeHtml(at(name))}">`).join("");
  const html = `<!doctype html>
<html lang="en"${theme}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><title>${escapeHtml(page.label)} · ChannelGate</title>${activityAppHead(boot.logoColor, boot.theme)}
${links}
<script type="application/json" id="cg-boot">${bootJson(boot)}</script>
<script type="module" src="${escapeHtml(at(page.entry))}"></script>
</head><body><div id="cg-app"></div><noscript><p class="js-needed">Enable JavaScript to use the dashboard.</p></noscript></body></html>`;
  return { html, csp: activityShellCsp(origin, release.revision) };
}
