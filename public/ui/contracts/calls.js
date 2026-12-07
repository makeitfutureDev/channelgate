// Generated from ui/contracts/calls.ts by npm run build:ui.
// Activity → Calls (type-only): the person's own completed voice calls. The routes are in
// src/web/activity.js over src/gateway/voice/history.js:
//
//   GET /activity/<id>/api/calls[?before=<cursor>]      CallList (newest first, 30 at a time)
//   GET /activity/<id>/api/calls/<callId>               CallDetail
//   GET /activity/<id>/calls/<callId>/thread/<index>    a 303 to the visited thread, decided again
//
// A thread's `accessible` is the server's projection of today's access, not the call's receipt: a
// thread the person can no longer open is shown, never linked. Every field a page reads is checked
// again in ui/activity/pages/calls.ts, so an older or partial answer renders rather than breaks.
export {};
