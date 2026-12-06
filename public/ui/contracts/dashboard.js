// Generated from ui/contracts/dashboard.ts by npm run build:ui.
// What the admin Overview reads (type-only): the usage rollups (GET /api/dashboard?range=&harness=
// &source=, src/web/routes/observability.js), the turns running now (GET /api/active-runs and the
// `active-runs` event of GET /api/active-runs/stream) and the approvals waiting on a human (GET
// /api/approvals, src/web/routes/approvals.js). All three are secret-free by construction on the
// server: names, counts and costs, never a prompt or a credential. Every field the page shows is
// checked again in ui/admin-pages/dashboard/model.ts, so an older or partial answer renders rather
// than breaks.
export {};
