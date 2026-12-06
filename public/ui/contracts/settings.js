// Generated from ui/contracts/settings.ts by npm run build:ui.
// A person's own settings as Activity → Settings reads them (type-only). GET /activity/<id>/api/
// settings answers UserSettings (src/gateway/user-settings.js userSettingsSnapshot), and a change,
// POST of one SettingsChange to the same path, answers SettingsChangeAnswer. Settings → API tokens
// has its own routes (src/web/activity.js, src/gateway/api-tokens-view.js): the conversations,
// one conversation's tokens, minting one and revoking one.
//
// Nothing here is a secret value: variables, MCP tokens and the Composio token are listed by
// last4 only; a minted API token is in exactly one answer (MintedApiToken) and nowhere else. Every
// field a page reads is checked again in ui/activity/pages/settings.ts, so an older or partial
// answer renders rather than breaks.
export {};
