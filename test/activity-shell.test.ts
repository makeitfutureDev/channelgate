// The Activity shell of the versioned dashboard release (src/web/activity-shell.ts) and the route
// resolver in front of it (src/web/activity.js): which path gets the release's page, which the
// legacy page and which a 404, what the shell's policy and boot block hold, and the boot route.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { setUser } = await import("../src/config/store.js");
const { activityShellCsp, bootJson } = await import("../src/web/activity-shell.ts");
const { activityNav, movedPagePath } = await import("../src/web/activity-boot.ts");
const { createUiAssets } = await import("../src/web/ui-assets.ts");
const { activityApp, harnessOverlay, overlaySource, OWNERS, workingTreeUi } = await import("./ui-browser-fixture.ts");

beforeEach(() => {
  for (const table of ["users", "activity_sessions"]) getDb().exec(`DELETE FROM ${table}`);
});

const REVISION = /^[0-9a-f]{64}$/;
const exactCsp = (origin: string, rev: string) => `default-src 'none'; script-src ${origin}/ui/${rev}/; style-src ${origin}/ui/${rev}/; img-src 'self' data: https://logos.composio.dev https://assets.composio.dev; font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'none'; child-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'`;
// Every key the boot block may carry; nothing else may appear.
const BOOT_KEYS = ["api", "ui", "epoch", "view", "theme", "themeColors", "agent", "logoColor", "pages", "features", "platforms", "feed", "sub", "voice", "prefs"];
const SECRET_SHAPED = /xox[abprs]-|sk-[A-Za-z0-9]|cgph_|Bearer |eyJ[A-Za-z0-9_-]{10,}|-----BEGIN|password|secret|token/i;

// One release that provides a page for a legacy view as well as new ones, all on the harness module.
// The legacy view is ROI: the harness provides it until the checkout's own release does, and then
// that release's page is the one under test (a release declares each view once).
const harness = { entry: "activity/pages/harness.js", styles: ["activity/harness.css"] };
const checkoutViews = new Set((JSON.parse(workingTreeUi().get("release.json")!.toString("utf8")).activity.pages as { view: string }[]).map(page => page.view));
const shellPages = harnessOverlay({ activity: [
  ...(checkoutViews.has("roi") ? [] : [{ view: "roi", label: "ROI", order: 40, paths: ["roi"], ...harness }]),
  { view: "ops", label: "Ops", order: 70, paths: ["ops", "ops/detail"], requires: ["admin"], ...harness },
  { view: "angle", label: "<b>Angle</b>", order: 80, paths: ["angle"], ...harness },
] });

test("every release page gets the exact path-scoped policy, one module script, a data block and no nonce", async (t) => {
  assert.equal(activityShellCsp("https://gw.example.com", "a".repeat(64)), exactCsp("https://gw.example.com", "a".repeat(64)));
  const f = await activityApp(t, { source: overlaySource(shellPages) });
  const session = await f.signIn("slack");
  await setUser(OWNERS.slack, { approved: true, isAdmin: true });
  const rev = f.store.current()!.revision;
  assert.match(rev, REVISION);
  for (const path of ["/harness", "/roi", "/ops", "/ops/detail", "/angle"]) {
    const response = await f.get(session, path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("content-security-policy"), exactCsp(f.base, rev), `${path}: the exact policy`);
    const html = await response.text();
    assert.doesNotMatch(html, /nonce/i, `${path}: no nonce anywhere`);
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    assert.equal(scripts.length, 2, `${path}: the data block and the entry`);
    assert.match(scripts[0][1], /^ type="application\/json" id="cg-boot"$/, `${path}: a data block is never executed`);
    assert.match(scripts[1][1], new RegExp(`^ type="module" src="/ui/${rev}/activity/pages/[a-z]+\\.js"$`), `${path}: one module from this release`);
    assert.equal(scripts[1][2], "", `${path}: no inline code`);
    assert.doesNotMatch(html, /\son[a-z]+=|javascript:|<style/i, `${path}: no inline handler or style`);
    for (const [, href] of html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)) assert.ok(href.startsWith(`/ui/${rev}/`), `${path}: ${href} is this release's`);
    const links = [...html.matchAll(/<link rel="stylesheet" href="\/ui\/[0-9a-f]+\/([^"]+)">/g)].map(m => m[1]);
    assert.deepEqual(links.slice(0, 2), ["activity/theme.css", "activity/layout.css"], `${path}: the shared theme and layout first`);
  }
});

