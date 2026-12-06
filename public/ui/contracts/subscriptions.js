// Generated from ui/contracts/subscriptions.ts by npm run build:ui.
// The subscription usage both dashboards show (type-only): GET /activity/<id>/api/subscriptions and
// the admin GET /api/subscriptions answer this list (src/gateway/subscription-usage.js reads it; an
// organization administrator's answer also carries each license's `defaults` from
// src/gateway/default-license.ts). Make default answers MakeDefaultAnswer, and its preview
// DefaultLicensePreview. Every field a page
// reads is checked again in ui/views/subscriptions.ts, so an older or partial answer renders
// rather than breaks.
export {};
