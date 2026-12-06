// The Users view is a page of the dashboard release (ui/admin-pages/users.ts), which a static admin
// shell does not serve. This file's browser assertions moved to test/admin-users-browser.test.ts,
// which mounts the page in the real admin web app with the working tree's release: skill counts
// that survive edits and a reload, the editor's desktop and narrow layouts, reply mentions, and
// another person's personal skill (never offered, a stored grant unticked on save).
//
// The file stays (deleting a test file is not a dashboard-only change; the legacy admin
// retirement removes it) and reports itself as skipped, so a run of it never reads as a pass.
import test from "node:test";

test("moved to test/admin-users-browser.test.ts", { skip: "the Users view is a dashboard release page now: run npm run test:browser -- test/admin-users-browser.test.ts" }, () => {});
