// Generated from ui/contracts/audit.ts by npm run build:ui.
// What the admin Activity page reads (type-only): the usage ledger and its all-time totals
// (GET /api/audit?limit=, src/web/routes/observability.js) and the event log (GET
// /api/audit/events?limit=). Both are secret-free by construction on the server. Every field the
// page shows is checked again in ui/admin-pages/audit.ts, so an older or partial answer renders
// rather than breaks.
export {};
