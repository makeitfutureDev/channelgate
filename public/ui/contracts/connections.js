// Generated from ui/contracts/connections.ts by npm run build:ui.
// A person's own application connections as Activity → Settings → Connections reads them
// (type-only). The routes are src/web/activity-connections.js over
// src/gateway/activity-connections.js and src/gateway/composio-inventory.js:
//
//   GET    /activity/<id>/api/connections                      ConnectionInventory
//   GET    /activity/<id>/api/connections/apps?query=&cursor=  ConnectionApps (SDK mode only)
//   POST   /activity/<id>/api/connections {app, alias}         CreatedConnection (with X-CG-CSRF)
//   DELETE /activity/<id>/api/connections/<accountId>          DeletedConnection (with X-CG-CSRF)
//   POST   /activity/<id>/api/connections/<accountId>/reconnect CreatedConnection (with X-CG-CSRF)
//   POST   /activity/<id>/api/connections/reconnects           SettledReconnects (with X-CG-CSRF)
//   PUT    /activity/<id>/api/connections/<accountId>/alias    RenamedConnection (with X-CG-CSRF), body { alias }
//
// A refusal is `{ error }` in words for the person. Nothing here is a secret: an account is named by
// its alias and its provider's display name or address. Every field a page reads is checked again
// in ui/activity/settings/connections.ts, so an older or partial answer renders rather than breaks.
export {};
