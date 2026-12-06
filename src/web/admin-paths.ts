// Which addresses the admin dashboard's shell answers. One predicate for the two places that must
// agree on it: the server's shell fallback (src/web/app.js) and the release validator, which refuses
// an admin page path the fallback would never serve (src/web/ui-assets.ts buildUiRelease).
//
// A view-shaped path: a lowercase first segment and no dot anywhere (a dot is a file). The browser
// router (public/admin-routes.js, with the pages the served dashboard release adds) decides which
// view a path is and shows its not-found state for any other, so the server never needs the list.
export const ADMIN_SHELL_PATH = /^\/[a-z][a-z0-9-]*(?:\/[^.]*)?$/;
// A conversation's own address may carry a dot in its id (a group conversation's name, say); keep
// in step with ADMIN_CONVERSATION_PATH_RE in public/admin-routes.js.
const CONVERSATION_PATH = /^\/conversations\/(?:channel|dm|group)\/[A-Za-z0-9._-]+\/?$/;

// First segments that belong to another router or to the sign-in paths (src/web/auth.js
// OPEN_PATHS: /login, /api/login, /api/health, /mcp/skills; the others have a dot). "/activity"
// itself is the admin Activity view; everything below it is the Activity dashboard's.
const OTHER_ROUTERS = new Set(["api", "ui", "f", "approve", "conversation-settings", "resume", "activity-sign-in", "internal", "mcp", "login"]);

export function isAdminShellPath(p: string): boolean {
  if (CONVERSATION_PATH.test(p)) return true;
  if (!ADMIN_SHELL_PATH.test(p)) return false;
  const [first = "", ...rest] = p.slice(1).split("/");
  if (OTHER_ROUTERS.has(first) || first.startsWith("file-")) return false;
  return !(first === "activity" && rest.join(""));
}