test("the boot block holds only allowlisted keys, no secret and no '<'", async (t) => {
  const f = await activityApp(t, { source: overlaySource(shellPages) });
  const session = await f.signIn("slack");
  const html = await (await f.get(session, "/angle")).text();
  const raw = /<script type="application\/json" id="cg-boot">([^<]*)<\/script>/.exec(html)?.[1];
  assert.ok(raw, "the block's content has no '<' at all");
  assert.match(raw!, /\\u003cb>Angle\\u003c\/b>/, "a label's '<' is escaped");
  const boot = JSON.parse(raw!);
  assert.deepEqual(Object.keys(boot).filter(key => !["base", "csrf"].includes(key)).sort(), [...BOOT_KEYS].sort());
  assert.equal(boot.csrf, session.csrf, "only the shell carries this session's CSRF token");
  assert.equal(boot.base, session.url);
  // The Slack owner's chat systems (a linked Microsoft Teams account), as declared facts.
  assert.deepEqual(boot.platforms.map((entry: { id: string; label: string }) => [entry.id, entry.label]), [["slack", "Slack"], ["msteams", "Microsoft Teams"]]);
  assert.equal(boot.view, "angle");
  const route = await f.get(session, "/api/boot?view=angle");
  assert.equal(route.status, 200);
  const served = await route.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(served).sort(), [...BOOT_KEYS].sort(), "the JSON route carries no CSRF token or base");
  const values: string[] = [];
  const walk = (value: unknown, key = ""): void => {
    if (typeof value === "string") values.push(`${key}=${value}`);
    else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, k);
  };
  walk(served);
  // A link inside the page carries this session's own path: its random id is not a secret the
  // block leaks, and by chance it can look like one ("…SK-v…"), so it is taken out first.
  for (const entry of values) assert.doesNotMatch(entry.replaceAll(session.url, ""), SECRET_SHAPED, entry);
  assert.ok(!JSON.stringify(served).includes(session.cookie.split("=")[1]), "never the session cookie");
  assert.ok(!JSON.stringify(served).includes(session.csrf), "never the CSRF token");
  // The escaping holds for any value.
  assert.doesNotMatch(bootJson({ ...served, agent: "</script><script>alert(1)</script>", base: "/x", csrf: "c" } as any), /</);
});

