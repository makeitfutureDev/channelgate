// Generated from ui/contracts/gateway-guide.ts by npm run build:ui.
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
export {};
