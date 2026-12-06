// The Users view is a page of the dashboard release (ui/admin-pages/users.ts), which a static admin
// shell does not serve. This file's browser assertions moved to test/admin-users-browser.test.ts,
// which mounts the page in the real admin web app with the working tree's release: the company
// domain policy saved and reloaded, the preview, the approval of previewed members, a manual
// revocation that blocks automatic reapproval, and a refused wildcard domain.