test("a view the release lacks is the legacy page with the same navigation; reserved and unknown paths are 404", async (t) => {
  const f = await activityApp(t, { source: overlaySource(shellPages) });
  const session = await f.signIn("slack");
  // A view the checkout's own release provides is that release's page; every other is legacy.
  const claimed = new Set(f.store.current()!.manifest.activity.pages.flatMap((page) => page.paths.map((path) => (path ? `/${path}` : ""))));
  for (const path of ["", "/calls", "/automations", "/subscriptions", "/settings", "/settings/email"].filter((path) => !claimed.has(path))) {
    const response = await f.get(session, path);
    assert.equal(response.status, 200, path || "/");
    const html = await response.text();
    assert.match(response.headers.get("content-security-policy") || "", /'nonce-/, `${path}: the legacy page`);
    assert.match(html, new RegExp(`href="${session.url}/harness"[^>]*>Harness<`), `${path}: the release's page is in the legacy navigation`);
    assert.match(html, new RegExp(`href="${session.url}/roi"[^>]*>ROI<`), `${path}: ROI keeps its slot`);
    assert.doesNotMatch(html, /href="[^"]*\/ops"/, `${path}: an admin page is not listed for a member`);
  }
  for (const path of ["/assets/x.js", "/ui/kit/dom.js", "/stream/x", "/icon-x.png", "/calls/C1/thread", "/nothing", "/harness/deeper", "/Harness"]) {
    const response = await f.get(session, path);
    assert.equal(response.status, 404, path);
  }
  // Skills moved into Channels, and Channels into Settings: an older link opens the page that took
  // over (the browser keeps the link's own `#…`), for a signed-in session only. The Channels
  // address is one of Settings' own paths, so the page reads it as channel scope.
  assert.ok(claimed.has("/channels") && claimed.has("/settings/channels") && !claimed.has("/skills"), "Settings answers the Channels address; there is no Skills page");
  assert.ok(!f.store.current()!.manifest.activity.pages.some((page) => page.view === "channels"), "no Channels page of its own");
  const moved = await f.get(session, "/skills");
  assert.equal(moved.status, 302);
  assert.equal(moved.headers.get("location"), `${session.url}/channels`);
  assert.equal((await f.get(session, "/channels")).status, 200);
  // Without a release every view is the legacy page, Skills included.
  const none = await activityApp(t, { ui: createUiAssets({ anchorSource: { current: () => ({ anchor: "none", files: new Map() }), previous: () => [] } }) });
  const plain = await none.signIn("slack");
  assert.equal(plain.status, 200);
  assert.match(plain.html, /<style nonce=/);
  const olderSkills = await none.get(plain, "/skills");
  assert.equal(olderSkills.status, 200, "the older Skills page still answers when no release can be served");
  assert.match(olderSkills.headers.get("content-security-policy") || "", /'nonce-/);
  assert.equal((await none.get(plain, "/harness")).status, 404);
});

test("a page that requires admin is refused for a member, re-checked on every request", async (t) => {
  const f = await activityApp(t, { source: overlaySource(shellPages) });
  const session = await f.signIn("slack");
  assert.equal((await f.get(session, "/ops")).status, 404, "a member");
  await setUser(OWNERS.slack, { isAdmin: true });
  const admitted = await f.get(session, "/ops/detail");
  assert.equal(admitted.status, 200, "the same session once an administrator");
  assert.match(await admitted.text(), /"view":"ops"/);
  const boot = await (await f.get(session, "/api/boot?view=ops")).json() as { pages: { view: string }[]; view: string; features: { admin: boolean } };
  assert.equal(boot.view, "ops");
  assert.equal(boot.features.admin, true);
  assert.ok(boot.pages.some(page => page.view === "ops"));
  await setUser(OWNERS.slack, { isAdmin: false });
  assert.equal((await f.get(session, "/ops")).status, 404, "revoked on the next request");
  const after = await (await f.get(session, "/api/boot?view=ops")).json() as { pages: { view: string }[]; view: string };
  assert.equal(after.view, "", "an unadmitted view is not echoed");
  assert.ok(!after.pages.some(page => page.view === "ops"));
});

test("a page that moved is found only among the pages the session may open", () => {
  const page = (view: string) => ({ view, label: view, order: 1, paths: [view], requires: [], entry: `activity/pages/${view}.js`, styles: [] });
  assert.equal(movedPagePath("skills", [page("channels"), page("settings")]), "channels");
  assert.equal(movedPagePath("skills", [page("settings")]), undefined, "a release without Channels keeps the older page");
  assert.equal(movedPagePath("skills", [page("skills"), page("channels")]), undefined, "a release that still has the page serves it");
  assert.equal(movedPagePath("settings", [page("channels"), page("settings")]), undefined);
  assert.equal(movedPagePath("constructor", [page("channels")]), undefined);
});

test("a view the navigation hides stays hidden when a release page provides it", () => {
  const page = (view: string, label: string, order: number) => ({ view, label, order, paths: [view], requires: [], entry: `activity/pages/${view}.js`, styles: [] });
  const base = "/activity/s";
  const legacy = activityNav(base, [], "skills");
  const released = activityNav(base, [page("skills", "Skills", 61), page("settings", "Settings", 60)], "skills");
  for (const nav of [legacy, released]) {
    assert.ok(!nav.some(entry => entry.view === "skills"), "Skills is never a top navigation entry");
    assert.deepEqual(nav.filter(entry => entry.current).map(entry => entry.view), ["settings"], "Settings is marked as the current page");
  }
  assert.deepEqual(released.map(entry => entry.label), legacy.map(entry => entry.label), "the same entries in the same order");
});

test("the boot route needs the session cookie and a still-approved account", async (t) => {
  const f = await activityApp(t);
  const session = await f.signIn("teams");
  assert.equal((await fetch(`${session.base}/api/boot`)).status, 401, "no cookie");
  assert.equal((await f.get(session, "/api/boot")).status, 200);
  await setUser(OWNERS.teams, { approved: false });
  const revoked = await f.get(session, "/api/boot");
  assert.equal(revoked.status, 403, "approval revoked");
  for (const header of ["x-cg-ui", "x-cg-api", "x-cg-ui-epoch"]) assert.equal(revoked.headers.get(header), null, header);
});
